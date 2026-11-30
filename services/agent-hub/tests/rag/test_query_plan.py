from __future__ import annotations

from nexusflow_agents.agents.rag.services.query_plan import QueryPlanner


def _planner(reply: str, *, max_queries: int = 3) -> QueryPlanner:
    return QueryPlanner(
        "http://llm.local/v1",
        "sk-test",
        "test",
        max_queries=max_queries,
        complete=lambda _messages, _tokens: reply,
    )


def test_expand_keeps_original_first_and_dedupes() -> None:
    planner = _planner('["NexusFlow 召回方式", "混合检索 流程", "NexusFlow 召回方式", "RRF 融合"]')

    queries = planner.expand("NexusFlow 有哪些召回方式？")

    assert queries[0] == "NexusFlow 有哪些召回方式？"
    assert queries[1:] == ["NexusFlow 召回方式", "混合检索 流程"]
    assert len(queries) <= 3


def test_expand_falls_back_to_original_on_invalid_json() -> None:
    planner = _planner("不是 JSON")
    assert planner.expand("原始问题") == ["原始问题"]


def test_expand_is_disabled_without_credentials() -> None:
    planner = QueryPlanner("", "", "test")
    assert planner.enabled is False
    assert planner.expand("问题") == ["问题"]


def test_hypothetical_returns_paragraph() -> None:
    planner = _planner("NexusFlow 通过向量、BM25 与图谱三路召回，并使用 RRF 融合。")
    assert planner.hypothetical("如何融合？").startswith("NexusFlow")
