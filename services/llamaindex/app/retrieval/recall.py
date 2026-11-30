import json
import logging
from functools import lru_cache

from app.core.config import settings
from app.retrieval import lightrag_engine
from app.retrieval.fusion import Chunk
from app.retrieval.graph import build_graph, cached_graph, query_graph
from app.services.sparse import (
    SPARSE_VECTOR_NAME,
    encode_sparse,
    sparse_collection_name,
)

logger = logging.getLogger(__name__)


class RecallUnavailable(RuntimeError):
    pass


def _collection(filters: dict[str, str]) -> str:
    return f"{settings.collection_prefix}_{filters.get('kb_id', 'default')}"


def _graph_scope(filters: dict[str, str]) -> str:
    """Tenant-scoped cache/store key: one KB collection can span tenants."""
    collection = _collection(filters)
    tenant = filters.get("tenant_id", "")
    return f"{collection}|tenant={tenant}" if tenant else collection


@lru_cache
def _qdrant_client(collection: str):
    from qdrant_client import QdrantClient

    return QdrantClient(url=settings.qdrant_url)


def _embedding():
    from app.services.embedding import build_embedding

    return build_embedding(None)


def _metadata_filters(filters: dict[str, str]):
    from llama_index.core.vector_stores import FilterOperator, MetadataFilter, MetadataFilters

    conditions = [
        MetadataFilter(key=key, value=value, operator=FilterOperator.EQ)
        for key, value in filters.items()
        if key != "kb_id" and value
    ]
    return MetadataFilters(filters=conditions) if conditions else None


def _payload_filter(filters: dict[str, str]):
    """Qdrant filter for the sparse companion collection (metadata is string)."""
    from qdrant_client import models as qmodels

    conditions = [
        qmodels.FieldCondition(key=key, match=qmodels.MatchValue(value=value))
        for key, value in filters.items()
        if key != "kb_id" and value
    ]
    return qmodels.Filter(must=conditions) if conditions else None


def _chunk_from_point(point, source: str) -> Chunk | None:
    payload = point.payload or {}
    content = payload.get("text", "")
    meta: dict[str, str] = {}
    raw = payload.get("_node_content")
    if raw:
        try:
            node = json.loads(raw)
            content = node.get("text", content)
            meta = {k: str(v) for k, v in node.get("metadata", {}).items()}
        except json.JSONDecodeError:
            pass
    if not content:
        return None
    return Chunk(chunk_id=str(point.id), content=content, meta=meta, source=source)


def _vector_recall(query: str, top_k: int, filters: dict[str, str]) -> list[Chunk]:
    from llama_index.core import VectorStoreIndex
    from llama_index.vector_stores.qdrant import QdrantVectorStore

    collection = _collection(filters)
    client = _qdrant_client(collection)
    # A KB collection is created on first index; searching an empty KB must be
    # an empty result rather than a recall outage.
    if not client.collection_exists(collection):
        return []
    store = QdrantVectorStore(client=client, collection_name=collection)
    index = VectorStoreIndex.from_vector_store(store, embed_model=_embedding())

    kwargs = {"similarity_top_k": top_k}
    metadata_filters = _metadata_filters(filters)
    if metadata_filters is not None:
        kwargs["filters"] = metadata_filters

    nodes = index.as_retriever(**kwargs).retrieve(query)
    return [
        Chunk(
            chunk_id=node.node.node_id,
            content=node.node.get_content(),
            score=float(node.score or 0.0),
            meta={key: str(value) for key, value in node.node.metadata.items()},
            source="vector",
        )
        for node in nodes
    ]


def _tokenize(text: str) -> list[str]:
    lowered = text.lower()
    if len(lowered) < 2:
        return [lowered] if lowered else []
    return [lowered[i : i + 2] for i in range(len(lowered) - 1)]


