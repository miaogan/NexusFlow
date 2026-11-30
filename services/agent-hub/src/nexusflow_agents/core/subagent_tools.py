from __future__ import annotations

from typing import Any

from nexusflow_agents.core.hub import Hub
from nexusflow_agents.core.registry import (
    CAPABILITY_AGENT_CALL,
    AgentSpec,
)
from nexusflow_agents.core.tooling import ToolService, ToolSpec

# 租户 SubAgent 在推理循环里暴露成 subagent.<name> 工具，供 Supervisor 自主调用。
SUBAGENT_TOOL_PREFIX = "subagent."
APPROVAL_RISKS = {"write", "execute", "external"}


def subagent_tool_name(name: str) -> str:
    return f"{SUBAGENT_TOOL_PREFIX}{name}"


def _capability(spec: AgentSpec) -> str:
    if CAPABILITY_AGENT_CALL in spec.capabilities:
        return CAPABILITY_AGENT_CALL
    return next(iter(sorted(spec.capabilities)), "")


def _description(spec: AgentSpec) -> str:
    skills = "、".join(sorted(spec.skills)) or spec.name
    kind = {
        "llm": "领域专家（零代码）",
        "sandbox": "代码沙箱",
        "http": "远程服务",
    }.get(spec.kind, spec.kind)
    return (
        f"调用租户自定义 SubAgent「{spec.name}」（{kind}，技能：{skills}）。"
        "当用户问题明确属于该 SubAgent 的领域时使用；message 传入用户原问题。"
    )


def register_subagent_tool(
    tools: ToolService, hub: Hub, spec: AgentSpec
) -> bool:
    """Registers one tenant SubAgent as an LLM-callable tool."""
    capability = _capability(spec)
    if not spec.tenant_id or not capability or spec.kind == "local":
        return False
    name = subagent_tool_name(spec.name)

    def handler(payload: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
        result = hub.call_agent(spec.name, capability, payload, ctx, required=True)
        data = dict(result.data or {})
        data.setdefault("agent", spec.name)
        data.setdefault("skill", next(iter(sorted(spec.skills)), "") or spec.name)
        data.setdefault("subagent", spec.name)
        return data

    tools.register(
        ToolSpec(
            name=name,
            description=_description(spec),
            input_schema={
                "type": "object",
                "required": ["message"],
                "properties": {
                    "message": {"type": "string"},
                    "history": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "role": {"type": "string"},
                                "content": {"type": "string"},
                            },
                        },
                    },
                },
            },
            risk=spec.risk,
            timeout_ms=max(1000, spec.timeout_ms),
            requires_approval=spec.risk in APPROVAL_RISKS,
        ),
        handler,
        tenant_id=spec.tenant_id,
    )
    return True


def unregister_subagent_tool(
    tools: ToolService, name: str, tenant_id: str = ""
) -> bool:
    return tools.unregister(subagent_tool_name(name), tenant_id or None)


def register_subagent_tools(
    tools: ToolService, hub: Hub, specs: list[AgentSpec]
) -> int:
    """Bridges every visible custom SubAgent into the reasoning loop."""
    count = 0
    for spec in specs:
        if register_subagent_tool(tools, hub, spec):
            count += 1
    return count
