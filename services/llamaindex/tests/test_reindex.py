from __future__ import annotations

import uuid

from app.services.chunking import stable_node_id
from app.services.indexing import reusable_ids, stale_ids


def test_stable_node_id_is_deterministic_uuid() -> None:
    first = stable_node_id("task-1", 0, "hello world")
    again = stable_node_id("task-1", 0, "hello world")

    assert first == again
    uuid.UUID(first)  # Qdrant only accepts UUID or integer point ids
    assert first != stable_node_id("task-1", 1, "hello world")
    assert first != stable_node_id("task-2", 0, "hello world")
    assert first != stable_node_id("task-1", 0, "changed content")


def test_stale_ids_returns_only_removed_points() -> None:
    assert stale_ids({"a", "b", "c"}, {"b", "c", "d"}) == ["a"]
    assert stale_ids(set(), {"a"}) == []
    assert stale_ids({"a"}, {"a"}) == []


def test_reusable_ids_returns_unchanged_points() -> None:
    old = {"a": "model-x", "b": "model-x", "c": "model-y"}
    assert reusable_ids(old, {"b", "c", "d"}, "model-x") == {"b"}
    assert reusable_ids({}, {"a"}, "model-x") == set()
    assert reusable_ids({"a": "model-x"}, {"b"}, "model-x") == set()


class _Node:
    def __init__(self, node_id: str) -> None:
        self.node_id = node_id
        self.metadata: dict[str, str] = {}

    def get_content(self) -> str:
        return self.node_id


def test_index_markdown_skips_unchanged_chunks(monkeypatch) -> None:
    import sys
    import types

    from app.schemas import IndexRequest
    from app.services import indexing

    fake_qdrant = types.ModuleType("qdrant_client")
    fake_qdrant.QdrantClient = lambda *args, **kwargs: object()
    monkeypatch.setitem(sys.modules, "qdrant_client", fake_qdrant)
    nodes = [_Node("a"), _Node("b")]
    fingerprint = indexing.embedding_fingerprint(IndexRequest(task_id="task-1", markdown="# x"))
    monkeypatch.setattr(indexing, "build_nodes", lambda *args, **kwargs: nodes)
    monkeypatch.setattr(
        indexing, "_task_point_models", lambda *args, **kwargs: {"a": fingerprint}
    )
    monkeypatch.setattr(indexing, "clear_graph_cache", lambda collection: None)
    monkeypatch.setattr(indexing.settings, "incremental_index_enabled", True)
    monkeypatch.setattr(indexing.settings, "sparse_enabled", False)
    monkeypatch.setattr(
        "app.core.vectorstore.get_vector_store", lambda collection: object()
    )

    embedded: list[list[str]] = []

    class FakeIndex:
        def __init__(self, write_nodes, **kwargs) -> None:
            embedded.append([node.node_id for node in write_nodes])

    monkeypatch.setattr("llama_index.core.VectorStoreIndex", FakeIndex)

    response = indexing.index_markdown(
        IndexRequest(markdown="# x", task_id="task-1", metadata={"kb_id": "default"})
    )

    assert embedded == [["b"]]
    assert response.indexed_count == 1
    assert response.skipped_count == 1
    assert response.chunk_count == 2
    assert all(node.metadata["embedding_model"] == fingerprint for node in nodes)


def test_index_markdown_reembeds_when_embedding_model_changes(monkeypatch) -> None:
    import sys
    import types

    from app.schemas import IndexRequest
    from app.services import indexing

    fake_qdrant = types.ModuleType("qdrant_client")
    fake_qdrant.QdrantClient = lambda *args, **kwargs: object()
    monkeypatch.setitem(sys.modules, "qdrant_client", fake_qdrant)
    nodes = [_Node("a"), _Node("b")]
    monkeypatch.setattr(indexing, "build_nodes", lambda *args, **kwargs: nodes)
    # Both points exist, but they were embedded with an older model.
    monkeypatch.setattr(
        indexing,
        "_task_point_models",
        lambda *args, **kwargs: {"a": "old-model", "b": "old-model"},
    )
    monkeypatch.setattr(indexing, "clear_graph_cache", lambda collection: None)
    monkeypatch.setattr(indexing.settings, "incremental_index_enabled", True)
    monkeypatch.setattr(indexing.settings, "sparse_enabled", False)
    monkeypatch.setattr(
        "app.core.vectorstore.get_vector_store", lambda collection: object()
    )

    embedded: list[list[str]] = []

    class FakeIndex:
        def __init__(self, write_nodes, **kwargs) -> None:
            embedded.append([node.node_id for node in write_nodes])

    monkeypatch.setattr("llama_index.core.VectorStoreIndex", FakeIndex)

    response = indexing.index_markdown(
        IndexRequest(markdown="# x", task_id="task-1", metadata={"kb_id": "default"})
    )

    assert embedded == [["a", "b"]]
    assert response.indexed_count == 2
    assert response.skipped_count == 0
