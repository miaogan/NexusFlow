"""Guardrail client for the LLM boundary.

The RAG service owns the semantic input check because its prompt embeds
retrieved context that the gateway cannot distinguish from user text. The
`llm-gateway` exposes `/internal/guardrail/check`, so both layers share one
policy engine instead of duplicating lexicons.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field

import httpx

logger = logging.getLogger(__name__)

DEFAULT_REFUSAL = "抱歉，该内容不符合平台内容规范，无法提供回答。"


class ContentPolicyViolation(RuntimeError):
    """Raised when the upstream model or gateway filters the output."""


@dataclass
class GuardrailVerdict:
    action: str = "allow"
    categories: list[str] = field(default_factory=list)
    policy_version: str = ""
    refusal: str = ""

    @property
    def blocked(self) -> bool:
        return self.action in {"block", "review"}


class GuardrailClient:
    def __init__(
        self,
        base_url: str = "",
        token: str = "",
        timeout_seconds: float = 1.2,
        fail_mode: str = "open",
    ) -> None:
        self._base = (base_url or "").rstrip("/")
        self._token = (token or "").strip()
        self._timeout = timeout_seconds if timeout_seconds > 0 else 1.2
        self._fail_mode = (fail_mode or "open").lower()

    @property
    def enabled(self) -> bool:
        return bool(self._base)

    def check(
        self,
        text: str,
        direction: str = "input",
        tenant_id: str = "",
        trace_id: str = "",
    ) -> GuardrailVerdict:
        if not self.enabled or not (text or "").strip():
            return GuardrailVerdict()
        headers = {"Content-Type": "application/json"}
        if self._token:
            headers["x-service-token"] = self._token
        if tenant_id:
            headers["x-tenant-id"] = tenant_id
        if trace_id:
            headers["x-trace-id"] = trace_id
        try:
            response = httpx.post(
                self._base + "/internal/guardrail/check",
                json={"text": text, "direction": direction},
                headers=headers,
                timeout=self._timeout,
            )
            response.raise_for_status()
            payload = response.json()
        except Exception as exc:  # noqa: BLE001 - guardrail must not break chat
            logger.warning("guardrail check failed: %s", exc)
            if self._fail_mode == "closed":
                return GuardrailVerdict(action="block", refusal=DEFAULT_REFUSAL)
            return GuardrailVerdict()

        categories = [
            str(item.get("category") or "")
            for item in payload.get("categories") or []
            if isinstance(item, dict)
        ]
        return GuardrailVerdict(
            action=str(payload.get("action") or "allow"),
            categories=[item for item in categories if item],
            policy_version=str(payload.get("policy_version") or ""),
            refusal=str(payload.get("refusal") or ""),
        )


def is_content_policy_error(exc: Exception) -> bool:
    """Detects provider-side moderation errors across OpenAI-compatible APIs."""
    text = str(exc).lower()
    if "content_policy_violation" in text or "content_filter" in text:
        return True
    if "data_inspection_failed" in text or "sensitivecontent" in text:
        return True
    code = getattr(exc, "code", None)
    return isinstance(code, str) and "content" in code.lower()
