from __future__ import annotations

import json
import logging
from typing import Any

import httpx

from nexusflow_agents.core.audit import get_audit

logger = logging.getLogger(__name__)

# 单节点 DAG：把用户问题交给工作流引擎的 nl2sql 节点，由其生成 SQL、
# 做只读校验并执行（行数上限与超时由工作流引擎配置）。
NL2SQL_DAG: dict[str, Any] = {
    "name": "chat-nl2sql",
    "nodes": [
        {
            "id": "nl2sql",
            "type": "nl2sql",
            "config": {"question_from": "question"},
        }
    ],
    "edges": [],
}


def _cell(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, (dict, list)):
        value = json.dumps(value, ensure_ascii=False, default=str)
    return " ".join(str(value).split()).replace("|", "\\|")


def format_answer(result: dict[str, Any], max_rows: int = 20) -> str:
    """Renders an nl2sql node output as a Markdown answer with a table."""
    columns = [str(item) for item in result.get("columns") or []]
    rows = [row for row in result.get("rows") or [] if isinstance(row, list)]
    lines: list[str] = []
    sql = str(result.get("sql") or "").strip()
    if sql:
        lines += ["已生成并执行只读查询：", "", "```sql", sql, "```", ""]
    if not columns:
        lines.append("查询未返回任何列。")
        return "\n".join(lines).strip()
    shown = rows[: max(1, max_rows)]
    lines.append(f"返回 {len(rows)} 行（展示前 {len(shown)} 行）：")
    lines.append("")
    lines.append("| " + " | ".join(_cell(column) for column in columns) + " |")
    lines.append("| " + " | ".join("---" for _ in columns) + " |")
    for row in shown:
        cells = [
            _cell(row[index]) if index < len(row) else ""
            for index in range(len(columns))
        ]
        lines.append("| " + " | ".join(cells) + " |")
    return "\n".join(lines).strip()


class NL2SQLService:
    """Routes nl2sql intents to the workflow engine's guarded read-only node."""

    def __init__(
        self,
        base_url: str,
        service_token: str = "",
        timeout_seconds: float = 15.0,
        max_display_rows: int = 20,
        enabled: bool = True,
    ) -> None:
        self._base_url = base_url.rstrip("/")
        self._service_token = service_token
        self._timeout = timeout_seconds
        self._max_rows = max_display_rows
        self._enabled = enabled

    @property
    def available(self) -> bool:
        return bool(self._enabled and self._base_url)

    def _headers(
        self, tenant_id: str, user_id: str, trace_id: str
    ) -> dict[str, str]:
        headers: dict[str, str] = {}
        if self._service_token:
            headers["x-service-token"] = self._service_token
        for key, value in (
            ("x-tenant-id", tenant_id),
            ("x-user-id", user_id),
            ("x-trace-id", trace_id),
        ):
            if value:
                headers[key] = value
        return headers

    def _audit(
        self,
        *,
        decision: str,
        status: str,
        tenant_id: str,
        user_id: str,
        trace_id: str,
        detail: dict[str, Any],
    ) -> None:
        try:
            get_audit().record(
                "nl2sql.query",
                tenant_id=tenant_id,
                user_id=user_id,
                trace_id=trace_id,
                resource="nl2sql",
                risk="read",
                decision=decision,
                status=status,
                detail=detail,
            )
        except Exception as exc:  # noqa: BLE001 - auditing must never fail a turn
            logger.warning("nl2sql audit failed: %s", exc)

    def query(
        self,
        question: str,
        tenant_id: str = "",
        user_id: str = "",
        trace_id: str = "",
    ) -> str | None:
        """Returns a Markdown answer, or None when NL2SQL is unavailable."""
        if not self.available or not question.strip():
            return None
        try:
            resp = httpx.post(
                f"{self._base_url}/v1/workflows/run",
                json={"dag": NL2SQL_DAG, "input": {"question": question}},
                headers=self._headers(tenant_id, user_id, trace_id),
                timeout=self._timeout,
            )
            resp.raise_for_status()
            data = resp.json()
        except httpx.HTTPError as exc:
            logger.warning("nl2sql query failed: %s", exc)
            self._audit(
                decision="denied",
                status="error",
                tenant_id=tenant_id,
                user_id=user_id,
                trace_id=trace_id,
                detail={"error": str(exc)[:200]},
            )
            return None

        output = data.get("output") if isinstance(data, dict) else None
        node = output.get("nodes.nl2sql") if isinstance(output, dict) else None
        if not isinstance(node, dict) or not node.get("columns"):
            logger.warning("nl2sql returned no tabular output")
            return None
        self._audit(
            decision="allowed",
            status="ok",
            tenant_id=tenant_id,
            user_id=user_id,
            trace_id=trace_id,
            detail={
                "sql": str(node.get("sql") or "")[:500],
                "row_count": int(node.get("row_count") or 0),
            },
        )
        return format_answer(node, self._max_rows)
