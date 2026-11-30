from __future__ import annotations

from nexusflow_agents.agents.rag.services.retrieval_fusion import rrf_fuse


def test_rrf_fuses_and_dedupes() -> None:
    lists = [
        [{"chunk_id": "a", "content": "A", "score": 0.2}, {"chunk_id": "b", "content": "B", "score": 0.1}],
        [{"chunk_id": "b", "content": "B", "score": 0.9}, {"chunk_id": "c", "content": "C", "score": 0.3}],
    ]

    fused = rrf_fuse(lists)

    assert [chunk["chunk_id"] for chunk in fused] == ["b", "a", "c"]
    assert len(fused) == 3


def test_rrf_keeps_highest_scoring_provenance() -> None:
    lists = [
        [{"chunk_id": "a", "content": "low", "score": 0.2, "meta": {"route": "bm25"}}],
        [{"chunk_id": "a", "content": "high", "score": 0.9, "meta": {"route": "vector"}}],
    ]

    fused = rrf_fuse(lists)

    assert len(fused) == 1
    assert fused[0]["content"] == "high"
    assert fused[0]["meta"] == {"route": "vector"}


def test_rrf_limit() -> None:
    lists = [[{"chunk_id": str(i), "content": str(i), "score": 1.0} for i in range(5)]]
    assert len(rrf_fuse(lists, limit=3)) == 3
