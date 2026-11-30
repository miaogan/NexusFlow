from __future__ import annotations

import json
from typing import Any

import httpx
import pytest

from nexusflow_agents.core import executor as executor_module
from nexusflow_agents.core.executor import (
    HttpExecutor,
    LLMAgentExecutor,
    SandboxAgentExecutor,
    validate_sandbox_config,
)
from nexusflow_agents.core.registry import AgentSpec
from nexusflow_agents.core.tooling import ToolRegistry, ToolService, ToolSpec


class FakeResponse:
    def __init__(self, payload: Any, status_code: int = 200) -> None:
        self._payload = payload
        self.status_code = status_code

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            request = httpx.Request("POST", "http://gateway/v1/sandbox/execute")
            raise httpx.HTTPStatusError(
                "boom", request=request, response=httpx.Response(self.status_code)
            )

    def json(self) -> Any:
        return self._payload


def _sandbox_spec(**overrides: Any) -> AgentSpec:
    sandbox = {
        "code": "print('hi')",
        "runtime": "python",
        "timeout_seconds": 5,
        "packages": ["numpy"],
    }
    sandbox.update(overrides.pop("sandbox", {}))
    return AgentSpec(
        name="sandbox.echo",
        capabilities=frozenset({"agent.call"}),
        kind="sandbox",
        risk="execute",
        sandbox=sandbox,
        tenant_id="t1",
    )


def test_validate_sandbox_config_accepts_valid_payload() -> None:
    config = validate_sandbox_config(
        {
            "code": "print(1)",
            "runtime": "node",
            "timeout_seconds": 5,
            "packages": ["left-pad"],
            "env_vars": {"MODE": "test"},
        }
    )

    assert config["runtime"] == "node"
    assert config["timeout_seconds"] == 5
    assert config["packages"] == ["left-pad"]
    assert config["env_vars"] == {"MODE": "test"}


@pytest.mark.parametrize(
    "payload",
    [
        None,
        {},
        {"code": ""},
        {"code": "x", "runtime": "ruby"},
        {"code": "x", "timeout_seconds": 99},
        {"code": "x", "packages": "numpy"},
        {"code": "x", "env_vars": {"BAD-NAME": "1"}},
    ],
)
def test_validate_sandbox_config_rejects_invalid_payload(payload: Any) -> None:
    with pytest.raises((TypeError, ValueError)):
        validate_sandbox_config(payload)


class FakeMessage:
    def __init__(self, content: str = "", tool_calls: Any = None) -> None:
        self.content = content
        self.tool_calls = tool_calls or []


class FakeChatModel:
    """Records the bound tool definitions and replays scripted replies."""

    def __init__(self, replies: list[FakeMessage]) -> None:
        self.replies = list(replies)
        self.definitions: list[dict[str, Any]] | None = None
        self.messages: list[list[Any]] = []

    def bind_tools(self, definitions: list[dict[str, Any]]) -> "FakeChatModel":
        self.definitions = definitions
        return self

    def invoke(self, messages: list[Any]) -> FakeMessage:
        self.messages.append(list(messages))
        return self.replies.pop(0)


def _llm_spec(**overrides: Any) -> AgentSpec:
    data: dict[str, Any] = {
        "name": "finance.expert",
        "capabilities": frozenset({"agent.call"}),
        "kind": "llm",
        "prompt": "你是企业财务专家。",
        "kb_ids": frozenset({"kb-finance"}),
        "tenant_id": "t1",
    }
    data.update(overrides)
    return AgentSpec(**data)


