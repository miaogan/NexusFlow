from __future__ import annotations

import hashlib
from typing import Any

RRF_K = 60


def _key(chunk: dict[str, Any]) -> str:
    chunk_id = str(chunk.get("chunk_id") or "")
    if chunk_id:
        return chunk_id
    content = str(chunk.get("content") or "")
    return hashlib.sha1(content.encode("utf-8")).hexdigest()


def _score(chunk: dict[str, Any]) -> float:
    try:
        return float(chunk.get("score") or 0.0)
    except (TypeError, ValueError):
        return 0.0


def rrf_fuse(
    lists: list[list[dict[str, Any]]], *, k: int = RRF_K, limit: int | None = None
) -> list[dict[str, Any]]:
    """Reciprocal Rank Fusion over multiple gateway result lists.

    Duplicates keep the provenance (content/meta) of the highest-scoring hit;
    the returned ``score`` is the fused RRF score so ordering is stable.
    """
    if k <= 0:
        k = RRF_K
    scores: dict[str, float] = {}
    best: dict[str, dict[str, Any]] = {}

    for chunks in lists:
        seen: set[str] = set()
        for rank, chunk in enumerate(chunks, start=1):
            key = _key(chunk)
            if key in seen:
                continue
            seen.add(key)
            scores[key] = scores.get(key, 0.0) + 1.0 / (k + rank)
            current = best.get(key)
            if current is None or _score(chunk) > _score(current):
                merged = dict(chunk)
                if current is not None:
                    merged["content"] = merged.get("content") or current.get("content")
                    merged["meta"] = merged.get("meta") or current.get("meta")
                best[key] = merged

    fused: list[dict[str, Any]] = []
    for key, score in scores.items():
        chunk = dict(best[key])
        chunk["score"] = round(score, 6)
        fused.append((key, chunk))
    fused.sort(key=lambda item: (-float(item[1]["score"]), item[0]))
    result = [chunk for _, chunk in fused]
    if limit is not None:
        return result[:limit]
    return result
