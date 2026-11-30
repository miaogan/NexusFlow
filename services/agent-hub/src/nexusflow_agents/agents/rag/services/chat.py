from __future__ import annotations

import json
import logging
import time
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from typing import Any
from uuid import uuid4

from starlette.concurrency import run_in_threadpool

from nexusflow_agents.agents.rag.core.config import Settings
from nexusflow_agents.agents.rag.graph import ChatGraph
from nexusflow_agents.agents.rag.schemas import (
    ChatRequest,
    ChatResponse,
    ConversationDetail,
    ConversationListResponse,
    MessageOut,
    SubAgentRun,
)
from nexusflow_agents.agents.rag.services.corrected import (
    CorrectedAnswerProvider,
    NullCorrectedAnswerProvider,
)
from nexusflow_agents.agents.rag.services.intent import HttpIntentClassifier, IntentClassifier
from nexusflow_agents.agents.rag.services.llm import current_usage
from nexusflow_agents.agents.rag.services.memory import ConversationMemory, HttpMemoryClient
from nexusflow_agents.agents.rag.services.nl2sql import NL2SQLService
from nexusflow_agents.agents.rag.services.reasoning import ApprovalPending, ReasoningLoop
from nexusflow_agents.agents.rag.services.retrieval import RetrievalUnavailable
from nexusflow_agents.agents.rag.services.skills import SkillRouter
from nexusflow_agents.agents.rag.services.store import (
    ConversationKBError,
    ConversationNotFound,
    ConversationStore,
)
from nexusflow_agents.agents.rag.services.summary import ConversationSummarizer, HttpSummarizer
from nexusflow_agents.core.audit import get_audit
from nexusflow_agents.core.guardrail import (
    DEFAULT_REFUSAL,
    ContentPolicyViolation,
    GuardrailClient,
    GuardrailVerdict,
    is_content_policy_error,
)
from nexusflow_agents.core.pii import MaskSession, get_pii_shield
from nexusflow_agents.core.registry import SUBAGENT_TOOL_PREFIX

APPROVAL_PENDING_ANSWER = "该操作需要人工审批，已暂停执行。"

logger = logging.getLogger(__name__)

# 调试视图最多展示的子 Agent 内部步骤数，避免异常上报撑爆记录。
MAX_SUBAGENT_STEPS = 24
MAX_SUBAGENT_TEXT = 800
# 反问粘性最多连续锁定两轮，超限自动释放，避免会话卡在某个技能里。
CLARIFY_MAX_ROUNDS = 2
# nexusflow_sdk.step() 输出的结构化步骤前缀。
STEP_MARKER = "__NEXUSFLOW_STEP__"
# 单轮问答最多持久化的运行事件数，防止异常长流撑爆 trace_events。
MAX_TRACE_EVENTS = 200
_ESCAPE_HINTS = (
    "取消",
    "算了",
    "不用了",
    "换个话题",
    "换一个话题",
    "先不",
    "退出",
    "stop",
    "cancel",
    "never mind",
)


def _escape_requested(message: str) -> bool:
    """识别用户放弃当前反问、切换话题的意图。

    仅对短句生效，避免把“结束日期是什么”这类正常问题误判为取消。
    """
    text = " ".join(str(message or "").split()).lower()
    if not text or len(text) > 24:
        return False
    return any(hint in text for hint in _ESCAPE_HINTS)


def _step_int(value: Any) -> int:
    try:
        return max(0, int(value or 0))
    except (TypeError, ValueError):
        return 0


def _step_text(value: Any, limit: int = MAX_SUBAGENT_TEXT) -> str:
    text = "" if value is None else str(value)
    return text if len(text) <= limit else f"{text[: limit - 1]}…"


def _sandbox_steps(data: dict[str, Any]) -> list[dict[str, Any]]:
    """沙箱子 Agent 没有自报步骤时，用执行元数据补一条内部步骤。"""
    sandbox_id = _step_text(data.get("sandbox_id"), 120)
    if not sandbox_id:
        return []
    runtime = _step_text(data.get("runtime") or "python", 40)
    return [
        {
            "key": "sandbox",
            "label": "沙箱执行",
            "kind": "step",
            "status": "done",
            "detail": f"{runtime} · {sandbox_id}",
            "duration_ms": 0,
            "round": 1,
        }
    ]


def _structured_log_steps(
    data: dict[str, Any], limit: int = 12
) -> list[dict[str, Any]]:
    """优先提取 nexusflow_sdk.step() 输出的结构化步骤。"""
    steps: list[dict[str, Any]] = []
    for stream, default_status in (("stdout", "done"), ("stderr", "error")):
        for line in str(data.get(stream) or "").splitlines():
            text = line.strip()
            if not text.startswith(STEP_MARKER):
                continue
            try:
                payload = json.loads(text[len(STEP_MARKER) :].strip())
            except json.JSONDecodeError:
                continue
            if not isinstance(payload, dict):
                continue
            status = str(payload.get("status") or default_status)
            if status not in {"done", "running", "error", "skipped"}:
                status = default_status
            steps.append(
                {
                    "key": f"step-{len(steps)}",
                    "label": _step_text(
                        payload.get("label") or payload.get("name") or "步骤", 80
                    ),
                    "kind": "step",
                    "status": status,
                    "detail": _step_text(payload.get("detail")),
                    "duration_ms": _step_int(payload.get("duration_ms")),
                    "round": max(1, _step_int(payload.get("round")) or 1),
                }
            )
            if len(steps) >= limit:
                return steps
    return steps


def _log_steps(data: dict[str, Any], limit: int = 12) -> list[dict[str, Any]]:
    """把沙箱输出转成可回放的内部步骤。

    优先使用 ``nexusflow_sdk.step()`` 的结构化埋点；没有埋点时只保留最后
    ``limit`` 行日志作为兜底，避免循环 print 刷屏并挤掉真正的错误堆栈。
    """
    structured = _structured_log_steps(data, limit)
    if structured:
        return structured
    lines: list[tuple[str, str]] = []
    for stream, status in (("stdout", "done"), ("stderr", "error")):
        for line in str(data.get(stream) or "").splitlines():
            text = line.strip()
            if text:
                lines.append((text, status))
    steps: list[dict[str, Any]] = []
    for text, status in lines[-limit:]:
        steps.append(
            {
                "key": f"log-{len(steps)}",
                "label": _step_text(text, 80),
                "kind": "step",
                "status": status,
                "detail": _step_text(text),
                "duration_ms": 0,
                "round": 1,
            }
        )
    return steps