def test_sandbox_executor_injects_summary_and_chunks(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict[str, Any] = {}

    def fake_post(url: str, *, json: Any, headers: Any, timeout: Any) -> FakeResponse:
        captured.update({"json": json})
        return FakeResponse(
            {
                "success": True,
                "output_json": json_module_dumps({"ok": True}),
                "stdout": "",
                "stderr": "",
                "sandbox_id": "sbx-2",
            }
        )

    monkeypatch.setattr(executor_module.httpx, "post", fake_post)
    executor = SandboxAgentExecutor("http://gateway:8080")

    executor.call(
        _sandbox_spec(),
        "agent.call",
        {"text": "hello"},
        {
            "auth_header": "Bearer token",
            "tenant_id": "t1",
            "summary": "此前讨论了预算",
            "chunks": [
                {"chunk_id": "c1", "content": "预算制度正文", "score": 0.8, "meta": {}}
            ],
            "kb_id": "kb-finance",
        },
    )

    payload = json.loads(captured["json"]["input_json"])
    assert payload["context"]["summary"] == "此前讨论了预算"
    assert payload["context"]["chunks"][0]["chunk_id"] == "c1"
    assert payload["context"]["kb_id"] == "kb-finance"


def test_llm_agent_retrieves_only_scoped_knowledge_bases() -> None:
    calls: list[tuple[str, str]] = []

    def retrieve(query: str, kb_id: str, ctx: dict[str, Any]) -> list[dict[str, Any]]:
        calls.append((query, kb_id))
        return [{"content": f"{kb_id} 的预算制度"}]

    model = FakeChatModel([FakeMessage("预算需在每月 5 日前提交。")])
    executor = LLMAgentExecutor(chat_model=model, retriever=retrieve)

    result = executor.call(_llm_spec(), "agent.call", {"message": "报销截止日？"}, {})

    assert calls == [("报销截止日？", "kb-finance")]
    assert result["answer"] == "预算需在每月 5 日前提交。"
    assert result["kb_ids"] == ["kb-finance"]
    # Dedicated prompt is the system message; retrieved chunks stay in context.
    system = model.messages[0][0]
    assert system.content == "你是企业财务专家。"
    assert "kb-finance 的预算制度" in model.messages[0][-1].content
    assert result["steps"][0]["label"] == "检索知识库"
    assert result["steps"][0]["detail"] == "kb-finance · 1 段"


def test_llm_agent_only_binds_whitelisted_tools() -> None:
    invoked: list[dict[str, Any]] = []

    def tool_handler(payload: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
        invoked.append(payload)
        return {"chunks": [{"content": "检索结果"}]}

    tools = ToolService(ToolRegistry())
    tools.register(ToolSpec(name="search.query", description="search"), tool_handler)
    tools.register(ToolSpec(name="sandbox.execute", description="exec"), tool_handler)

    model = FakeChatModel(
        [
            FakeMessage(
                "",
                [{"name": "search.query", "args": {"query": "预算"}, "id": "call-1"}],
            ),
            FakeMessage("已根据检索结果回答。"),
        ]
    )
    executor = LLMAgentExecutor(chat_model=model, tools=tools)

    result = executor.call(
        _llm_spec(tools=frozenset({"search.query", "subagent.other"})),
        "agent.call",
        {"message": "预算怎么报？"},
        {"tenant_id": "t1"},
    )

    assert model.definitions is not None
    assert [item["function"]["name"] for item in model.definitions] == ["search.query"]
    assert invoked == [{"query": "预算"}]
    assert result["answer"] == "已根据检索结果回答。"
    tool_steps = [step for step in result["steps"] if step["kind"] == "tool"]
    assert tool_steps and tool_steps[0]["tool"]["name"] == "search.query"


def test_llm_agent_requires_a_configured_model() -> None:
    executor = LLMAgentExecutor()

    with pytest.raises(RuntimeError):
        executor.call(_llm_spec(), "agent.call", {"message": "hello"}, {})


def test_sandbox_executor_sends_code_and_input(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict[str, Any] = {}

    def fake_post(url: str, *, json: Any, headers: Any, timeout: Any) -> FakeResponse:
        captured.update({"url": url, "json": json, "headers": headers, "timeout": timeout})
        return FakeResponse(
            {
                "success": True,
                "output_json": json_module_dumps({"echo": "ok"}),
                "stdout": "hi\n",
                "stderr": "",
                "sandbox_id": "sbx-1",
            }
        )

    monkeypatch.setattr(executor_module.httpx, "post", fake_post)
    executor = SandboxAgentExecutor("http://gateway:8080")

    result = executor.call(
        _sandbox_spec(),
        "agent.call",
        {"text": "hello"},
        {
            "auth_header": "Bearer token",
            "tenant_id": "t1",
            "user_id": "u1",
            "trace_id": "tr-1",
        },
    )

    assert captured["url"] == "http://gateway:8080/v1/sandbox/execute"
    assert captured["json"]["code"] == "print('hi')"
    assert captured["json"]["runtime"] == "python"
    assert json.loads(captured["json"]["input_json"]) == {"text": "hello"}
    assert captured["headers"]["authorization"] == "Bearer token"
    assert captured["headers"]["x-tenant-id"] == "t1"
    assert result["output"] == {"echo": "ok"}
    assert result["sandbox_id"] == "sbx-1"


def test_sandbox_executor_requires_authorization(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    executor = SandboxAgentExecutor("http://gateway:8080")

    with pytest.raises(RuntimeError, match="authenticated caller"):
        executor.call(_sandbox_spec(), "agent.call", {}, {})


def test_sandbox_executor_surfaces_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        executor_module.httpx,
        "post",
        lambda *args, **kwargs: FakeResponse(
            {"success": False, "error_msg": "exit 1", "stderr": "traceback"}
        ),
    )
    executor = SandboxAgentExecutor("http://gateway:8080")

    with pytest.raises(RuntimeError, match="exit 1"):
        executor.call(
            _sandbox_spec(),
            "agent.call",
            {},
            {"auth_header": "Bearer token"},
        )


def test_http_executor_uses_custom_endpoint_for_agent_call(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict[str, Any] = {}

    def fake_post(url: str, **kwargs: Any) -> FakeResponse:
        captured.update({"url": url, **kwargs})
        return FakeResponse({"ok": True})

    monkeypatch.setattr(executor_module.httpx, "post", fake_post)
    spec = AgentSpec(
        name="custom.agent",
        capabilities=frozenset({"agent.call"}),
        kind="http",
        endpoint="http://custom:9000/v1/call",
        tenant_id="t1",
    )

    result = HttpExecutor().call(spec, "agent.call", {"text": "x"}, {})

    assert result == {"ok": True}
    assert captured["url"] == "http://custom:9000/v1/call"


def json_module_dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False)
