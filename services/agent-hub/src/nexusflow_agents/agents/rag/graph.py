from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from typing import Any, Protocol, TypedDict

from langgraph.graph import END, START, StateGraph

from nexusflow_agents.agents.rag.services.query_plan import QueryPlanner
from nexusflow_agents.agents.rag.services.retrieval import RetrievalUnavailable
from nexusflow_agents.agents.rag.services.retrieval_fusion import rrf_fuse

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class RetrievalOptions:
    """Chat-side retrieval tuning knobs (all safe to disable)."""

    multi_query_enabled: bool = False
    max_queries: int = 3
    # Expansion is on demand: only when the first pass returns fewer results.
    multi_query_min_results: int = 3
    hyde_enabled: bool = False
    hyde_min_results: int = 1
    score_threshold: float = 0.0
    adaptive_top_k: bool = True


class RetrieverLike(Protocol):
    def search(
        self,
        *,
        query: str,
        tenant_id: str,
        top_k: int,
        kb_id: str | None = None,
        filters: dict[str, str] | None = None,
        auth_header: str | None = None,
        recall_multiplier: float = 1.0,
    ) -> tuple[list[dict[str, Any]], str | None]: ...


class GeneratorLike(Protocol):
    def generate(
        self,
        query: str,
        history: list[dict[str, str]],
        chunks: list[dict[str, Any]],
        summary: str = "",
        memories: list[str] | None = None,
        corrected: list[dict[str, Any]] | None = None,
        tenant_id: str = "",
    ) -> str: ...

    def astream(
        self,
        query: str,
        history: list[dict[str, str]],
        chunks: list[dict[str, Any]],
        summary: str = "",
        memories: list[str] | None = None,
        corrected: list[dict[str, Any]] | None = None,
        tenant_id: str = "",
    ) -> AsyncIterator[str]: ...

    def generate_intent(
        self,
        intent: str,
        message: str,
        history: list[dict[str, str]],
        summary: str = "",
        memories: list[str] | None = None,
        tenant_id: str = "",
    ) -> str: ...

    def astream_intent(
        self,
        intent: str,
        message: str,
        history: list[dict[str, str]],
        summary: str = "",
        memories: list[str] | None = None,
        tenant_id: str = "",
    ) -> AsyncIterator[str]: ...


class ChatState(TypedDict, total=False):
    tenant_id: str
    user_id: str
    query: str
    history: list[dict[str, str]]
    summary: str
    memories: list[str]
    top_k: int
    kb_id: str | None
    filters: dict[str, str] | None
    auth_header: str | None
    # corrections matched before retrieval (high-priority historical answers)
    corrected: list[dict[str, Any]]
    # outputs
    chunks: list[dict[str, Any]]
    answer: str
    citations: list[dict[str, Any]]
    trace_id: str | None