def _raw_steps(data: dict[str, Any]) -> list[tuple[dict[str, Any], int]]:
    """展开子 Agent 的步骤清单，返回 (原始步骤, 轮次) 列表。

    支持三种写法：
    - ``steps`` 里每项自带 ``round``（平铺）；
    - ``rounds: [{round?, steps: [...]}, ...]``（按轮嵌套）；
    - OpenAI 风格 ``tool_calls``（视为第 1 轮）。
    步骤可以放在顶层，也可以放在 ``output`` 里（沙箱通过 output_json 回传）。
    """
    output = data.get("output")
    for source in (data, output if isinstance(output, dict) else None):
        if not isinstance(source, dict):
            continue
        rounds = source.get("rounds")
        if isinstance(rounds, list) and rounds:
            pairs: list[tuple[dict[str, Any], int]] = []
            for round_index, round_item in enumerate(rounds):
                if not isinstance(round_item, dict):
                    continue
                number = _step_int(round_item.get("round")) or round_index + 1
                for step in round_item.get("steps") or []:
                    if isinstance(step, dict):
                        pairs.append((step, number))
            if pairs:
                return pairs
        for key, default_round in (("steps", 1), ("tool_calls", 1)):
            items = source.get(key)
            if isinstance(items, list) and items:
                return [
                    (item, _step_int(item.get("round")) or default_round)
                    for item in items
                    if isinstance(item, dict)
                ]
    return []


def _subagent_steps(data: dict[str, Any]) -> list[dict[str, Any]]:
    """提取子 Agent 自报的内部步骤（内部循环 / 工具调用）。

    每个步骤带 ``round``，前端据此把内部执行还原成多轮循环。
    无法识别时退回沙箱执行元数据，保证调试视图至少能看到一次内部执行。
    """
    pairs = _raw_steps(data)
    steps: list[dict[str, Any]] = []
    for index, (item, round_number) in enumerate(pairs[:MAX_SUBAGENT_STEPS]):
        tool = item.get("tool") if isinstance(item.get("tool"), dict) else None
        name = _step_text(
            item.get("name") or item.get("label") or (tool or {}).get("name"),
            80,
        )
        status = str(item.get("status") or "done")
        if status not in {"done", "running", "error", "skipped"}:
            status = "done"
        step: dict[str, Any] = {
            "key": _step_text(item.get("key") or f"step-{index}", 80),
            "label": name or f"步骤 {index + 1}",
            "kind": "tool" if tool or item.get("kind") == "tool" else "step",
            "status": status,
            "detail": _step_text(item.get("detail")),
            "duration_ms": _step_int(item.get("duration_ms")),
            "round": max(1, round_number),
        }
        if tool:
            args = tool.get("args")
            step["tool"] = {
                "name": _step_text(tool.get("name") or name, 80),
                "args": args if isinstance(args, dict) else {},
                "result": _step_text(tool.get("result")),
            }
        steps.append(step)
    # 沙箱日志（stdout/stderr）自动转成步骤，未自报 steps 时也能看到执行过程。
    steps.extend(_log_steps(data))
    if steps:
        return steps[:MAX_SUBAGENT_STEPS]
    return _sandbox_steps(data)


