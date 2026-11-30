from __future__ import annotations

import json
import logging
import re
from collections.abc import Callable

import httpx

logger = logging.getLogger(__name__)

_EXPAND_PROMPT = (
    "你是检索查询规划器。请把用户问题拆成 2-4 个互补的检索子查询："
    "分别覆盖同义改写、关键实体/术语、以及可能的隐含约束。"
    "子查询要简短、可独立检索，不要解释。"
    "只输出一个 JSON 字符串数组，例如 [\"子查询1\", \"子查询2\"]。"
)

_HYDE_PROMPT = (
    "请针对下面的问题，写一段 120-180 字的假设性资料段落。"
    "要求使用可能出现在专业文档中的陈述性语言，包含关键术语与数字/结论；"
    "不确定的信息可以合理假设，但不要提及你在猜测。"
    "只输出段落正文，不要标题或解释。"
)


class QueryPlanner:
    """LLM-backed query understanding: sub-query expansion and HyDE.

    Both capabilities are best-effort: any transport or parsing failure falls
    back to the original query so chat keeps working.
    """

    def __init__(
        self,
        base_url: str,
        api_key: str,
        model: str,
        *,
        timeout_seconds: float = 8.0,
        max_queries: int = 3,
        complete: Callable[[list[dict[str, str]], int], str] | None = None,
    ) -> None:
        self._base_url = base_url.rstrip("/")
        self._api_key = api_key
        self._model = model
        self._timeout = timeout_seconds
        self._max_queries = max(1, max_queries)
        self._complete = complete

    @property
    def enabled(self) -> bool:
        return bool(self._complete or (self._base_url and self._api_key))

    def expand(self, query: str, history: list[dict[str, str]] | None = None) -> list[str]:
        """Return the original query plus up to ``max_queries - 1`` rewrites."""
        if not self.enabled or not query.strip():
            return [query]
        messages = [{"role": "system", "content": _EXPAND_PROMPT}]
        if history:
            recent = "\n".join(
                f"{item.get('role', 'user')}: {item.get('content', '')}"
                for item in history[-4:]
                if item.get("content")
            )
            if recent:
                messages.append({"role": "user", "content": f"最近对话：\n{recent}"})
        messages.append({"role": "user", "content": query})

        try:
            raw = self._call(messages, 200)
        except Exception as exc:  # noqa: BLE001 - expansion is best-effort
            logger.warning("query expansion failed: %s", exc)
            return [query]
        return self._parse_queries(raw, query)

    def hypothetical(self, query: str) -> str:
        """Generate a hypothetical passage for HyDE; empty string on failure."""
        if not self.enabled or not query.strip():
            return ""
        messages = [
            {"role": "system", "content": _HYDE_PROMPT},
            {"role": "user", "content": query},
        ]
        try:
            return self._call(messages, 300).strip()
        except Exception as exc:  # noqa: BLE001 - HyDE is best-effort
            logger.warning("hyde generation failed: %s", exc)
            return ""

    def _parse_queries(self, raw: str, original: str) -> list[str]:
        candidates: list[str] = []
        match = re.search(r"\[.*\]", raw, re.DOTALL)
        if match:
            try:
                parsed = json.loads(match.group(0))
                if isinstance(parsed, list):
                    candidates = [str(item).strip() for item in parsed]
            except json.JSONDecodeError:
                candidates = []
        # No parsable array means the model answered in prose; keep only the
        # original query rather than indexing arbitrary lines.


        queries: list[str] = [original]
        seen = {original.strip().lower()}
        for candidate in candidates:
            cleaned = candidate.strip().strip('"').strip("'")
            if not cleaned or len(cleaned) > 200:
                continue
            key = cleaned.lower()
            if key in seen:
                continue
            seen.add(key)
            queries.append(cleaned)
            if len(queries) >= self._max_queries:
                break
        return queries

    def _call(self, messages: list[dict[str, str]], max_tokens: int) -> str:
        if self._complete is not None:
            return self._complete(messages, max_tokens)
        resp = httpx.post(
            f"{self._base_url}/chat/completions",
            headers={"Authorization": f"Bearer {self._api_key}"},
            json={
                "model": self._model,
                "messages": messages,
                "temperature": 0.2,
                "max_tokens": max_tokens,
            },
            timeout=self._timeout,
        )
        resp.raise_for_status()
        data = resp.json()
        choices = data.get("choices") or []
        if not choices:
            return ""
        return (choices[0].get("message") or {}).get("content") or ""
