from __future__ import annotations

import pytest

from nexusflow_agents.agents.rag.services.store import InMemoryConversationStore


def test_create_get_and_list_are_scoped_to_owner() -> None:
    store = InMemoryConversationStore()
    conv = store.create("t1", "u1", "first question")
    assert conv["id"]
    assert conv["message_count"] == 0

    # Another user/tenant cannot read or list the conversation.
    assert store.get("t1", "u2", conv["id"]) is None
    assert store.get("t2", "u1", conv["id"]) is None
    items, total = store.list("t1", "u2", 20, 0)
    assert items == [] and total == 0

    store.append(conv["id"], "user", "first question", [])
    store.append(
        conv["id"],
        "assistant",
        "answer",
        [{"chunk_id": "c1", "content": "x", "score": 1.0, "meta": {}}],
    )

    detail = store.get("t1", "u1", conv["id"])
    assert detail is not None
    assert detail["message_count"] == 2
    assert [m["role"] for m in detail["messages"]] == ["user", "assistant"]
    assert detail["messages"][1]["citations"][0]["chunk_id"] == "c1"

    items, total = store.list("t1", "u1", 20, 0)
    assert total == 1
    assert items[0]["id"] == conv["id"]
    assert items[0]["message_count"] == 2


def test_list_paginates_newest_first() -> None:
    store = InMemoryConversationStore()
    ids = [store.create("t1", "u1", f"q{i}")["id"] for i in range(3)]
    # Touch the first conversation so it becomes the most recent.
    store.append(ids[0], "user", "bump", [])

    page, total = store.list("t1", "u1", 2, 0)
    assert total == 3
    assert len(page) == 2
    assert page[0]["id"] == ids[0]

    rest, _ = store.list("t1", "u1", 2, 2)
    assert len(rest) == 1


def test_append_persists_assistant_usage() -> None:
    store = InMemoryConversationStore()
    conv = store.create("t1", "u1", "question")
    usage = {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}

    msg = store.append(conv["id"], "assistant", "answer", [], usage)
    assert msg["usage"]["total_tokens"] == 15

    detail = store.get("t1", "u1", conv["id"])
    assert detail is not None
    assert detail["messages"][0]["usage"]["prompt_tokens"] == 10


def test_subagent_runs_are_recorded_and_listed() -> None:
    store = InMemoryConversationStore()
    conv = store.create("t1", "u1", "question")
    msg = store.append(conv["id"], "assistant", "answer", [])

    run = store.record_subagent(
        conv["id"],
        msg["id"],
        "translate",
        "translator",
        "done",
        "2026-01-01T00:00:00+00:00",
        "2026-01-01T00:00:01+00:00",
        1000,
        {"prompt_tokens": 3, "completion_tokens": 4, "total_tokens": 7},
    )
    assert run["id"]
    assert run["message_id"] == msg["id"]
    assert run["total_tokens"] == 7

    rows = store.list_subagents(conv["id"])
    assert [row["skill"] for row in rows] == ["translate"]
    assert rows[0]["agent"] == "translator"
    # Unknown conversations simply have no lineage.
    assert store.list_subagents("missing") == []


def test_truncate_drops_turn_and_lineage() -> None:
    store = InMemoryConversationStore()
    conv = store.create("t1", "u1", "question")
    store.append(conv["id"], "user", "q1", [])
    answer = store.append(conv["id"], "assistant", "a1", [])
    store.record_subagent(
        conv["id"],
        answer["id"],
        "translate",
        "translator",
        "done",
        "2026-01-01T00:00:00+00:00",
        None,
        10,
    )
    second = store.append(conv["id"], "user", "q2", [])
    store.append(conv["id"], "assistant", "a2", [])
    store.set_summary(conv["id"], "old summary", 3)

    result = store.truncate(conv["id"], second["id"])

    assert result == {"removed_messages": 2, "message_count": 2}
    detail = store.get("t1", "u1", conv["id"])
    assert detail is not None
    assert [m["content"] for m in detail["messages"]] == ["q1", "a1"]
    # 摘要覆盖了被删消息，回退后必须丢弃。
    assert detail["summary"] == ""
    assert detail["summary_count"] == 0
    # 第一轮的子 Agent 产物保留，第二轮的不存在。
    assert [row["skill"] for row in store.list_subagents(conv["id"])] == ["translate"]

    with pytest.raises(KeyError):
        store.truncate(conv["id"], "missing")


def test_fork_copies_prefix_and_lineage() -> None:
    store = InMemoryConversationStore()
    conv = store.create("t1", "u1", "q1", "kb-x", "wf-1")
    store.append(conv["id"], "user", "q1", [])
    answer = store.append(conv["id"], "assistant", "a1", [])
    store.record_subagent(
        conv["id"],
        answer["id"],
        "translate",
        "translator",
        "done",
        "2026-01-01T00:00:00+00:00",
        None,
        10,
    )
    target = store.append(conv["id"], "user", "q2", [])
    store.append(conv["id"], "assistant", "a2", [])

    forked_id = store.fork("t1", "u1", conv["id"], target["id"])

    assert forked_id != conv["id"]
    forked = store.get("t1", "u1", forked_id)
    assert forked is not None
    assert [m["content"] for m in forked["messages"]] == ["q1", "a1"]
    assert forked["kb_id"] == "kb-x"
    assert forked["workflow_id"] == "wf-1"
    assert [row["skill"] for row in store.list_subagents(forked_id)] == ["translate"]
    # 原会话完整保留。
    original = store.get("t1", "u1", conv["id"])
    assert original is not None
    assert len(original["messages"]) == 4

    with pytest.raises(KeyError):
        store.fork("t1", "u1", conv["id"], "missing")


def test_list_filters_by_knowledge_base() -> None:
    store = InMemoryConversationStore()
    kb_a = store.create("t1", "u1", "question a", "kb-a")
    kb_b = store.create("t1", "u1", "question b", "kb-b")

    scoped, total = store.list("t1", "u1", 20, 0, "kb-a")
    assert total == 1
    assert scoped[0]["id"] == kb_a["id"]
    assert scoped[0]["kb_id"] == "kb-a"

    # Without a filter the owner still sees the full history.
    everything, overall = store.list("t1", "u1", 20, 0)
    assert overall == 2
    assert {item["id"] for item in everything} == {kb_a["id"], kb_b["id"]}