def _scroll_documents(filters: dict[str, str]) -> list[Chunk]:
    collection = _collection(filters)
    client = _qdrant_client(collection)
    if not client.collection_exists(collection):
        return []
    # The collection is shared by KB id; tenant/metadata filters must be
    # applied here too, otherwise BM25 and the graph route leak other tenants.
    points, _ = client.scroll(
        collection_name=collection,
        scroll_filter=_payload_filter(filters),
        limit=1000,
        with_payload=True,
    )
    docs: list[Chunk] = []
    for point in points:
        chunk = _chunk_from_point(point, "bm25")
        if chunk is not None:
            docs.append(chunk)
    return docs


def _sparse_recall(query: str, top_k: int, filters: dict[str, str]) -> list[Chunk]:
    """Qdrant sparse recall over the companion collection.

    Returns an empty list when sparse indexing is disabled, the companion
    collection does not exist yet, or the query has no tokens, so the caller
    can fall back to the legacy scroll + BM25 implementation.
    """
    if not settings.sparse_enabled:
        return []

    from qdrant_client import models as qmodels

    collection = _collection(filters)
    sparse_collection = sparse_collection_name(collection)
    indices, values = encode_sparse(query)
    if not indices:
        return []

    client = _qdrant_client(collection)
    try:
        if not client.collection_exists(sparse_collection):
            return []
        result = client.query_points(
            collection_name=sparse_collection,
            query=qmodels.SparseVector(indices=indices, values=values),
            using=SPARSE_VECTOR_NAME,
            query_filter=_payload_filter(filters),
            limit=top_k,
            with_payload=False,
        )
        points = getattr(result, "points", result) or []
    except Exception as exc:  # noqa: BLE001 - fall back to scroll BM25
        logger.warning("sparse recall failed for %s: %s", sparse_collection, exc)
        return []
    if not points:
        return []

    ids = [str(point.id) for point in points]
    try:
        records = client.retrieve(
            collection_name=collection, ids=ids, with_payload=True
        )
    except Exception as exc:  # noqa: BLE001 - fall back to scroll BM25
        logger.warning("sparse content lookup failed for %s: %s", collection, exc)
        return []

    chunks = {}
    for record in records:
        chunk = _chunk_from_point(record, "bm25")
        if chunk is not None:
            chunks[chunk.chunk_id] = chunk

    out: list[Chunk] = []
    for point in points:
        chunk = chunks.get(str(point.id))
        if chunk is None:
            continue
        chunk.score = float(point.score or 0.0)
        out.append(chunk)
    return out


def _bm25_recall(query: str, top_k: int, filters: dict[str, str]) -> list[Chunk]:
    from rank_bm25 import BM25Okapi

    docs = _scroll_documents(filters)
    if not docs:
        return []

    corpus = [_tokenize(doc.content) for doc in docs]
    bm25 = BM25Okapi(corpus)
    scores = bm25.get_scores(_tokenize(query))

    ranked = sorted(zip(docs, scores), key=lambda item: -item[1])[:top_k]
    results = []
    for doc, score in ranked:
        doc.score = float(score)
        results.append(doc)
    return results


def _graph_recall(query: str, top_k: int, filters: dict[str, str]) -> list[Chunk]:
    if lightrag_engine.enabled():
        chunks = lightrag_engine.query(
            filters.get("tenant_id", ""),
            filters.get("kb_id", "default"),
            query,
            top_k,
        )
        if chunks:
            return chunks
        logger.warning("lightrag returned no chunks, using the in-house graph")
    scope = _graph_scope(filters)
    graph = cached_graph(scope, lambda: build_graph(_scroll_documents(filters)))
    return query_graph(graph, query, top_k)


