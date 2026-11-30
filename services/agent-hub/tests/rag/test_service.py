from __future__ import annotations

import asyncio
from typing import Any

from nexusflow_agents.agents.rag.core.config import Settings
from nexusflow_agents.agents.rag.schemas import ChatMessage, ChatRequest
from nexusflow_agents.agents.rag.services.chat import (
    ChatService,
    _subagent_steps,
    _subagent_tool_runs,
)
from nexusflow_agents.agents.rag.services.store import (
    ConversationNotFound,
    InMemoryConversationStore,
)
from nexusflow_agents.core.guardrail import GuardrailVerdict


class FakeGraph:
    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []

    def invoke(self, **state: Any) -> dict[str, Any]:
        self.calls.append(state)
        return {
            "answer": "generated answer",
            "citations": [
                {"chunk_id": "c1", "content": "ctx", "score": 0.5, "meta": {}}
            ],
            "trace_id": "tr-1",
        }


class FakeStreamGraph:
    def __init__(self) -> None:
        self.retrieve_calls: list[dict[str, Any]] = []
        self.stream_corrected: list[dict[str, Any]] | None = None
        self.stream_history: list[dict[str, str]] | None = None

    def retrieve(self, **kwargs: Any) -> dict[str, Any]:
        self.retrieve_calls.append(kwargs)
        return {
            "chunks": [
                {"chunk_id": "c1", "content": "ctx", "score": 0.5, "meta": {"file_name": "a.md"}}
            ],
            "trace_id": "tr-stream",
        }

    def citations(self, chunks: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return [
            {
                "chunk_id": c["chunk_id"],
                "content": c["content"],
                "score": c["score"],
                "meta": c["meta"],
            }
            for c in chunks
        ]

    async def stream_answer(
        self, query, history, chunks, summary="", memories=None, corrected=None, tenant_id=""
    ):
        self.stream_corrected = corrected
        self.stream_history = history
        for piece in ("hello ", "world"):
            yield piece

    def generate_intent(
        self, intent, message, history, summary="", memories=None, tenant_id=""
    ):
        return f"{intent} answer"

    async def stream_intent_answer(
        self, intent, message, history, summary="", memories=None, tenant_id=""
    ):
        for piece in ("chat ", "reply"):
            yield piece


class StaticIntent:
    def __init__(self, intent: str = "knowledge_qa", skill: str | None = None) -> None:
        self.intent = intent
        self.skill = skill

    def classify(
        self,
        message: str,
        history: list[dict[str, str]],
        tenant_id: str = "",
        skills: list[str] | None = None,
    ) -> dict[str, Any]:
        return {
            "intent": self.intent,
            "confidence": 0.9,
            "need_retrieval": self.intent == "knowledge_qa",
            "skill": self.skill,
            "reason": "test",
            "source": "test",
        }


class FakeSkills:
    def __init__(
        self,
        answer: str = "skill answer",
        fail: bool = False,
        clarify: bool = False,
        question: str = "请补充报销金额",
    ) -> None:
        self.answer_text = answer
        self.fail = fail
        self.clarify = clarify
        self.question = question
        self.calls: list[dict[str, Any]] = []

    def available(self, tenant_id: str) -> list[str]:
        return ["translate"]

    def describe(self, tenant_id: str) -> list[dict[str, Any]]:
        return [{"skill": "translate", "agent": "translator"}]

    def invoke(
        self,
        skill: str,
        message: str,
        history: list[dict[str, str]],
        *,
        tenant_id: str,
        user_id: str,
        auth_header: str | None = None,
        kb_id: str = "",
    ) -> dict[str, Any]:
        self.calls.append(
            {
                "skill": skill,
                "message": message,
                "tenant": tenant_id,
                "user": user_id,
                "kb_id": kb_id,
            }
        )
        if self.fail:
            raise RuntimeError("skill down")
        data: dict[str, Any] = {"answer": self.answer_text, "trace_id": "tr-skill"}
        if self.clarify:
            data["need_clarification"] = True
            data["question"] = self.question
        return data

    def answer(self, data: dict[str, Any]) -> str:
        return str(data.get("answer") or "")


def _service() -> tuple[ChatService, InMemoryConversationStore, FakeGraph]:
    store = InMemoryConversationStore()
    graph = FakeGraph()
    settings = Settings(_env_file=None)
    return ChatService(store, graph, settings), store, graph


class BlockingGuardrail:
    def __init__(self, refusal: str = "blocked by policy") -> None:
        self.refusal = refusal
        self.calls: list[dict[str, str]] = []

    def check(
        self,
        text: str,
        direction: str = "input",
        tenant_id: str = "",
        trace_id: str = "",
    ) -> GuardrailVerdict:
        self.calls.append(
            {"text": text, "direction": direction, "tenant": tenant_id}
        )
        return GuardrailVerdict(
            action="block",
            categories=["porn"],
            refusal=self.refusal,
        )


def test_chat_blocks_input_before_retrieval() -> None:
    service, store, graph = _service()
    guardrail = BlockingGuardrail()
    service._guardrail = guardrail

    resp = service.chat(ChatRequest(message="bad input"), "t1", "u1", None)

    assert resp.blocked is True
    assert resp.answer == "blocked by policy"
    assert graph.calls == []
    assert guardrail.calls[0]["direction"] == "input"
    detail = store.get("t1", "u1", resp.conversation_id)
    assert detail is not None
    assert detail["messages"][-1]["content"] == "blocked by policy"


def test_chat_stream_blocks_input_before_retrieval() -> None:
    service, _store, graph = _service()
    service._guardrail = BlockingGuardrail()

    events = _collect_stream(service, ChatRequest(message="bad input"), "t1", "u1")

    assert events[-1]["blocked"] is True
    assert events[-1]["answer"] == "blocked by policy"
    assert graph.calls == []


def test_chat_creates_conversation_and_persists_turns() -> None:
    service, store, graph = _service()
    resp = service.chat(ChatRequest(message="  hello  "), "t1", "u1", None)

    assert resp.answer == "generated answer"
    assert resp.trace_id == "tr-1"
    assert len(resp.citations) == 1

    detail = store.get("t1", "u1", resp.conversation_id)
    assert detail is not None
    assert [m["role"] for m in detail["messages"]] == ["user", "assistant"]
    assert detail["messages"][0]["content"] == "hello"
    assert detail["messages"][1]["content"] == "generated answer"
    assert graph.calls[0]["query"] == "hello"
    assert graph.calls[0]["top_k"] == Settings(_env_file=None).default_top_k


def test_chat_reuses_conversation_history() -> None:
    service, store, graph = _service()
    first = service.chat(ChatRequest(message="first"), "t1", "u1", None)
    service.chat(
        ChatRequest(message="second", conversation_id=first.conversation_id),
        "t1",
        "u1",
        None,
    )

    # Second call sees the first user turn plus the assistant answer.
    history = graph.calls[1]["history"]
    assert [h["role"] for h in history] == ["user", "assistant"]
    assert history[0]["content"] == "first"

    detail = store.get("t1", "u1", first.conversation_id)
    assert detail is not None
    assert len(detail["messages"]) == 4


def test_chat_stateless_uses_request_history_without_persisting() -> None:
    service, store, graph = _service()
    resp = service.chat(
        ChatRequest(
            message="second",
            stateless=True,
            history=[
                ChatMessage(role="user", content="first"),
                ChatMessage(role="assistant", content="reply"),
            ],
        ),
        "t1",
        "u1",
        None,
    )

    assert resp.answer == "generated answer"
    assert resp.conversation_id == ""
    assert graph.calls[0]["history"] == [
        {"role": "user", "content": "first"},
        {"role": "assistant", "content": "reply"},
    ]
    _, total = store.list("t1", "u1", 10, 0)
    assert total == 0


def test_chat_stream_stateless_uses_request_history() -> None:
    store = InMemoryConversationStore()
    graph = FakeStreamGraph()
    service = ChatService(store, graph, Settings(_env_file=None))

    events = _collect_stream(
        service,
        ChatRequest(
            message="hi",
            stateless=True,
            history=[ChatMessage(role="user", content="earlier")],
        ),
        "t1",
        "u1",
    )

    assert events[-1]["type"] == "done"
    assert events[-1]["conversation_id"] == ""
    assert graph.stream_history == [{"role": "user", "content": "earlier"}]
    _, total = store.list("t1", "u1", 10, 0)
    assert total == 0


def test_chat_rejects_unknown_conversation() -> None:
    service, _, _ = _service()
    try:
        service.chat(ChatRequest(message="hi", conversation_id="missing"), "t1", "u1", None)
    except ConversationNotFound:
        return
    raise AssertionError("expected ConversationNotFound")


def _collect_stream(service: ChatService, req: ChatRequest, tenant: str, user: str) -> list[dict]:
    async def run() -> list[dict]:
        return [event async for event in service.chat_stream(req, tenant, user, None)]

    return asyncio.run(run())


def test_chat_stream_persists_runtime_trace_events() -> None:
    store = InMemoryConversationStore()
    service = ChatService(store, FakeStreamGraph(), Settings(_env_file=None))

    events = _collect_stream(service, ChatRequest(message="hi"), "t1", "u1")
    done = events[-1]
    detail = store.get("t1", "u1", done["conversation_id"])
    assert detail is not None
    assistant = detail["messages"][-1]
    trace = assistant["trace_events"]

    assert {event["type"] for event in trace} >= {"stage", "intent", "done"}
    assert all("ts" in event for event in trace)
    assert any(
        event.get("stage") == "retrieve" and event.get("status") == "done"
        for event in trace
    )


def test_chat_stream_emits_pipeline_events_and_persists() -> None:
    store = InMemoryConversationStore()
    graph = FakeStreamGraph()
    service = ChatService(store, graph, Settings(_env_file=None))

    events = _collect_stream(service, ChatRequest(message="hi"), "t1", "u1")
    types = [e["type"] for e in events]

    assert events[0] == {"type": "stage", "stage": "intent", "status": "start"}
    assert events[1]["type"] == "intent"
    assert events[1]["need_retrieval"] is True
    assert any(
        e == {"type": "stage", "stage": "retrieve", "status": "start"} for e in events
    )
    assert "sources" in types and "token" in types
    assert types[-1] == "done"

    sources = next(e for e in events if e["type"] == "sources")
    assert sources["citations"][0]["chunk_id"] == "c1"

    tokens = "".join(e["content"] for e in events if e["type"] == "token")
    assert tokens == "hello world"

    done = events[-1]
    assert done["answer"] == "hello world"
    assert done["trace_id"] == "tr-stream"
    assert graph.retrieve_calls[0]["tenant_id"] == "t1"

    detail = store.get("t1", "u1", done["conversation_id"])
    assert detail is not None
    assert [m["role"] for m in detail["messages"]] == ["user", "assistant"]
    assert detail["messages"][1]["citations"][0]["chunk_id"] == "c1"


def test_chat_stream_reports_unknown_conversation() -> None:
    service, _, _ = _service()
    events = _collect_stream(
        service, ChatRequest(message="hi", conversation_id="missing"), "t1", "u1"
    )
    assert events == [{"type": "error", "error": "conversation not found"}]


def test_chat_stream_skips_retrieval_for_chitchat() -> None:
    store = InMemoryConversationStore()
    graph = FakeStreamGraph()
    service = ChatService(
        store, graph, Settings(_env_file=None), StaticIntent("chitchat")
    )

    events = _collect_stream(service, ChatRequest(message="你好"), "t1", "u1")

    assert graph.retrieve_calls == []
    assert not any(e["type"] == "sources" for e in events)
    intent_event = next(e for e in events if e["type"] == "intent")
    assert intent_event["intent"] == "chitchat"
    assert intent_event["need_retrieval"] is False

    done = events[-1]
    assert done["answer"] == "chat reply"
    assert done["citations"] == []
    assert done["trace_id"] is None


def test_chat_routes_to_tenant_skill() -> None:
    store = InMemoryConversationStore()
    graph = FakeGraph()
    skills = FakeSkills()
    service = ChatService(
        store,
        graph,
        Settings(_env_file=None),
        StaticIntent("skill", "translate"),
        skills=skills,
    )

    resp = service.chat(ChatRequest(message="translate this"), "t1", "u1", None)

    assert resp.answer == "skill answer"
    assert resp.trace_id == "tr-skill"
    assert graph.calls == []
    assert skills.calls[0]["skill"] == "translate"
    assert skills.calls[0]["tenant"] == "t1"


def test_chat_falls_back_to_rag_when_skill_fails() -> None:
    store = InMemoryConversationStore()
    graph = FakeGraph()
    skills = FakeSkills(fail=True)
    service = ChatService(
        store,
        graph,
        Settings(_env_file=None),
        StaticIntent("skill", "translate"),
        skills=skills,
    )

    resp = service.chat(ChatRequest(message="translate this"), "t1", "u1", None)

    assert resp.answer == "generated answer"
    assert len(graph.calls) == 1


def test_chat_stream_routes_to_tenant_skill() -> None:
    store = InMemoryConversationStore()
    graph = FakeStreamGraph()
    skills = FakeSkills()
    service = ChatService(
        store,
        graph,
        Settings(_env_file=None),
        StaticIntent("skill", "translate"),
        skills=skills,
    )

    events = _collect_stream(service, ChatRequest(message="translate this"), "t1", "u1")

    assert any(
        event.get("stage") == "skill" and event.get("status") == "start"
        for event in events
    )
    done = events[-1]
    assert done["type"] == "done"
    assert done["answer"] == "skill answer"
    assert done["trace_id"] == "tr-skill"
    assert graph.retrieve_calls == []


def test_chat_stream_records_subagent_lineage() -> None:
    store = InMemoryConversationStore()
    graph = FakeStreamGraph()
    skills = FakeSkills()
    service = ChatService(
        store,
        graph,
        Settings(_env_file=None),
        StaticIntent("skill", "translate"),
        skills=skills,
    )

    events = _collect_stream(service, ChatRequest(message="translate this"), "t1", "u1")

    run = next(event["subagent"] for event in events if event["type"] == "subagent")
    assert run["skill"] == "translate"
    assert run["agent"] == "translator"
    assert run["status"] == "done"

    done = events[-1]
    detail = service.get_conversation("t1", "u1", done["conversation_id"])
    assert [item.skill for item in detail.subagents] == ["translate"]
    assert detail.subagents[0].message_id == done["message_id"]
    assert detail.subagents[0].duration_ms >= 0


def test_chat_stream_records_degraded_skill_on_fallback() -> None:
    store = InMemoryConversationStore()
    graph = FakeStreamGraph()
    skills = FakeSkills(fail=True)
    service = ChatService(
        store,
        graph,
        Settings(_env_file=None),
        StaticIntent("skill", "translate"),
        skills=skills,
    )

    events = _collect_stream(service, ChatRequest(message="translate this"), "t1", "u1")

    run = next(event["subagent"] for event in events if event["type"] == "subagent")
    assert run["status"] == "degraded"
    assert "fell back" in run["error"]

    done = events[-1]
    detail = service.get_conversation("t1", "u1", done["conversation_id"])
    assert detail.subagents[0].status == "degraded"
    # The failed spawn is still attached to the fallback answer.
    assert detail.subagents[0].message_id == done["message_id"]


def test_chat_records_subagent_lineage_without_streaming() -> None:
    store = InMemoryConversationStore()
    graph = FakeGraph()
    skills = FakeSkills()
    service = ChatService(
        store,
        graph,
        Settings(_env_file=None),
        StaticIntent("skill", "translate"),
        skills=skills,
    )

    resp = service.chat(ChatRequest(message="translate this"), "t1", "u1", None)

    detail = service.get_conversation("t1", "u1", resp.conversation_id)
    assert len(detail.subagents) == 1
    assert detail.subagents[0].message_id == resp.message_id
    assert detail.subagents[0].status == "done"


def test_intent_classifier_falls_back_without_url() -> None:
    from nexusflow_agents.agents.rag.services.intent import HttpIntentClassifier

    result = HttpIntentClassifier("").classify("hi", [])
    assert result["intent"] == "knowledge_qa"
    assert result["need_retrieval"] is True
    assert result["source"] == "fallback"


class FakeSummarizer:
    def __init__(self, result: str | None = "早期摘要") -> None:
        self.result = result
        self.calls: list[dict[str, Any]] = []

    def summarize(
        self,
        previous_summary: str,
        messages: list[dict[str, str]],
        tenant_id: str = "",
    ) -> str | None:
        self.calls.append(
            {
                "previous_summary": previous_summary,
                "messages": messages,
                "tenant_id": tenant_id,
            }
        )
        return self.result


def _seed(store: InMemoryConversationStore, count: int) -> str:
    conv = store.create("t1", "u1", "seed")
    for i in range(count):
        store.append(conv["id"], "user" if i % 2 == 0 else "assistant", f"m{i}", [])
    return conv["id"]


def test_chat_compacts_older_history_into_summary() -> None:
    store = InMemoryConversationStore()
    graph = FakeGraph()
    summarizer = FakeSummarizer("摘要-1")
    settings = Settings(_env_file=None, max_history=4, summary_recent_messages=2)
    service = ChatService(store, graph, settings, summarizer=summarizer)
    conv_id = _seed(store, 6)

    service.chat(ChatRequest(message="latest", conversation_id=conv_id), "t1", "u1", None)

    # Six existing messages > max_history: the first four are folded, the last
    # two stay verbatim.
    assert [m["content"] for m in summarizer.calls[0]["messages"]] == [
        "m0",
        "m1",
        "m2",
        "m3",
    ]
    assert graph.calls[0]["summary"] == "摘要-1"
    assert [h["content"] for h in graph.calls[0]["history"]] == ["m4", "m5"]

    detail = store.get("t1", "u1", conv_id)
    assert detail["summary"] == "摘要-1"
    assert detail["summary_count"] == 4

    # The next turn folds new messages on top of the previous summary.
    summarizer.result = "摘要-2"
    service.chat(ChatRequest(message="again", conversation_id=conv_id), "t1", "u1", None)
    assert summarizer.calls[1]["previous_summary"] == "摘要-1"
    assert [m["content"] for m in summarizer.calls[1]["messages"]] == ["m4", "m5"]
    detail = store.get("t1", "u1", conv_id)
    assert detail["summary"] == "摘要-2"
    assert detail["summary_count"] == 6


def test_chat_keeps_raw_window_when_summary_unavailable() -> None:
    store = InMemoryConversationStore()
    graph = FakeGraph()
    settings = Settings(_env_file=None, max_history=4, summary_recent_messages=2)
    service = ChatService(
        store, graph, settings, summarizer=FakeSummarizer(None)
    )
    conv_id = _seed(store, 6)

    service.chat(ChatRequest(message="latest", conversation_id=conv_id), "t1", "u1", None)

    assert graph.calls[0]["summary"] == ""
    assert [h["content"] for h in graph.calls[0]["history"]] == ["m2", "m3", "m4", "m5"]
    detail = store.get("t1", "u1", conv_id)
    assert detail["summary"] == ""
    assert detail["summary_count"] == 0


def test_chat_stream_compacts_history() -> None:
    store = InMemoryConversationStore()
    graph = FakeStreamGraph()
    settings = Settings(_env_file=None, max_history=4, summary_recent_messages=2)
    service = ChatService(
        store, graph, settings, summarizer=FakeSummarizer("流式摘要")
    )
    conv_id = _seed(store, 6)

    events = _collect_stream(
        service, ChatRequest(message="hi", conversation_id=conv_id), "t1", "u1"
    )

    assert events[-1]["type"] == "done"
    detail = store.get("t1", "u1", conv_id)
    assert detail["summary"] == "流式摘要"
    assert detail["summary_count"] == 4


class FakeMemory:
    def __init__(self, recalled: list[str] | None = None) -> None:
        self.recalled = list(recalled or [])
        self.recall_calls: list[dict[str, Any]] = []
        self.extract_calls: list[dict[str, Any]] = []

    def recall(self, tenant_id, user_id, query, top_k=None):
        self.recall_calls.append(
            {"tenant": tenant_id, "user": user_id, "query": query, "top_k": top_k}
        )
        return self.recalled

    def extract_async(self, tenant_id, user_id, messages):
        self.extract_calls.append(
            {"tenant": tenant_id, "user": user_id, "messages": messages}
        )


def test_chat_injects_memories_and_extracts_turn() -> None:
    store = InMemoryConversationStore()
    graph = FakeGraph()
    memory = FakeMemory(["用户偏好简洁回答"])
    service = ChatService(store, graph, Settings(_env_file=None), memory=memory)

    service.chat(ChatRequest(message="怎么部署？"), "t1", "u1", None)

    assert graph.calls[0]["memories"] == ["用户偏好简洁回答"]
    assert memory.recall_calls[0]["tenant"] == "t1"
    assert memory.recall_calls[0]["query"] == "怎么部署？"
    assert len(memory.extract_calls) == 1
    turn = memory.extract_calls[0]["messages"]
    assert turn[0] == {"role": "user", "content": "怎么部署？"}
    assert turn[1]["role"] == "assistant"


def test_chat_stream_injects_memories_and_extracts_turn() -> None:
    store = InMemoryConversationStore()
    graph = FakeStreamGraph()
    memory = FakeMemory(["用户在做后端开发"])
    service = ChatService(store, graph, Settings(_env_file=None), memory=memory)

    events = _collect_stream(service, ChatRequest(message="hi"), "t1", "u1")

    assert events[-1]["type"] == "done"
    assert memory.recall_calls[0]["query"] == "hi"
    assert len(memory.extract_calls) == 1
    assert memory.extract_calls[0]["messages"][0]["content"] == "hi"


class FakeCorrections:
    def __init__(self, items: list[dict[str, Any]] | None = None, raises: bool = False):
        self.items = list(items or [])
        self.raises = raises
        self.calls: list[dict[str, Any]] = []

    def lookup(self, *, query, tenant_id, auth_header=None, limit=3):
        self.calls.append(
            {"query": query, "tenant": tenant_id, "auth_header": auth_header}
        )
        if self.raises:
            raise RuntimeError("gateway down")
        return self.items


def test_chat_injects_corrected_answers_before_retrieval() -> None:
    store = InMemoryConversationStore()
    graph = FakeGraph()
    corrected = [{"query": "怎么部署？", "answer": "使用 make up。", "score": 1.0}]
    corrections = FakeCorrections(corrected)
    service = ChatService(
        store, graph, Settings(_env_file=None), corrections=corrections
    )

    service.chat(ChatRequest(message="怎么部署 NexusFlow？"), "t1", "u1", "Bearer t")

    assert corrections.calls[0] == {
        "query": "怎么部署 NexusFlow？",
        "tenant": "t1",
        "auth_header": "Bearer t",
    }
    assert graph.calls[0]["corrected"] == corrected


def test_chat_stream_injects_corrected_answers() -> None:
    store = InMemoryConversationStore()
    graph = FakeStreamGraph()
    corrected = [{"query": "hi", "answer": "纠正后的回答", "score": 0.9}]
    service = ChatService(
        store,
        graph,
        Settings(_env_file=None),
        corrections=FakeCorrections(corrected),
    )

    events = _collect_stream(service, ChatRequest(message="hi"), "t1", "u1")

    assert events[-1]["type"] == "done"
    assert graph.stream_corrected == corrected


def test_chat_survives_correction_lookup_failure() -> None:
    store = InMemoryConversationStore()
    graph = FakeGraph()
    service = ChatService(
        store,
        graph,
        Settings(_env_file=None),
        corrections=FakeCorrections(raises=True),
    )

    resp = service.chat(ChatRequest(message="怎么部署？"), "t1", "u1", None)

    assert resp.answer == "generated answer"
    assert graph.calls[0]["corrected"] == []


def test_subagent_tool_events_become_runs_with_steps() -> None:
    events = [
        {"type": "tool_call", "tool": "subagent.finance.expert", "args": {}},
        {
            "type": "tool_result",
            "tool": "subagent.finance.expert",
            "ok": True,
            "result": {
                "agent": "finance.expert",
                "skill": "finance.review",
                "answer": "预算需审批",
                "steps": [{"label": "检索知识库", "kind": "step", "status": "done"}],
            },
        },
    ]

    runs = _subagent_tool_runs(events)

    assert len(runs) == 1
    assert runs[0]["agent"] == "finance.expert"
    assert runs[0]["skill"] == "finance.review"
    assert runs[0]["status"] == "done"
    assert runs[0]["mode"] == "tool"
    assert runs[0]["steps"][0]["label"] == "检索知识库"


def test_failed_subagent_tool_event_marks_error() -> None:
    events = [
        {"type": "tool_call", "tool": "subagent.chart", "args": {}},
        {
            "type": "tool_result",
            "tool": "subagent.chart",
            "ok": False,
            "result": {"error": "sandbox down"},
        },
    ]

    runs = _subagent_tool_runs(events)

    assert len(runs) == 1
    assert runs[0]["status"] == "error"
    assert runs[0]["error"] == "sandbox down"
    assert runs[0]["steps"] == []


def test_clarification_locks_active_subagent_for_follow_ups() -> None:
    store = InMemoryConversationStore()
    skills = FakeSkills(clarify=True)
    intent = StaticIntent("skill", skill="translate")
    service = ChatService(
        store,
        FakeGraph(),
        Settings(_env_file=None),
        intent=intent,
        skills=skills,
    )

    first = service.chat(ChatRequest(message="我要报销"), "t1", "u1", None)

    assert first.answer == "请补充报销金额"
    detail = store.get("t1", "u1", first.conversation_id)
    assert detail is not None
    assert detail["active_subagent"] == "translate"
    runs = store.list_subagents(first.conversation_id)
    assert runs[-1]["status"] == "clarify"
    assert runs[-1]["skill"] == "translate"

    # 下一轮意图识别仍判为知识问答，但会话粘性把它交回同一个 SubAgent。
    intent.intent = "knowledge_qa"
    intent.skill = None
    skills.clarify = False
    skills.answer_text = "已按 5000 元提交"
    second = service.chat(
        ChatRequest(message="5000 元", conversation_id=first.conversation_id),
        "t1",
        "u1",
        None,
    )

    assert second.answer == "已按 5000 元提交"
    assert [call["skill"] for call in skills.calls] == ["translate", "translate"]
    detail = store.get("t1", "u1", first.conversation_id)
    assert detail is not None
    assert detail["active_subagent"] == ""
    assert detail["messages"][-1]["content"] == "已按 5000 元提交"


def test_cancel_keywords_release_sticky_subagent() -> None:
    store = InMemoryConversationStore()
    skills = FakeSkills(clarify=True)
    intent = StaticIntent("skill", skill="translate")
    service = ChatService(
        store,
        FakeGraph(),
        Settings(_env_file=None),
        intent=intent,
        skills=skills,
    )
    first = service.chat(ChatRequest(message="我要报销"), "t1", "u1", None)
    assert store.get("t1", "u1", first.conversation_id)["active_subagent"] == "translate"

    intent.intent = "knowledge_qa"
    intent.skill = None
    reply = service.chat(
        ChatRequest(message="算了，帮我查报销制度", conversation_id=first.conversation_id),
        "t1",
        "u1",
        None,
    )

    assert reply.answer == "generated answer"
    assert len(skills.calls) == 1
    detail = store.get("t1", "u1", first.conversation_id)
    assert detail["active_subagent"] == ""
    assert detail["clarify_count"] == 0


def test_sticky_subagent_released_after_two_clarification_rounds() -> None:
    store = InMemoryConversationStore()
    skills = FakeSkills(clarify=True)
    intent = StaticIntent("skill", skill="translate")
    service = ChatService(
        store,
        FakeGraph(),
        Settings(_env_file=None),
        intent=intent,
        skills=skills,
    )
    first = service.chat(ChatRequest(message="我要报销"), "t1", "u1", None)
    intent.intent = "knowledge_qa"
    intent.skill = None
    service.chat(
        ChatRequest(message="5000 元", conversation_id=first.conversation_id),
        "t1",
        "u1",
        None,
    )
    detail = store.get("t1", "u1", first.conversation_id)
    assert detail["active_subagent"] == "translate"
    assert detail["clarify_count"] == 2

    reply = service.chat(
        ChatRequest(message="还是不对", conversation_id=first.conversation_id),
        "t1",
        "u1",
        None,
    )

    assert reply.answer == "generated answer"
    assert len(skills.calls) == 2
    detail = store.get("t1", "u1", first.conversation_id)
    assert detail["active_subagent"] == ""
    assert detail["clarify_count"] == 0


def test_sandbox_stdout_and_stderr_become_debug_steps() -> None:
    steps = _subagent_steps(
        {
            "sandbox_id": "sbx-1",
            "stdout": "加载数据\n渲染图表\n",
            "stderr": "警告：字体缺失",
        }
    )

    assert [step["label"] for step in steps] == [
        "加载数据",
        "渲染图表",
        "警告：字体缺失",
    ]
    assert [step["status"] for step in steps] == ["done", "done", "error"]
    assert all(step["round"] == 1 for step in steps)


def test_sdk_structured_steps_take_priority_over_logs() -> None:
    steps = _subagent_steps(
        {
            "stdout": (
                "普通日志 1\n"
                '__NEXUSFLOW_STEP__{"label": "加载数据", "detail": "50 行", "round": 2}\n'
                "普通日志 2\n"
            )
        }
    )

    assert [step["label"] for step in steps] == ["加载数据"]
    assert steps[0]["detail"] == "50 行"
    assert steps[0]["round"] == 2


def test_sandbox_log_fallback_keeps_only_tail_lines() -> None:
    stdout = "\n".join(f"line-{index}" for index in range(20))

    steps = _subagent_steps({"stdout": stdout})

    assert len(steps) == 12
    assert steps[0]["label"] == "line-8"
    assert steps[-1]["label"] == "line-19"


class FakeNL2SQL:
    def __init__(self, answer: str | None = "nl2sql answer") -> None:
        self.answer = answer
        self.calls: list[dict[str, Any]] = []

    def query(
        self,
        question: str,
        tenant_id: str = "",
        user_id: str = "",
        trace_id: str = "",
    ) -> str | None:
        self.calls.append(
            {"question": question, "tenant": tenant_id, "user": user_id}
        )
        return self.answer


def test_chat_routes_nl2sql_intent_to_read_only_query() -> None:
    store = InMemoryConversationStore()
    graph = FakeGraph()
    nl2sql = FakeNL2SQL("| 订单数 |\n| --- |\n| 42 |")
    service = ChatService(
        store,
        graph,
        Settings(_env_file=None),
        StaticIntent("nl2sql"),
        nl2sql=nl2sql,
    )

    resp = service.chat(ChatRequest(message="统计有多少订单"), "t1", "u1", None)

    assert resp.answer.startswith("| 订单数 |")
    assert resp.citations == []
    assert graph.calls == []
    assert nl2sql.calls[0]["question"] == "统计有多少订单"
    assert nl2sql.calls[0]["tenant"] == "t1"


def test_chat_stream_routes_nl2sql_intent() -> None:
    store = InMemoryConversationStore()
    service = ChatService(
        store,
        FakeGraph(),
        Settings(_env_file=None),
        StaticIntent("nl2sql"),
        nl2sql=FakeNL2SQL("| 销售额 |\n| --- |\n| 100 |"),
    )

    events = _collect_stream(
        service, ChatRequest(message="上个月销售额是多少"), "t1", "u1"
    )

    assert any(
        event.get("stage") == "nl2sql" and event.get("status") == "start"
        for event in events
    )
    tokens = "".join(e["content"] for e in events if e["type"] == "token")
    assert tokens.startswith("| 销售额 |")
    assert events[-1]["answer"].startswith("| 销售额 |")
    assert events[-1]["citations"] == []


def test_chat_falls_back_to_rag_when_nl2sql_unavailable() -> None:
    store = InMemoryConversationStore()
    graph = FakeGraph()
    service = ChatService(
        store,
        graph,
        Settings(_env_file=None),
        StaticIntent("nl2sql"),
        nl2sql=FakeNL2SQL(None),
    )

    resp = service.chat(ChatRequest(message="统计有多少订单"), "t1", "u1", None)

    assert resp.answer == "generated answer"
    assert len(graph.calls) == 1


def test_chat_stream_falls_back_when_nl2sql_unavailable() -> None:
    store = InMemoryConversationStore()
    graph = FakeStreamGraph()
    service = ChatService(
        store,
        graph,
        Settings(_env_file=None),
        StaticIntent("nl2sql"),
    )

    events = _collect_stream(service, ChatRequest(message="统计有多少订单"), "t1", "u1")

    assert any(
        event.get("stage") == "nl2sql" and event.get("status") == "degraded"
        for event in events
    )
    assert events[-1]["answer"] == "hello world"
    assert len(graph.retrieve_calls) == 1