def _subagent_tool_runs(events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """把推理循环里的 ``subagent.<name>`` 工具调用还原成子 Agent 运行记录。

    这样 Supervisor 串联多个 SubAgent 时，每个被调用的子 Agent 都会在轨迹坞
    里拥有自己的运行窗口与内部 steps。
    """
    started: dict[str, tuple[str, float]] = {}
    runs: list[dict[str, Any]] = []
    for event in events:
        kind = event.get("type")
        tool = str(event.get("tool") or "")
        if not tool.startswith(SUBAGENT_TOOL_PREFIX):
            continue
        if kind == "tool_call":
            started[tool] = (datetime.now(UTC).isoformat(), time.monotonic())
            continue
        if kind != "tool_result":
            continue
        started_at, began = started.pop(tool, (None, None))
        data = event.get("result") if isinstance(event.get("result"), dict) else {}
        ok = bool(event.get("ok", True))
        ended_at = datetime.now(UTC).isoformat()
        runs.append(
            {
                "skill": _step_text(
                    data.get("skill") or tool[len(SUBAGENT_TOOL_PREFIX) :], 80
                ),
                "agent": _step_text(
                    data.get("agent") or tool[len(SUBAGENT_TOOL_PREFIX) :], 80
                ),
                "status": "done" if ok else "error",
                "started_at": started_at or ended_at,
                "ended_at": ended_at,
                "duration_ms": (
                    int((time.monotonic() - began) * 1000) if began is not None else 0
                ),
                "error": "" if ok else _step_text(data.get("error") or "subagent failed"),
                "mode": "tool",
                "steps": _subagent_steps(data) if ok else [],
            }
        )
    return runs


class ChatService:
    """Coordinates conversation persistence with the LangGraph pipeline."""

    def __init__(
        self,
        store: ConversationStore,
        graph: ChatGraph,
        settings: Settings,
        intent: IntentClassifier | None = None,
        summarizer: ConversationSummarizer | None = None,
        memory: ConversationMemory | None = None,
        corrections: CorrectedAnswerProvider | None = None,
        reasoning: ReasoningLoop | None = None,
        skills: SkillRouter | None = None,
        guardrail: GuardrailClient | None = None,
        nl2sql: NL2SQLService | None = None,
    ) -> None:
        self._store = store
        self._graph = graph
        self._settings = settings
        # Default classifier degrades to knowledge QA without a configured URL.
        self._intent: IntentClassifier = intent or HttpIntentClassifier("")
        # Default summarizer is a no-op without a configured URL.
        self._summarizer: ConversationSummarizer = summarizer or HttpSummarizer("")
        # Default memory client is a no-op without a configured URL.
        self._memory: ConversationMemory = memory or HttpMemoryClient("")
        # Default correction lookup is a no-op without a configured gateway.
        self._corrections: CorrectedAnswerProvider = (
            corrections or NullCorrectedAnswerProvider()
        )
        # Optional multi-turn tool loop; disabled unless reasoning is enabled.
        self._reasoning = reasoning
        # Optional tenant-scoped skill router for custom SubAgents.
        self._skills = skills
        # Optional NL2SQL routing through the workflow engine's read-only node.
        self._nl2sql = nl2sql
        # Optional guardrail client; empty URL disables the RAG-side check.
        self._guardrail = guardrail or GuardrailClient(
            settings.guardrail_url,
            settings.guardrail_token,
            settings.guardrail_timeout_seconds,
            settings.guardrail_fail_mode,
        )

    def _prepare_history(
        self, conv: dict[str, Any], tenant_id: str = ""
    ) -> tuple[list[dict[str, str]], str]:
        """Returns the recent window plus a rolling summary of older turns.

        Once the conversation outgrows ``max_history``, the messages between
        the already-summarized prefix and the recent window are folded into the
        summary. If the summary agent is unavailable the raw window is kept, so
        a summary outage only costs context, never correctness.
        """
        messages = conv.get("messages", [])
        summary = conv.get("summary") or ""
        count = int(conv.get("summary_count") or 0)
        limit = self._settings.max_history
        total = len(messages)

        if total > limit:
            recent = min(limit, max(2, self._settings.summary_recent_messages))
            end = total - recent
            if end > count:
                folded = [
                    {"role": m["role"], "content": m["content"]}
                    for m in messages[count:end]
                ]
                new_summary = self._summarizer.summarize(summary, folded, tenant_id)
                if new_summary:
                    summary = new_summary
                    count = end
                    self._store.set_summary(conv["id"], summary, count)

        start = count if total - count <= limit else total - limit
        history = [
            {"role": m["role"], "content": m["content"]}
            for m in messages[start:]
        ]
        return history, summary

    @staticmethod
    def _request_history(req: ChatRequest) -> list[dict[str, str]]:
        """History supplied by stateless callers (OpenAI-compatible facade)."""
        items: list[dict[str, str]] = []
        for m in req.history or []:
            if m.role in ("user", "assistant") and m.content.strip():
                items.append({"role": m.role, "content": m.content})
        return items

    @staticmethod
    def _ephemeral_message(role: str, content: str) -> dict[str, str]:
        """Envelope for stateless turns that are never written to the store."""
        return {
            "id": str(uuid4()),
            "role": role,
            "content": content,
            "created_at": datetime.now(UTC).isoformat(),
        }

    async def _persist_reply(
        self,
        conv: dict[str, Any] | None,
        answer: str,
        citations: list[dict[str, Any]],
        usage: dict[str, int] | None = None,
        trace_events: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        """Stores the assistant turn, or returns an ephemeral envelope."""
        if conv is None:
            return self._ephemeral_message("assistant", answer)
        return await run_in_threadpool(
            self._store.append,
            conv["id"],
            "assistant",
            answer,
            citations,
            usage,
            trace_events,
        )

    @staticmethod
    def _conversation_id(conv: dict[str, Any] | None) -> str:
        return conv["id"] if conv is not None else ""

    @staticmethod
    def _usage_payload() -> dict[str, int] | None:
        """Real token usage reported by the LLM, or None when unavailable."""
        usage = current_usage()
        if usage is None or usage.total_tokens == 0:
            return None
        return {
            "prompt_tokens": usage.prompt_tokens,
            "completion_tokens": usage.completion_tokens,
            "total_tokens": usage.total_tokens,
        }

    def _remember(
        self, tenant_id: str, user_id: str, message: str, answer: str
    ) -> None:
        """Fires cross-session memory extraction without blocking the reply."""
        self._memory.extract_async(
            tenant_id,
            user_id,
            [
                {"role": "user", "content": message},
                {"role": "assistant", "content": answer},
            ],
        )

    def _guardrail_input(
        self,
        message: str,
        history: list[dict[str, str]],
        tenant_id: str,
        trace_id: str = "",
    ) -> GuardrailVerdict | None:
        text = message
        if history:
            recent = "\n".join(
                str(item.get("content") or "") for item in history[-3:]
            ).strip()
            if recent:
                text = f"{message}\n{recent}"
        verdict = self._guardrail.check(text, "input", tenant_id, trace_id)
        return verdict if verdict.blocked else None

    def _audit_guardrail(
        self,
        direction: str,
        verdict: GuardrailVerdict,
        tenant_id: str,
        user_id: str,
        trace_id: str | None = None,
    ) -> None:
        try:
            get_audit().record(
                f"guardrail.{direction}_block",
                tenant_id=tenant_id,
                user_id=user_id,
                trace_id=trace_id or "",
                resource="chat",
                risk="read",
                decision=verdict.action,
                status="blocked",
                detail={
                    "categories": verdict.categories,
                    "policy_version": verdict.policy_version,
                },
            )
        except Exception as exc:  # noqa: BLE001 - auditing must not fail a turn
            logger.warning("guardrail audit failed: %s", exc)

    def _guardrail_refusal(
        self,
        conv: dict[str, Any] | None,
        message: str,
        tenant_id: str,
        user_id: str,
        trace_id: str | None = None,
    ) -> ChatResponse:
        refusal = DEFAULT_REFUSAL
        self._audit_guardrail(
            "output", GuardrailVerdict(action="block"), tenant_id, user_id, trace_id
        )
        if conv is not None:
            self._store.append(conv["id"], "user", message, [])
            msg = self._store.append(conv["id"], "assistant", refusal, [], None)
        else:
            msg = self._ephemeral_message("assistant", refusal)
        return ChatResponse(
            conversation_id=conv["id"] if conv is not None else "",
            message_id=msg["id"],
            answer=refusal,
            citations=[],
            trace_id=None,
            created_at=msg["created_at"],
            usage=None,
            blocked=True,
        )

    def _pii_session(self) -> MaskSession:
        return get_pii_shield(self._settings).session()

    @staticmethod
    def _mask_history(
        session: MaskSession, history: list[dict[str, str]]
    ) -> list[dict[str, str]]:
        return [
            {"role": item.get("role", ""), "content": session.mask(item.get("content", ""))}
            for item in history
        ]

    @staticmethod
    def _mask_corrected(
        session: MaskSession, corrected: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        return [
            {
                **item,
                "answer": session.mask(str(item.get("answer") or "")),
                "query": session.mask(str(item.get("query") or "")),
            }
            for item in corrected
        ]

    @staticmethod
    def _audit_pii(
        session: MaskSession,
        tenant_id: str,
        user_id: str,
        trace_id: str | None,
    ) -> None:
        if session.total() == 0:
            return
        try:
            get_audit().record(
                "pii.mask",
                tenant_id=tenant_id,
                user_id=user_id,
                trace_id=trace_id or "",
                resource="chat",
                risk="read",
                decision="masked",
                status="ok",
                detail={
                    "types": session.counts(),
                    "count": session.total(),
                    "restore_output": session.restore_output,
                },
            )
        except Exception as exc:  # noqa: BLE001 - auditing must not fail a turn
            logger.warning("pii audit failed: %s", exc)

    def _corrected_answers(        self, message: str, tenant_id: str, auth_header: str | None
    ) -> list[dict[str, Any]]:
        """Matches historical corrected answers before retrieval.

        Corrections are best-effort: any lookup failure returns no corrections
        so a review-store outage only costs answer quality, never availability.
        """
        try:
            return (
                self._corrections.lookup(
                    query=message, tenant_id=tenant_id, auth_header=auth_header
                )
                or []
            )
        except Exception:  # noqa: BLE001 - corrections must never fail a turn
            return []

    def _reasoning_state(
        self,
        *,
        message: str,
        history: list[dict[str, str]],
        summary: str,
        memories: list[str],
        corrected: list[dict[str, Any]],
        top_k: int,
        req: ChatRequest,
        tenant_id: str,
        user_id: str,
        auth_header: str | None,
        prompt_message: str | None = None,
        prompt_history: list[dict[str, str]] | None = None,
        prompt_summary: str | None = None,
        prompt_memories: list[str] | None = None,
        prompt_corrected: list[dict[str, Any]] | None = None,
        session: MaskSession | None = None,
    ) -> dict[str, Any] | None:
        """Runs retrieval + the reasoning loop; None means fall back.

        Retrieval always sees the original query so PII searches still work;
        the prompt receives the masked variants.
        """
        if self._reasoning is None or not self._reasoning.enabled:
            return None
        try:
            retrieved = self._graph.retrieve(
                query=message,
                tenant_id=tenant_id,
                top_k=top_k,
                kb_id=req.kb_id,
                filters=req.filters,
                auth_header=auth_header,
            )
        except Exception:  # noqa: BLE001 - retrieval failure falls back to graph
            return None
        chunks = retrieved.get("chunks") or []
        prompt_chunks = session.mask_chunks(chunks) if session is not None else chunks
        try:
            outcome = self._reasoning.run(
                query=prompt_message if prompt_message is not None else message,
                history=prompt_history if prompt_history is not None else history,
                chunks=prompt_chunks,
                summary=prompt_summary if prompt_summary is not None else summary,
                memories=prompt_memories if prompt_memories is not None else memories,
                corrected=prompt_corrected if prompt_corrected is not None else corrected,
                envelope={
                    "tenant_id": tenant_id,
                    "user_id": user_id,
                    "trace_id": retrieved.get("trace_id") or "",
                    "approval_id": req.approval_id or "",
                },
                auth_header=auth_header,
                extra_ctx={
                    "kb_id": req.kb_id,
                    "filters": req.filters,
                    "top_k": top_k,
                    # 沙箱子 Agent 会收到滚动摘要与检索上下文。
                    "summary": (
                        prompt_summary if prompt_summary is not None else summary
                    ),
                    "chunks": prompt_chunks,
                },
            )
        except ApprovalPending as exc:
            return {
                "answer": APPROVAL_PENDING_ANSWER
                + f"（approval_id={exc.approval_id}）",
                "citations": self._graph.citations(chunks),
                "trace_id": retrieved.get("trace_id"),
                "subagents": [],
            }
        except Exception:  # noqa: BLE001 - tool loop must never break chat
            return None
        if not outcome.answer:
            return None
        return {
            "answer": outcome.answer,
            "citations": self._graph.citations(chunks),
            "trace_id": retrieved.get("trace_id"),
            # Supervisor 调用的子 Agent 也要落库，刷新后仍可回放。
            "subagents": _subagent_tool_runs(outcome.events),
        }

    def _available_skills(self, tenant_id: str) -> list[str]:
        if self._skills is None:
            return []
        try:
            return self._skills.available(tenant_id)
        except Exception:  # noqa: BLE001 - routing must never break chat
            return []

    def _invoke_skill(
        self,
        skill: str,
        message: str,
        history: list[dict[str, str]],
        tenant_id: str,
        user_id: str,
        auth_header: str | None,
        kb_id: str = "",
    ) -> dict[str, Any] | None:
        if not skill or self._skills is None:
            return None
        try:
            data = self._skills.invoke(
                skill,
                message,
                history,
                tenant_id=tenant_id,
                user_id=user_id,
                auth_header=auth_header,
                kb_id=kb_id,
            )
        except Exception as exc:  # noqa: BLE001 - degrade to normal RAG
            logger.warning("skill %s failed, falling back to RAG: %s", skill, exc)
            return None
        # 反问澄清：SubAgent 可返回 need_clarification + question，由会话保持
        # active_subagent，下一轮直接回到同一个子 Agent。
        clarify = bool(data.get("need_clarification") or data.get("need_clarify"))
        question = str(data.get("question") or data.get("clarification") or "").strip()
        answer = question if clarify and question else self._skills.answer(data).strip()
        if not answer:
            return None
        trace_id = data.get("trace_id")
        return {
            "answer": answer,
            "trace_id": trace_id if isinstance(trace_id, str) else None,
            "need_clarification": clarify,
            "question": question,
            # 子 Agent 自报的内部步骤，随运行记录一起展示在调试视图。
            "steps": _subagent_steps(data),
        }

    def _skill_agent(self, tenant_id: str, skill: str) -> str:
        """Resolves which SubAgent serves a skill, for lineage labels."""
        if self._skills is None:
            return ""
        try:
            for item in self._skills.describe(tenant_id):
                if str(item.get("skill")) == skill:
                    return str(item.get("agent") or "")
        except Exception:  # noqa: BLE001 - labeling must never break a turn
            return ""
        return ""

    def _record_subagent(
        self,
        conv: dict[str, Any] | None,
        message_id: str,
        skill: str,
        status: str,
        started_at: str,
        ended_at: str | None,
        duration_ms: int,
        error: str = "",
        tenant_id: str = "",
        agent: str = "",
        steps: list[dict[str, Any]] | None = None,
        mode: str = "skill",
        depth: int = 1,
        detail: str = "",
    ) -> dict[str, Any] | None:
        """Persists one SubAgent run; lineage failures never fail the turn."""
        if conv is None or not skill:
            return None
        try:
            return self._store.record_subagent(
                conv["id"],
                message_id,
                skill,
                agent or self._skill_agent(tenant_id, skill),
                status,
                started_at,
                ended_at,
                duration_ms,
                self._usage_payload(),
                error,
                mode,
                depth,
                detail,
                steps,
            )
        except Exception as exc:  # noqa: BLE001 - lineage is best-effort
            logger.warning("record subagent failed: %s", exc)
            return None

    def chat(
        self,
        req: ChatRequest,
        tenant_id: str,
        user_id: str,
        auth_header: str | None,
    ) -> ChatResponse:
        message = req.message.strip()
        if req.stateless:
            conv = None
            history = self._request_history(req)
            summary = ""
        else:
            if req.conversation_id:
                conv = self._store.get(tenant_id, user_id, req.conversation_id)
                if conv is None:
                    raise ConversationNotFound("conversation not found")
                if (conv.get("kb_id") or "default") != (req.kb_id or "default"):
                    raise ConversationKBError(
                        "conversation belongs to a different knowledge base"
                    )
            else:
                conv = self._store.create(
                    tenant_id,
                    user_id,
                    message[:40],
                    req.kb_id or "default",
                    req.workflow_id or "",
                )
            history, summary = self._prepare_history(conv, tenant_id)
        blocked = self._guardrail_input(message, history, tenant_id)
        if blocked is not None:
            refusal = blocked.refusal or DEFAULT_REFUSAL
            self._audit_guardrail("input", blocked, tenant_id, user_id)
            if conv is not None:
                self._store.append(conv["id"], "user", message, [])
                msg = self._store.append(conv["id"], "assistant", refusal, [], None)
            else:
                msg = self._ephemeral_message("assistant", refusal)
            return ChatResponse(
                conversation_id=conv["id"] if conv is not None else "",
                message_id=msg["id"],
                answer=refusal,
                citations=[],
                trace_id=None,
                created_at=msg["created_at"],
                usage=None,
                blocked=True,
            )
        active_subagent = (
            str(conv.get("active_subagent") or "") if conv is not None else ""
        )
        active_rounds = (
            int(conv.get("clarify_count") or 0) if conv is not None else 0
        )
        # 逃生舱：用户明确取消/切换话题，或已连续反问两轮仍未满足时释放锁定。
        if active_subagent and (
            _escape_requested(message) or active_rounds >= CLARIFY_MAX_ROUNDS
        ):
            self._store.set_active_subagent(conv["id"], "", 0)
            active_subagent = ""
            active_rounds = 0

        memories = self._memory.recall(
            tenant_id, user_id, message, self._settings.memory_top_k
        )

        # Persist the user turn before generation so a failed generation still
        # leaves the question visible for a retry. Stateless turns own no record.
        if conv is not None:
            self._store.append(conv["id"], "user", message, [])

        top_k = req.top_k or self._settings.default_top_k
        top_k = max(1, min(top_k, self._settings.max_top_k))

        session = self._pii_session()
        masked_message = session.mask(message)
        masked_history = self._mask_history(session, history)
        masked_summary = session.mask(summary)
        masked_memories = [session.mask(item) for item in memories]

        skills = self._available_skills(tenant_id)
        intent = self._intent.classify(
            masked_message, masked_history, tenant_id=tenant_id, skills=skills
        )
        # 上一轮子 Agent 正在反问时，本轮回答直接回到同一个 SubAgent。
        if (
            intent.get("intent") != "skill"
            and active_subagent in skills
            and active_rounds < CLARIFY_MAX_ROUNDS
        ):
            intent = {
                **intent,
                "intent": "skill",
                "skill": active_subagent,
                "need_retrieval": False,
                "source": "sticky",
            }
        citations: list[dict[str, Any]] = []
        answer = ""
        trace_id = None
        subagent: dict[str, Any] | None = None
        reasoning_subagents: list[dict[str, Any]] = []
        if intent.get("intent") == "nl2sql":
            nl2sql_answer = None
            if self._nl2sql is not None:
                nl2sql_answer = self._nl2sql.query(
                    masked_message,
                    tenant_id=tenant_id,
                    user_id=user_id,
                )
            if nl2sql_answer:
                answer = nl2sql_answer
            else:
                # 引擎未配置或执行失败：降级为知识库问答，保证会话可用。
                intent = {
                    **intent,
                    "intent": "knowledge_qa",
                    "need_retrieval": True,
                    "reason": f"{intent.get('reason') or 'NL2SQL'}；已降级为知识库问答",
                }
        if answer:
            pass
        elif intent.get("intent") == "skill":
            skill_name = str(intent.get("skill") or "")
            started_at = datetime.now(UTC).isoformat()
            started = time.monotonic()
            skill_result = self._invoke_skill(
                skill_name,
                masked_message,
                masked_history,
                tenant_id,
                user_id,
                auth_header,
                req.kb_id or "",
            )
            duration_ms = int((time.monotonic() - started) * 1000)
            if skill_result is not None:
                answer = str(skill_result["answer"])
                trace_id = skill_result.get("trace_id")
                clarify = bool(skill_result.get("need_clarification"))
                subagent = {
                    "skill": skill_name,
                    "status": "clarify" if clarify else "done",
                    "started_at": started_at,
                    "ended_at": datetime.now(UTC).isoformat(),
                    "duration_ms": duration_ms,
                    "detail": "等待用户补充信息" if clarify else "",
                    "steps": skill_result.get("steps") or [],
                }
                if conv is not None:
                    # 反问时锁定并累计轮次，下一轮追问继续交给同一个子 Agent。
                    rounds = (
                        active_rounds + 1
                        if clarify and active_subagent == skill_name
                        else (1 if clarify else 0)
                    )
                    self._store.set_active_subagent(
                        conv["id"], skill_name if clarify else "", rounds
                    )
            else:
                # A stale/unavailable skill must not break the turn.
                subagent = {
                    "skill": skill_name,
                    "status": "degraded",
                    "started_at": started_at,
                    "ended_at": datetime.now(UTC).isoformat(),
                    "duration_ms": duration_ms,
                    "error": "skill unavailable; fell back to retrieval",
                }
                if conv is not None and active_subagent:
                    self._store.set_active_subagent(conv["id"], "")
                intent = {
                    **intent,
                    "intent": "knowledge_qa",
                    "need_retrieval": True,
                    "skill": None,
                }

        if answer:
            pass
        elif intent.get("need_retrieval", True):
            corrected = self._corrected_answers(message, tenant_id, auth_header)
            masked_corrected = self._mask_corrected(session, corrected)
            state = self._reasoning_state(
                message=message,
                history=history,
                summary=summary,
                memories=memories,
                corrected=corrected,
                top_k=top_k,
                req=req,
                tenant_id=tenant_id,
                user_id=user_id,
                auth_header=auth_header,
                prompt_message=masked_message,
                prompt_history=masked_history,
                prompt_summary=masked_summary,
                prompt_memories=masked_memories,
                prompt_corrected=masked_corrected,
                session=session,
            )
            if state is not None:
                answer = state.get("answer") or ""
                citations = state.get("citations") or []
                trace_id = state.get("trace_id")
                reasoning_subagents = state.get("subagents") or []
            elif session.enabled:
                # PII mode retrieves with the original query so searches for a
                # phone/email still hit, then generates from masked context.
                retrieved = self._graph.retrieve(
                    query=message,
                    tenant_id=tenant_id,
                    top_k=top_k,
                    kb_id=req.kb_id,
                    filters=req.filters,
                    auth_header=auth_header,
                )
                chunks = retrieved.get("chunks") or []
                answer = self._graph.generate(
                    masked_message,
                    masked_history,
                    session.mask_chunks(chunks),
                    summary=masked_summary,
                    memories=masked_memories,
                    corrected=masked_corrected,
                    tenant_id=tenant_id,
                )
                citations = self._graph.citations(chunks)
                trace_id = retrieved.get("trace_id")
            else:
                state = self._graph.invoke(
                    tenant_id=tenant_id,
                    user_id=user_id,
                    query=message,
                    history=history,
                    summary=summary,
                    memories=memories,
                    top_k=top_k,
                    kb_id=req.kb_id,
                    filters=req.filters,
                    auth_header=auth_header,
                    corrected=corrected,
                )
                answer = state.get("answer") or ""
                citations = state.get("citations") or []
                trace_id = state.get("trace_id")
        else:
            answer = self._graph.generate_intent_answer(
                str(intent.get("intent") or "clarify"),
                masked_message,
                masked_history,
                summary=masked_summary,
                memories=masked_memories,
                tenant_id=tenant_id,
            )
            citations = []
            trace_id = None

        answer = session.output(answer)
        self._audit_pii(session, tenant_id, user_id, trace_id)
        if conv is not None:
            msg = self._store.append(
                conv["id"], "assistant", answer, citations, self._usage_payload()
            )
        else:
            msg = self._ephemeral_message("assistant", answer)
        if subagent is not None:
            self._record_subagent(
                conv, msg["id"], tenant_id=tenant_id, **subagent
            )
        for run in reasoning_subagents:
            self._record_subagent(conv, msg["id"], tenant_id=tenant_id, **run)
        self._remember(tenant_id, user_id, masked_message, answer)

        return ChatResponse(
            conversation_id=conv["id"] if conv is not None else "",
            message_id=msg["id"],
            answer=answer,
            citations=citations,
            trace_id=trace_id,
            created_at=msg["created_at"],
            usage=self._usage_payload(),
            blocked=answer.strip() == DEFAULT_REFUSAL,
        )

    async def chat_stream(
        self,
        req: ChatRequest,
        tenant_id: str,
        user_id: str,
        auth_header: str | None,
    ) -> AsyncIterator[dict[str, Any]]:
        """Streams pipeline events and persists the runtime trace of the turn.

        The wrapper records every non-token event with a timestamp and writes
        it to the assistant message once the turn finishes, so a historical
        conversation can replay the same trace in the console.
        """
        trace_events: list[dict[str, Any]] = []
        async for event in self._chat_stream_impl(
            req, tenant_id, user_id, auth_header
        ):
            event_type = str(event.get("type") or "")
            if event_type != "token" and len(trace_events) < MAX_TRACE_EVENTS:
                trace_events.append({**event, "ts": int(time.time() * 1000)})
            if event_type == "done":
                conversation_id = str(event.get("conversation_id") or "")
                message_id = str(event.get("message_id") or "")
                if conversation_id and message_id:
                    try:
                        await run_in_threadpool(
                            self._store.set_trace_events,
                            conversation_id,
                            message_id,
                            trace_events,
                        )
                    except Exception as exc:  # noqa: BLE001 - trace is best-effort
                        logger.warning("persist trace events failed: %s", exc)
            yield event

    async def _chat_stream_impl(
        self,
        req: ChatRequest,
        tenant_id: str,
        user_id: str,
        auth_header: str | None,
    ) -> AsyncIterator[dict[str, Any]]:
        """Streams pipeline events: retrieve → sources → generate tokens → done.

        Event shapes are consumed by the Go gateway (SSE relay) and the web
        console (stage timeline, source panel, inline [n] jumps).
        """
        message = req.message.strip()
        if req.stateless:
            conv = None
            history = self._request_history(req)
            summary = ""
        else:
            if req.conversation_id:
                conv = await run_in_threadpool(
                    self._store.get, tenant_id, user_id, req.conversation_id
                )
                if conv is None:
                    yield {"type": "error", "error": "conversation not found"}
                    return
                if (conv.get("kb_id") or "default") != (req.kb_id or "default"):
                    yield {
                        "type": "error",
                        "error": "conversation belongs to a different knowledge base",
                    }
                    return
            else:
                conv = await run_in_threadpool(
                    self._store.create,
                    tenant_id,
                    user_id,
                    message[:40],
                    req.kb_id or "default",
                    req.workflow_id or "",
                )
            history, summary = await run_in_threadpool(
                self._prepare_history, conv, tenant_id
            )

        blocked = self._guardrail_input(message, history, tenant_id)
        if blocked is not None:
            refusal = blocked.refusal or DEFAULT_REFUSAL
            self._audit_guardrail("input", blocked, tenant_id, user_id)
            if conv is not None:
                await run_in_threadpool(
                    self._store.append, conv["id"], "user", message, []
                )
                msg = await run_in_threadpool(
                    self._store.append, conv["id"], "assistant", refusal, [], None
                )
            else:
                msg = self._ephemeral_message("assistant", refusal)
            yield {
                "type": "error",
                "code": "content_policy_violation",
                "error": refusal,
                "categories": blocked.categories,
            }
            yield {
                "type": "done",
                "blocked": True,
                "conversation_id": conv["id"] if conv is not None else "",
                "message_id": msg["id"],
                "answer": refusal,
                "citations": [],
                "trace_id": None,
                "created_at": msg["created_at"],
                "usage": None,
            }
            return

        active_subagent = (
            str(conv.get("active_subagent") or "") if conv is not None else ""
        )
        active_rounds = (
            int(conv.get("clarify_count") or 0) if conv is not None else 0
        )
        # 逃生舱：用户明确取消/切换话题，或已连续反问两轮仍未满足时释放锁定。
        if active_subagent and (
            _escape_requested(message) or active_rounds >= CLARIFY_MAX_ROUNDS
        ):
            await run_in_threadpool(
                self._store.set_active_subagent, conv["id"], "", 0
            )
            active_subagent = ""
            active_rounds = 0

        memories = await run_in_threadpool(
            self._memory.recall,
            tenant_id,
            user_id,
            message,
            self._settings.memory_top_k,
        )
        if conv is not None:
            await run_in_threadpool(
                self._store.append, conv["id"], "user", message, []
            )

        session = self._pii_session()
        masked_message = session.mask(message)
        masked_history = self._mask_history(session, history)
        masked_summary = session.mask(summary)
        masked_memories = [session.mask(item) for item in memories]

        top_k = req.top_k or self._settings.default_top_k
        top_k = max(1, min(top_k, self._settings.max_top_k))

        yield {"type": "stage", "stage": "intent", "status": "start"}
        skills = await run_in_threadpool(self._available_skills, tenant_id)
        intent = await run_in_threadpool(
            self._intent.classify,
            masked_message,
            masked_history,
            tenant_id=tenant_id,
            skills=skills,
        )
        # 上一轮子 Agent 正在反问时，本轮回答直接回到同一个 SubAgent。
        if (
            intent.get("intent") != "skill"
            and active_subagent in skills
            and active_rounds < CLARIFY_MAX_ROUNDS
        ):
            intent = {
                **intent,
                "intent": "skill",
                "skill": active_subagent,
                "need_retrieval": False,
                "source": "sticky",
            }
        yield {"type": "intent", **intent}
        yield {"type": "stage", "stage": "intent", "status": "done"}

        # A degraded skill keeps its lineage on the fallback answer, so the
        # record is written once the reply's message id is known.
        pending_subagent: dict[str, Any] | None = None

        if intent.get("intent") == "nl2sql":
            yield {"type": "stage", "stage": "nl2sql", "status": "start"}
            nl2sql_answer = None
            if self._nl2sql is not None:
                nl2sql_answer = await run_in_threadpool(
                    self._nl2sql.query,
                    masked_message,
                    tenant_id,
                    user_id,
                    "",
                )
            if nl2sql_answer:
                nl2sql_answer = session.output(nl2sql_answer)
                yield {"type": "token", "content": nl2sql_answer}
                msg = await self._persist_reply(
                    conv, nl2sql_answer, [], self._usage_payload()
                )
                self._remember(tenant_id, user_id, masked_message, nl2sql_answer)
                yield {"type": "stage", "stage": "nl2sql", "status": "done"}
                yield {
                    "type": "done",
                    "conversation_id": self._conversation_id(conv),
                    "message_id": msg["id"],
                    "answer": nl2sql_answer,
                    "citations": [],
                    "trace_id": None,
                    "created_at": msg["created_at"],
                    "usage": self._usage_payload(),
                }
                return
            # 引擎未配置或执行失败：降级为知识库问答，保证会话可用。
            intent = {
                **intent,
                "intent": "knowledge_qa",
                "need_retrieval": True,
                "reason": f"{intent.get('reason') or 'NL2SQL'}；已降级为知识库问答",
            }
            yield {"type": "stage", "stage": "nl2sql", "status": "degraded"}

        if intent.get("intent") == "skill":
            skill = str(intent.get("skill") or "")
            yield {"type": "stage", "stage": "skill", "status": "start", "skill": skill}
            started_at = datetime.now(UTC).isoformat()
            started = time.monotonic()
            skill_result = await run_in_threadpool(
                self._invoke_skill,
                skill,
                masked_message,
                masked_history,
                tenant_id,
                user_id,
                auth_header,
                req.kb_id or "",
            )
            duration_ms = int((time.monotonic() - started) * 1000)
            if skill_result is not None:
                clarify = bool(skill_result.get("need_clarification"))
                answer = str(skill_result["answer"])
                trace_id = skill_result.get("trace_id")
                answer = session.output(answer)
                self._audit_pii(session, tenant_id, user_id, trace_id)
                # 反问时保持粘性并累计轮次，下一轮追问继续交给该子 Agent。
                if conv is not None:
                    rounds = (
                        active_rounds + 1
                        if clarify and active_subagent == skill
                        else (1 if clarify else 0)
                    )
                    await run_in_threadpool(
                        self._store.set_active_subagent,
                        conv["id"],
                        skill if clarify else "",
                        rounds,
                    )
                yield {"type": "token", "content": answer}
                msg = await self._persist_reply(conv, answer, [], self._usage_payload())
                run = await run_in_threadpool(
                    self._record_subagent,
                    conv,
                    msg["id"],
                    skill,
                    "clarify" if clarify else "done",
                    started_at,
                    datetime.now(UTC).isoformat(),
                    duration_ms,
                    "",
                    tenant_id,
                    "",
                    skill_result.get("steps") or [],
                    "skill",
                    1,
                    "等待用户补充信息" if clarify else "",
                )
                if run is not None:
                    yield {"type": "subagent", "subagent": run}
                self._remember(tenant_id, user_id, masked_message, answer)
                yield {"type": "stage", "stage": "skill", "status": "done", "skill": skill}
                yield {
                    "type": "done",
                    "conversation_id": self._conversation_id(conv),
                    "message_id": msg["id"],
                    "answer": answer,
                    "citations": [],
                    "trace_id": trace_id,
                    "created_at": msg["created_at"],
                    "usage": self._usage_payload(),
                }
                return
            # Stale/unavailable skill: release the sticky lock and fall back.
            if conv is not None and active_subagent:
                await run_in_threadpool(
                    self._store.set_active_subagent, conv["id"], "", 0
                )
            pending_subagent = {
                "skill": skill,
                "status": "degraded",
                "started_at": started_at,
                "ended_at": datetime.now(UTC).isoformat(),
                "duration_ms": duration_ms,
                "error": "skill unavailable; fell back to retrieval",
            }
            yield {"type": "stage", "stage": "skill", "status": "degraded", "skill": skill}
            intent = {
                **intent,
                "intent": "knowledge_qa",
                "need_retrieval": True,
                "skill": None,
            }

        # chitchat/clarify turns answer directly; only knowledge QA retrieves.
        if not intent.get("need_retrieval", True):
            yield {"type": "stage", "stage": "generate", "status": "start"}
            intent_parts: list[str] = []
            try:
                async for piece in self._graph.stream_intent_answer(
                    str(intent.get("intent") or "clarify"),
                    masked_message,
                    masked_history,
                    summary=masked_summary,
                    memories=masked_memories,
                    tenant_id=tenant_id,
                ):
                    intent_parts.append(piece)
                    yield {"type": "token", "content": piece}
            except Exception as exc:  # noqa: BLE001 - surface upstream LLM failures
                yield {"type": "error", "error": f"generation failed: {exc}"}
                return

            answer = session.output("".join(intent_parts))
            self._audit_pii(session, tenant_id, user_id, None)
            msg = await self._persist_reply(conv, answer, [], self._usage_payload())
            if pending_subagent is not None:
                run = await run_in_threadpool(
                    self._record_subagent,
                    conv,
                    msg["id"],
                    tenant_id=tenant_id,
                    **pending_subagent,
                )
                if run is not None:
                    yield {"type": "subagent", "subagent": run}
                pending_subagent = None
            self._remember(tenant_id, user_id, masked_message, answer)
            yield {
                "type": "done",
                "conversation_id": self._conversation_id(conv),
                "message_id": msg["id"],
                "answer": answer,
                "citations": [],
                "trace_id": None,
                "created_at": msg["created_at"],
                "usage": self._usage_payload(),
            }
            return

        yield {"type": "stage", "stage": "retrieve", "status": "start"}
        corrected = await run_in_threadpool(
            self._corrected_answers, message, tenant_id, auth_header
        )
        try:
            retrieved = await run_in_threadpool(
                self._graph.retrieve,
                query=message,
                tenant_id=tenant_id,
                top_k=top_k,
                kb_id=req.kb_id,
                filters=req.filters,
                auth_header=auth_header,
            )
        except RetrievalUnavailable as exc:
            yield {"type": "error", "error": str(exc)}
            return

        chunks: list[dict[str, Any]] = retrieved.get("chunks") or []
        citations = self._graph.citations(chunks)
        masked_chunks = session.mask_chunks(chunks)
        masked_corrected = self._mask_corrected(session, corrected)
        yield {"type": "sources", "citations": citations}
        yield {
            "type": "stage",
            "stage": "retrieve",
            "status": "done",
            "count": len(citations),
        }
        yield {"type": "stage", "stage": "generate", "status": "start"}

        answer = ""
        streamed = False
        blocked = False
        reasoning_events: list[dict[str, Any]] = []
        if self._reasoning is not None and self._reasoning.enabled:
            try:
                async for event in self._reasoning.astream(
                    query=masked_message,
                    history=masked_history,
                    chunks=masked_chunks,
                    summary=masked_summary,
                    memories=masked_memories,
                    corrected=masked_corrected,
                    envelope={
                        "tenant_id": tenant_id,
                        "user_id": user_id,
                        "trace_id": retrieved.get("trace_id") or "",
                        "approval_id": req.approval_id or "",
                    },
                    auth_header=auth_header,
                    extra_ctx={
                        "kb_id": req.kb_id,
                        "filters": req.filters,
                        "top_k": top_k,
                        # 沙箱子 Agent 会收到滚动摘要与检索上下文。
                        "summary": masked_summary,
                        "chunks": masked_chunks,
                    },
                ):
                    reasoning_events.append(event)
                    if event["type"] == "final":
                        answer = str(event.get("answer") or "")
                        if event.get("stopped") == "approval_required" and not answer:
                            answer = APPROVAL_PENDING_ANSWER
                            if event.get("approval_id"):
                                answer += f"（approval_id={event['approval_id']}）"
                            yield {"type": "token", "content": answer}
                        continue
                    yield event
                streamed = True
            except ContentPolicyViolation:
                answer = DEFAULT_REFUSAL
                blocked = True
                self._audit_guardrail(
                    "output",
                    GuardrailVerdict(action="block"),
                    tenant_id,
                    user_id,
                    retrieved.get("trace_id"),
                )
                yield {
                    "type": "error",
                    "code": "content_policy_violation",
                    "error": answer,
                }
                streamed = True
            except Exception:  # noqa: BLE001 - tool loop falls back to generate
                answer = ""

        if not streamed or not answer:
            parts: list[str] = []
            try:
                async for piece in self._graph.stream_answer(
                    masked_message,
                    masked_history,
                    masked_chunks,
                    summary=masked_summary,
                    memories=masked_memories,
                    corrected=masked_corrected,
                    tenant_id=tenant_id,
                ):
                    parts.append(piece)
                    yield {"type": "token", "content": piece}
            except Exception as exc:  # noqa: BLE001 - surface upstream LLM failures
                if is_content_policy_error(exc):
                    answer = DEFAULT_REFUSAL
                    blocked = True
                    self._audit_guardrail(
                        "output",
                        GuardrailVerdict(action="block"),
                        tenant_id,
                        user_id,
                        retrieved.get("trace_id"),
                    )
                    yield {
                        "type": "error",
                        "code": "content_policy_violation",
                        "error": answer,
                    }
                else:
                    yield {"type": "error", "error": f"generation failed: {exc}"}
                    return
            answer = answer or "".join(parts)
        answer = session.output(answer)
        self._audit_pii(session, tenant_id, user_id, retrieved.get("trace_id"))
        msg = await self._persist_reply(
            conv, answer, citations, self._usage_payload()
        )
        if pending_subagent is not None:
            run = await run_in_threadpool(
                self._record_subagent,
                conv,
                msg["id"],
                tenant_id=tenant_id,
                **pending_subagent,
            )
            if run is not None:
                yield {"type": "subagent", "subagent": run}
            pending_subagent = None
        for item in _subagent_tool_runs(reasoning_events):
            run = await run_in_threadpool(
                self._record_subagent,
                conv,
                msg["id"],
                item["skill"],
                item["status"],
                item["started_at"],
                item["ended_at"],
                item["duration_ms"],
                item["error"],
                tenant_id,
                item["agent"],
                item["steps"],
                item["mode"],
                1,
                "",
            )
            if run is not None:
                yield {"type": "subagent", "subagent": run}
        self._remember(tenant_id, user_id, masked_message, answer)
        yield {
            "type": "done",
            "conversation_id": self._conversation_id(conv),
            "message_id": msg["id"],
            "answer": answer,
            "citations": citations,
            "trace_id": retrieved.get("trace_id"),
            "created_at": msg["created_at"],
            "usage": self._usage_payload(),
            "blocked": blocked or answer.strip() == DEFAULT_REFUSAL,
        }

    def list_conversations(
        self,
        tenant_id: str,
        user_id: str,
        limit: int,
        offset: int,
        kb_id: str | None = None,
    ) -> ConversationListResponse:
        items, total = self._store.list(tenant_id, user_id, limit, offset, kb_id)
        return ConversationListResponse(
            conversations=items, total=total, limit=limit, offset=offset
        )

    def get_conversation(
        self, tenant_id: str, user_id: str, conversation_id: str
    ) -> ConversationDetail:
        conv = self._store.get(tenant_id, user_id, conversation_id)
        if conv is None:
            raise ConversationNotFound("conversation not found")
        messages = [
            MessageOut(
                id=m["id"],
                role=m["role"],
                content=m["content"],
                citations=m.get("citations") or [],
                usage=m.get("usage") or None,
                created_at=m["created_at"],
            )
            for m in conv.get("messages", [])
        ]
        summary = {
            "id": conv["id"],
            "kb_id": conv.get("kb_id") or "default",
            "workflow_id": conv.get("workflow_id") or "",
            "title": conv["title"],
            "message_count": conv.get("message_count") or len(messages),
            "created_at": conv["created_at"],
            "updated_at": conv["updated_at"],
        }
        subagents = [
            SubAgentRun(**row) for row in self._store.list_subagents(conversation_id)
        ]
        return ConversationDetail(
            conversation=summary, messages=messages, subagents=subagents
        )

    def truncate_conversation(
        self,
        tenant_id: str,
        user_id: str,
        conversation_id: str,
        message_id: str,
    ) -> ConversationDetail:
        """回退到某条消息之前：删除该消息及其后的对话、子 Agent 产物。"""
        conv = self._store.get(tenant_id, user_id, conversation_id)
        if conv is None:
            raise ConversationNotFound("conversation not found")
        if not any(item.get("id") == message_id for item in conv.get("messages", [])):
            raise ConversationNotFound("message not found")
        try:
            self._store.truncate(conversation_id, message_id)
        except KeyError as exc:
            raise ConversationNotFound("message not found") from exc
        return self.get_conversation(tenant_id, user_id, conversation_id)

    def fork_conversation(
        self,
        tenant_id: str,
        user_id: str,
        conversation_id: str,
        message_id: str,
    ) -> ConversationDetail:
        """新建对话重问：复制该消息之前的对话到新会话，原会话保持不变。"""
        try:
            forked_id = self._store.fork(tenant_id, user_id, conversation_id, message_id)
        except KeyError as exc:
            raise ConversationNotFound("conversation or message not found") from exc
        return self.get_conversation(tenant_id, user_id, forked_id)
