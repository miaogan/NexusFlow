from __future__ import annotations

import json
import sys
import types

from app.retrieval import recall
from app.retrieval.fusion import Chunk


def _install_fake_qdrant_models() -> None:
    """The host test env may not install qdrant-client; stub the models used."""
    if "qdrant_client.models" in sys.modules:
        return
    models = types.ModuleType("qdrant_client.models")

    class FieldCondition:
        def __init__(self, key=None, match=None):
            self.key = key
            self.match = match

    class MatchValue:
        def __init__(self, value=None):
            self.value = value

    class Filter:
        def __init__(self, must=None):
            self.must = must or []

    models.FieldCondition = FieldCondition
    models.MatchValue = MatchValue
    models.Filter = Filter
    package = types.ModuleType("qdrant_client")
    package.models = models
    sys.modules.setdefault("qdrant_client", package)
    sys.modules["qdrant_client.models"] = models


class _Point:
    def __init__(self, index: int) -> None:
        self.id = f"p{index}"
        self.payload = {
            "text": f"c{index}",
            "_node_content": json.dumps(
                {
                    "text": f"c{index}",
                    "metadata": {"task_id": "t1", "chunk_index": str(index)},
                }
            ),
        }


class _Client:
    def collection_exists(self, _name):
        return True

    def scroll(self, **_kwargs):
        return [_Point(i) for i in range(5)], None


def test_expand_parent_context_merges_overlapping_windows(monkeypatch) -> None:
    _install_fake_qdrant_models()
    monkeypatch.setattr(recall, "_qdrant_client", lambda _collection: _Client())
    chunks = [
        Chunk("hit-1", "c1", score=0.9, meta={"task_id": "t1", "chunk_index": "1"}),
        Chunk("hit-3", "c3", score=0.5, meta={"task_id": "t1", "chunk_index": "3"}),
    ]

    expanded = recall.expand_parent_context(chunks, {"kb_id": "default"}, window=1)

    assert len(expanded) == 1
    item = expanded[0]
    assert item.chunk_id == "hit-1"
    assert item.content == "c0\n\nc1\n\nc2\n\nc3\n\nc4"
    assert item.meta["parent_expanded"] == "true"
    assert item.meta["chunk_window"] == "0-4"
    assert item.meta["parent_id"] == "t1"


def test_expand_parent_context_passthrough_without_chunk_index(monkeypatch) -> None:
    _install_fake_qdrant_models()
    monkeypatch.setattr(recall, "_qdrant_client", lambda _collection: _Client())
    chunks = [Chunk("old", "legacy", score=0.8, meta={"task_id": "t1"})]

    expanded = recall.expand_parent_context(chunks, {"kb_id": "default"}, window=1)

    assert expanded == chunks