class ChatGraph:
    """LangGraph pipeline: retrieve relevant chunks, then generate an answer."""

    def __init__(
        self,
        retriever: RetrieverLike,
        generator: GeneratorLike,
        planner: QueryPlanner | None = None,
        options: RetrievalOptions | None = None,
    ) -> None:
        self._retriever = retriever
        self._generator = generator
        self._planner = planner
        self._options = options or RetrievalOptions()

        builder = StateGraph(ChatState)
        builder.add_node("retrieve", self._retrieve)
        builder.add_node("generate", self._generate)
        builder.add_edge(START, "retrieve")
        builder.add_edge("retrieve", "generate")
        builder.add_edge("generate", END)
        self._compiled = builder.compile()

    def _retrieve(self, state: ChatState) -> dict[str, Any]:
        return self.retrieve(
            query=state["query"],
            tenant_id=state.get("tenant_id") or "default",
            top_k=state.get("top_k") or 5,
            kb_id=state.get("kb_id"),
            filters=state.get("filters"),
            auth_header=state.get("auth_header"),
        )

    def retrieve(
        self,
        *,
        query: str,
        tenant_id: str,
        top_k: int,
        kb_id: str | None = None,
        filters: dict[str, str] | None = None,
        auth_header: str | None = None,
    ) -> dict[str, Any]:
        """Retrieval step, exposed so the streaming path can reuse it.

        Multi-query expansion, HyDE and the widening retry all live here so the
        synchronous and streaming paths share identical behaviour.
        """
        effective_top_k = self._adaptive_top_k(query, top_k)
        lists, trace_id = self._search_many(
            [query],
            tenant_id=tenant_id,
            top_k=effective_top_k,
            kb_id=kb_id,
            filters=filters,
            auth_header=auth_header,
        )
        fused = rrf_fuse(lists, limit=effective_top_k)

        # Multi-query is opt-in and on demand: a healthy first pass avoids the
        # extra LLM + recall fan-out entirely.
        if (
            len(fused) < max(1, self._options.multi_query_min_results)
            and self._options.multi_query_enabled
            and self._options.max_queries > 1
            and self._planner is not None
        ):
            rewritten = [
                item
                for item in self._planner.expand(query)
                if item.strip() and item.strip() != query.strip()
            ][: self._options.max_queries - 1]
            if rewritten:
                extra_lists, extra_trace = self._search_many(
                    rewritten,
                    tenant_id=tenant_id,
                    top_k=effective_top_k,
                    kb_id=kb_id,
                    filters=filters,
                    auth_header=auth_header,
                )
                lists = [*lists, *extra_lists]
                fused = rrf_fuse(lists, limit=effective_top_k)
                trace_id = trace_id or extra_trace

        if (
            len(fused) < max(1, self._options.hyde_min_results)
            and self._options.hyde_enabled
            and self._planner is not None
        ):
            hypothetical = self._planner.hypothetical(query)
            if hypothetical:
                extra, hyde_trace = self._search(
                    hypothetical,
                    tenant_id=tenant_id,
                    top_k=effective_top_k,
                    kb_id=kb_id,
                    filters=filters,
                    auth_header=auth_header,
                    recall_multiplier=1.5,
                )
                if extra:
                    fused = rrf_fuse([*lists, extra], limit=effective_top_k)
                    trace_id = trace_id or hyde_trace

        if not fused:
            # Widen once: larger candidate pool and no threshold. This covers
            # short or ambiguous queries where the first pass is too strict.
            widened, retry_trace = self._search(
                query,
                tenant_id=tenant_id,
                top_k=effective_top_k,
                kb_id=kb_id,
                filters=filters,
                auth_header=auth_header,
                recall_multiplier=2.0,
                apply_threshold=False,
            )
            fused = widened[:effective_top_k]
            trace_id = trace_id or retry_trace

        return {"chunks": fused, "trace_id": trace_id}

    def _adaptive_top_k(self, query: str, top_k: int) -> int:
        if not self._options.adaptive_top_k:
            return top_k
        length = len(query.strip())
        if length <= 10:
            return min(top_k + 2, 20)
        if length >= 120:
            return max(3, top_k - 1)
        return top_k

    def _search_many(
        self,
        queries: list[str],
        *,
        tenant_id: str,
        top_k: int,
        kb_id: str | None,
        filters: dict[str, str] | None,
        auth_header: str | None,
    ) -> tuple[list[list[dict[str, Any]]], str | None]:
        if len(queries) == 1:
            chunks, trace_id = self._search(
                queries[0],
                tenant_id=tenant_id,
                top_k=top_k,
                kb_id=kb_id,
                filters=filters,
                auth_header=auth_header,
            )
            return [chunks], trace_id

        def run(one: str) -> tuple[list[dict[str, Any]], str | None] | None:
            try:
                return self._search(
                    one,
                    tenant_id=tenant_id,
                    top_k=top_k,
                    kb_id=kb_id,
                    filters=filters,
                    auth_header=auth_header,
                )
            except RetrievalUnavailable as exc:
                logger.warning("sub-query retrieval failed: %s", exc)
                return None

        with ThreadPoolExecutor(max_workers=min(4, len(queries))) as pool:
            results = list(pool.map(run, queries))
        lists = [result[0] for result in results if result]
        if not lists:
            raise RetrievalUnavailable("retrieval failed for all sub-queries")
        trace_id = next(
            (result[1] for result in results if result and result[1]), None
        )
        return lists, trace_id

    def _search(
        self,
        query: str,
        *,
        tenant_id: str,
        top_k: int,
        kb_id: str | None,
        filters: dict[str, str] | None,
        auth_header: str | None,
        recall_multiplier: float = 1.0,
        apply_threshold: bool = True,
    ) -> tuple[list[dict[str, Any]], str | None]:
        chunks, trace_id = self._retriever.search(
            query=query,
            tenant_id=tenant_id,
            top_k=top_k,
            kb_id=kb_id,
            filters=filters,
            auth_header=auth_header,
            recall_multiplier=recall_multiplier,
        )
        threshold = self._options.score_threshold
        if apply_threshold and threshold > 0:
            chunks = [
                chunk
                for chunk in chunks
                if float(chunk.get("score") or 0.0) >= threshold
            ]
        return chunks, trace_id

    def citations(self, chunks: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Structural citations derived from retrieved chunks (not parsed from
        the model's text), so the UI can link [n] markers to real sources."""
        return [
            {
                "chunk_id": c.get("chunk_id", ""),
                "content": c.get("content", ""),
                "score": float(c.get("score") or 0.0),
                "meta": c.get("meta") or {},
            }
            for c in chunks
        ]

    def _generate(self, state: ChatState) -> dict[str, Any]:
        chunks = state.get("chunks") or []
        answer = self._generator.generate(
            state["query"],
            state.get("history") or [],
            chunks,
            summary=state.get("summary") or "",
            memories=state.get("memories") or [],
            corrected=state.get("corrected") or [],
            tenant_id=state.get("tenant_id") or "",
        )
        return {"answer": answer, "citations": self.citations(chunks)}

    def generate(
        self,
        query: str,
        history: list[dict[str, str]],
        chunks: list[dict[str, Any]],
        summary: str = "",
        memories: list[str] | None = None,
        corrected: list[dict[str, Any]] | None = None,
        tenant_id: str = "",
    ) -> str:
        """Generation step exposed for callers that retrieve separately (PII
        shielding needs the original query for retrieval and a masked prompt)."""
        return self._generator.generate(
            query,
            history,
            chunks,
            summary=summary,
            memories=memories,
            corrected=corrected,
            tenant_id=tenant_id,
        )

    async def stream_answer(
        self,
        query: str,
        history: list[dict[str, str]],
        chunks: list[dict[str, Any]],
        summary: str = "",
        memories: list[str] | None = None,
        corrected: list[dict[str, Any]] | None = None,
        tenant_id: str = "",
    ) -> AsyncIterator[str]:
        async for piece in self._generator.astream(
            query,
            history,
            chunks,
            summary=summary,
            memories=memories,
            corrected=corrected,
            tenant_id=tenant_id,
        ):
            yield piece

    def generate_intent_answer(
        self,
        intent: str,
        message: str,
        history: list[dict[str, str]],
        summary: str = "",
        memories: list[str] | None = None,
        tenant_id: str = "",
    ) -> str:
        return self._generator.generate_intent(
            intent, message, history, summary=summary, memories=memories, tenant_id=tenant_id
        )

    async def stream_intent_answer(
        self,
        intent: str,
        message: str,
        history: list[dict[str, str]],
        summary: str = "",
        memories: list[str] | None = None,
        tenant_id: str = "",
    ) -> AsyncIterator[str]:
        async for piece in self._generator.astream_intent(
            intent, message, history, summary=summary, memories=memories, tenant_id=tenant_id
        ):
            yield piece

    def invoke(self, **state: Any) -> ChatState:
        return self._compiled.invoke(state)  # type: ignore[return-value]
