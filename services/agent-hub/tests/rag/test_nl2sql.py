from __future__ import annotations

from nexusflow_agents.agents.rag.services.nl2sql import NL2SQLService, format_answer


def test_format_answer_renders_markdown_table() -> None:
    text = format_answer(
        {
            "sql": "SELECT 1",
            "columns": ["id", "name"],
            "rows": [[1, "x|y"], [2, None]],
            "row_count": 2,
        },
        max_rows=1,
    )

    assert "SELECT 1" in text
    assert "| id | name |" in text
    assert "| 1 | x\\|y |" in text
    assert "返回 2 行（展示前 1 行）" in text
    # Rows beyond the display cap are omitted.
    assert "| 2 |" not in text


def test_format_answer_handles_empty_columns() -> None:
    assert "未返回任何列" in format_answer({"columns": [], "rows": []})


def test_service_is_unavailable_without_base_url() -> None:
    service = NL2SQLService("", enabled=True)
    assert service.available is False
    assert service.query("有多少订单") is None


def test_service_is_unavailable_when_disabled() -> None:
    service = NL2SQLService("http://workflow:8081", enabled=False)
    assert service.available is False
    assert service.query("有多少订单") is None