def expand_parent_context(
    chunks: list[Chunk],
    filters: dict[str, str],
    window: int = 1,
    max_chunks: int = 12,
    max_chars: int = 4000,
) -> list[Chunk]:
    """Re-join neighbouring chunks of the same document.

    Tables and long sections are often split across several chunks. After
    retrieval we expand each hit by ``window`` neighbours on both sides and
    merge overlapping windows, so the generator sees the surrounding text
    instead of a fragment. Documents indexed before ``chunk_index`` existed are
    returned unchanged.
    """
    if not chunks or window <= 0:
        return chunks

    grouped: dict[str, list[Chunk]] = {}
    passthrough: list[Chunk] = []
    for chunk in chunks:
        task_id = str(chunk.meta.get("task_id") or "")
        try:
            index = int(chunk.meta.get("chunk_index", ""))
        except (TypeError, ValueError):
            index = -1
        if not task_id or index < 0:
            passthrough.append(chunk)
            continue
        grouped.setdefault(task_id, []).append(chunk)

    if not grouped:
        return chunks

    from qdrant_client import models as qmodels

    collection = _collection(filters)
    client = _qdrant_client(collection)
    if not client.collection_exists(collection):
        return chunks

    def load_rows(task_id: str) -> list[Chunk]:
        must = [
            qmodels.FieldCondition(key="task_id", match=qmodels.MatchValue(value=task_id))
        ]
        tenant = filters.get("tenant_id", "")
        if tenant:
            must.append(
                qmodels.FieldCondition(
                    key="tenant_id", match=qmodels.MatchValue(value=tenant)
                )
            )
        points, _ = client.scroll(
            collection_name=collection,
            scroll_filter=qmodels.Filter(must=must),
            limit=500,
            with_payload=True,
            with_vectors=False,
        )
        rows = [chunk for point in points if (chunk := _chunk_from_point(point, "parent"))]
        rows.sort(key=lambda item: int(item.meta.get("chunk_index") or 0))
        return rows

    expanded: list[Chunk] = list(passthrough)
    for task_id, hits in grouped.items():
        rows = load_rows(task_id)
        if not rows:
            expanded.extend(hits)
            continue
        position = {
            int(row.meta.get("chunk_index") or 0): idx for idx, row in enumerate(rows)
        }
        ranges: list[tuple[int, int]] = []
        for hit in hits:
            index = int(hit.meta.get("chunk_index") or 0)
            if index not in position:
                continue
            start = max(0, position[index] - window)
            end = min(len(rows), position[index] + window + 1)
            ranges.append((start, end))
        if not ranges:
            expanded.extend(hits)
            continue
        ranges.sort()
        merged: list[tuple[int, int]] = []
        for start, end in ranges:
            if merged and start <= merged[-1][1]:
                merged[-1] = (merged[-1][0], max(merged[-1][1], end))
            else:
                merged.append((start, end))
        for start, end in merged:
            best = max(
                (
                    hit
                    for hit in hits
                    if start <= position.get(int(hit.meta.get("chunk_index") or 0), -1) < end
                ),
                key=lambda item: item.score,
                default=None,
            )
            if best is None:
                continue
            content = "\n\n".join(row.content for row in rows[start:end])
            if len(content) > max_chars:
                content = content[:max_chars]
            meta = dict(best.meta)
            meta["parent_id"] = task_id
            meta["parent_expanded"] = "true"
            meta["chunk_window"] = (
                f"{rows[start].meta.get('chunk_index')}-{rows[end - 1].meta.get('chunk_index')}"
            )
            expanded.append(
                Chunk(
                    chunk_id=best.chunk_id,
                    content=content,
                    score=best.score,
                    meta=meta,
                    source=best.source,
                )
            )

    expanded.sort(key=lambda item: item.score, reverse=True)
    return expanded[:max_chunks]


def retrieve(route, query: str, filters: dict[str, str]) -> list[Chunk]:
    """Dispatch one recall route. Heavy imports stay inside the branches so
    the API can boot without optional integrations installed."""
    if route.type == "bm25":
        sparse = _sparse_recall(query, route.top_k, filters)
        if len(sparse) >= route.top_k:
            return sparse
        # Documents indexed before the sparse companion collection existed have
        # no sparse vector yet; merge legacy results until they are reindexed.
        legacy = _bm25_recall(query, route.top_k, filters)
        if not sparse:
            return legacy
        seen = {chunk.chunk_id for chunk in sparse}
        merged = sparse + [chunk for chunk in legacy if chunk.chunk_id not in seen]
        return merged[: route.top_k]
    if route.type == "graph":
        return _graph_recall(query, route.top_k, filters)
    return _vector_recall(query, route.top_k, filters)
