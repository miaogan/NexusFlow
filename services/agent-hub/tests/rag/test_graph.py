from __future__ import annotations

from typing import Any

from nexusflow_agents.agents.rag.graph import ChatGraph, RetrievalOptions
from nexusflow_agents.agents.rag.services.query_plan import QueryPlanner


class ScriptedRetriever:
    def __init__(self, script) -> None:
        self.calls: list[dict[str, Any]] = []
        self._script = script

    def search(self, **kwargs: Any):
        self.calls.append(kwargs)
        return self._script(kwargs)


def _planner(reply: str) -> QueryPlanner:
    return QueryPlanner(
        "http://llm.local/v1",
        "sk-test",
        "test",
        complete=lambda _messages, _tokens: reply,
    )


class FakeRetriever:
    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []

    def search(self, **kwargs: Any):
        self.calls.append(kwargs)
        return (
            [
                {
                    "chunk_id": "c1",
                    "content": "NexusFlow uses Go for orchestration.",
                    "score": 0.9,
                    "meta": {"file_name": "arch.md"},
                },
                {
                    "chunk_id": "c2",
                    "content": "RAG answers are generated with LangGraph.",
                    "score": 0.8,
                    "meta": {},
                },
            ],
            "trace-123",
        )


class FakeGenerator:
    def __init__(self) -> None:
        self.seen: tuple[str, list[dict[str, str]], list[dict[str, Any]]] | None = None
        self.summary = ""
        self.memories: list[str] | None = None
        self.corrected: list[dict[str, Any]] | None = None

    def generate(
        self, query, history, chunks, summary="", memories=None, corrected=None, tenant_id=""
    ):
        self.seen = (query, history, chunks)
        self.summary = summary
        self.memories = memories
        self.corrected = corrected
        return "Answer citing [1] and [2]."


def test_graph_retrieves_then_generates() -> None:
    retriever = FakeRetriever()
    generator = FakeGenerator()
    graph = ChatGraph(retriever, generator)

    out = graph.invoke(
        tenant_id="t1",
        user_id="u1",
        query="how does it work?",
        history=[{"role": "user", "content": "hi"}],
        top_k=5,
        kb_id=None,
        filters=None,
        auth_header="Bearer token",
    )

    assert out["answer"] == "Answer citing [1] and [2]."
    assert out["trace_id"] == "trace-123"
    assert len(out["citations"]) == 2
    assert out["citations"][0]["chunk_id"] == "c1"
    assert out["citations"][0]["meta"] == {"file_name": "arch.md"}

    # Identity and auth are forwarded to the retriever.
    call = retriever.calls[0]
    assert call["tenant_id"] == "t1"
    assert call["top_k"] == 5
    assert call["auth_header"] == "Bearer token"

    # History is passed through to the generator.
    assert generator.seen is not None
    _query, history, chunks = generator.seen
    assert history == [{"role": "user", "content": "hi"}]
    assert len(chunks) == 2


def test_retrieve_merges_sub_queries() -> None:
    retriever = ScriptedRetriever(
        lambda call: (
            [
                {
                    "chunk_id": f"c-{call['query']}",
                    "content": call["query"],
                    "score": 0.9,
                }
            ],
            f"trace-{call['query']}",
        )
    )
    graph = ChatGraph(
        retriever,
        FakeGenerator(),
        planner=_planner('["改写一", "改写二"]'),
        options=RetrievalOptions(multi_query_enabled=True, max_queries=3, adaptive_top_k=False),
    )

    out = graph.retrieve(query="原始问题", tenant_id="t1", top_k=3)

    assert [call["query"] for call in retriever.calls] == ["原始问题", "改写一", "改写二"]
    assert len(out["chunks"]) == 3
    assert out["trace_id"] == "trace-原始问题"


def test_retrieve_skips_multi_query_when_first_pass_is_enough() -> None:
    retriever = ScriptedRetriever(
        lambda call: (
            [
                {"chunk_id": f"c{index}", "content": "hit", "score": 0.9}
                for index in range(4)
            ],
            "trace-first",
        )
    )
    graph = ChatGraph(
        retriever,
        FakeGenerator(),
        planner=_planner('["改写一", "改写二"]'),
        options=RetrievalOptions(
            multi_query_enabled=True,
            max_queries=3,
            multi_query_min_results=3,
            adaptive_top_k=False,
        ),
    )

    out = graph.retrieve(query="原始问题", tenant_id="t1", top_k=4)

    assert [call["query"] for call in retriever.calls] == ["原始问题"]
    assert len(out["chunks"]) == 4
    assert out["trace_id"] == "trace-first"


def test_retrieve_uses_hyde_when_first_pass_is_empty() -> None:
    retriever = ScriptedRetriever(
        lambda call: (
            (
                [{"chunk_id": "hyde", "content": "假设段落", "score": 0.8}],
                "trace-hyde",
            )
            if call["query"] == "假设段落"
            else ([], None)
        )
    )
    graph = ChatGraph(
        retriever,
        FakeGenerator(),
        planner=_planner("假设段落"),
        options=RetrievalOptions(multi_query_enabled=False, hyde_enabled=True, adaptive_top_k=False),
    )

    out = graph.retrieve(query="冷门问题", tenant_id="t1", top_k=3)

    assert [call["query"] for call in retriever.calls] == ["冷门问题", "假设段落"]
    assert out["chunks"][0]["chunk_id"] == "hyde"


def test_retrieve_filters_by_score_threshold() -> None:
    retriever = ScriptedRetriever(
        lambda _call: (
            [
                {"chunk_id": "high", "content": "high", "score": 0.9},
                {"chunk_id": "low", "content": "low", "score": 0.1},
            ],
            "trace",
        )
    )
    graph = ChatGraph(
        retriever,
        FakeGenerator(),
        options=RetrievalOptions(score_threshold=0.5, adaptive_top_k=False),
    )

    out = graph.retrieve(query="问题", tenant_id="t1", top_k=2)

    assert [chunk["chunk_id"] for chunk in out["chunks"]] == ["high"]


def test_retrieve_widens_once_when_everything_is_empty() -> None:
    def script(call):
        if call["recall_multiplier"] > 1:
            return [{"chunk_id": "wide", "content": "wide", "score": 0.4}], "trace-wide"
        return [], None

    retriever = ScriptedRetriever(script)
    graph = ChatGraph(
        retriever,
        FakeGenerator(),
        options=RetrievalOptions(adaptive_top_k=False),
    )

    out = graph.retrieve(query="没有结果的问题", tenant_id="t1", top_k=2)

    assert out["chunks"][0]["chunk_id"] == "wide"
    assert len(retriever.calls) == 2
    assert retriever.calls[1]["recall_multiplier"] == 2.0


def test_graph_injects_corrected_answers_into_generation() -> None:
    generator = FakeGenerator()
    graph = ChatGraph(FakeRetriever(), generator)
    corrected = [{"query": "how does it work?", "answer": "Use docker compose.", "score": 1.0}]

    out = graph.invoke(
        tenant_id="t1",
        user_id="u1",
        query="how does it work?",
        history=[],
        top_k=3,
        corrected=corrected,
    )

    assert out["answer"].startswith("Answer citing")
    assert generator.corrected == corrected
