from __future__ import annotations

import threading
import uuid
from datetime import UTC, datetime
from typing import Any, Protocol


def _now() -> str:
    return datetime.now(UTC).isoformat()


def _iso(value: Any) -> str:
    if isinstance(value, datetime):
        return value.isoformat()
    return str(value)


class ConversationNotFound(Exception):
    """Raised when a conversation does not exist for the given owner."""


class ConversationKBError(Exception):
    """Raised when a conversation is used from a different knowledge base."""


class ConversationStore(Protocol):
    def create(
        self,
        tenant_id: str,
        user_id: str,
        title: str,
        kb_id: str = "default",
        workflow_id: str = "",
    ) -> dict[str, Any]: ...

    def get(
        self, tenant_id: str, user_id: str, conversation_id: str
    ) -> dict[str, Any] | None: ...

    def append(
        self,
        conversation_id: str,
        role: str,
        content: str,
        citations: list[dict[str, Any]],
        usage: dict[str, int] | None = None,
        trace_events: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]: ...

    def set_trace_events(
        self,
        conversation_id: str,
        message_id: str,
        trace_events: list[dict[str, Any]],
    ) -> None:
        """Persists the runtime trace of one streamed assistant turn."""
        ...

    def truncate(self, conversation_id: str, message_id: str) -> dict[str, Any]:
        """Deletes the given message and every later message (plus its lineage)."""
        ...

    def fork(
        self,
        tenant_id: str,
        user_id: str,
        conversation_id: str,
        message_id: str,
    ) -> str:
        """Copies the messages before ``message_id`` into a new conversation."""
        ...

    def set_summary(
        self, conversation_id: str, summary: str, summary_count: int
    ) -> None: ...

    def set_active_subagent(
        self, conversation_id: str, name: str, clarify_rounds: int = 0
    ) -> None:
        """Locks/unlocks a sticky SubAgent and tracks clarification rounds."""
        ...

    def list(
        self,
        tenant_id: str,
        user_id: str,
        limit: int,
        offset: int,
        kb_id: str | None = None,
    ) -> tuple[list[dict[str, Any]], int]: ...

    def record_subagent(
        self,
        conversation_id: str,
        message_id: str,
        skill: str,
        agent: str,
        status: str,
        started_at: str,
        ended_at: str | None,
        duration_ms: int,
        usage: dict[str, int] | None = None,
        error: str = "",
        mode: str = "skill",
        depth: int = 1,
        detail: str = "",
        steps: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]: ...

    def list_subagents(self, conversation_id: str) -> list[dict[str, Any]]: ...


def _new_conversation(
    tenant_id: str,
    user_id: str,
    title: str,
    kb_id: str = "default",
    workflow_id: str = "",
) -> dict[str, Any]:
    ts = _now()
    return {
        "id": uuid.uuid4().hex,
        "tenant_id": tenant_id,
        "user_id": user_id,
        "kb_id": kb_id or "default",
        "workflow_id": workflow_id or "",
        "title": title,
        "created_at": ts,
        "updated_at": ts,
        "message_count": 0,
        "messages": [],
        # Rolling summary of older turns; ``summary_count`` is the number of
        # leading messages already folded into it.
        "summary": "",
        "summary_count": 0,
        # Sticky SubAgent awaiting clarification; empty when no follow-up is due.
        "active_subagent": "",
        "clarify_count": 0,
        # SubAgent (skill) runs spawned by this conversation's turns.
        "subagents": [],
    }


def _new_message(
    role: str,
    content: str,
    citations: list[dict[str, Any]],
    usage: dict[str, int] | None = None,
    trace_events: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    return {
        "id": uuid.uuid4().hex,
        "role": role,
        "content": content,
        "citations": citations,
        # Real token usage reported by the LLM; empty for user turns.
        "usage": usage or {},
        # Runtime trace events (intent / stage / tool calls); assistant turns only.
        "trace_events": list(trace_events or []),
        "created_at": _now(),
    }


def _new_subagent(
    conversation_id: str,
    message_id: str,
    skill: str,
    agent: str,
    status: str,
    started_at: str,
    ended_at: str | None,
    duration_ms: int,
    usage: dict[str, int] | None,
    error: str,
    mode: str,
    depth: int,
    detail: str,
    steps: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    usage = usage or {}
    return {
        "id": uuid.uuid4().hex,
        "conversation_id": conversation_id,
        "message_id": message_id,
        "skill": skill,
        "agent": agent,
        "status": status,
        "mode": mode,
        "depth": depth,
        "started_at": started_at,
        "ended_at": ended_at,
        "duration_ms": duration_ms,
        "prompt_tokens": int(usage.get("prompt_tokens") or 0),
        "completion_tokens": int(usage.get("completion_tokens") or 0),
        "total_tokens": int(usage.get("total_tokens") or 0),
        "error": error,
        "detail": detail,
        "steps": list(steps or []),
    }


def _summary(conv: dict[str, Any]) -> dict[str, Any]:
    out = {k: conv[k] for k in ("id", "title", "created_at", "updated_at")}
    out["kb_id"] = conv.get("kb_id") or "default"
    out["workflow_id"] = conv.get("workflow_id") or ""
    out["active_subagent"] = conv.get("active_subagent") or ""
    out["message_count"] = conv.get("message_count") or len(conv.get("messages", []))
    return out


class InMemoryConversationStore:
    """Process-local store used when ``RAG_DATABASE_URL`` is unset."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._conversations: dict[str, dict[str, Any]] = {}

    def create(
        self,
        tenant_id: str,
        user_id: str,
        title: str,
        kb_id: str = "default",
        workflow_id: str = "",
    ) -> dict[str, Any]:
        conv = _new_conversation(tenant_id, user_id, title, kb_id, workflow_id)
        with self._lock:
            self._conversations[conv["id"]] = conv
        return _summary(conv)

    def get(
        self, tenant_id: str, user_id: str, conversation_id: str
    ) -> dict[str, Any] | None:
        with self._lock:
            conv = self._conversations.get(conversation_id)
            if conv is None or conv["tenant_id"] != tenant_id or conv["user_id"] != user_id:
                return None
            return {
                **_summary(conv),
                "messages": [dict(m) for m in conv["messages"]],
                "summary": conv.get("summary") or "",
                "summary_count": int(conv.get("summary_count") or 0),
                "active_subagent": conv.get("active_subagent") or "",
                "clarify_count": int(conv.get("clarify_count") or 0),
            }

    def append(
        self,
        conversation_id: str,
        role: str,
        content: str,
        citations: list[dict[str, Any]],
        usage: dict[str, int] | None = None,
        trace_events: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        msg = _new_message(role, content, citations, usage, trace_events)
        with self._lock:
            conv = self._conversations[conversation_id]
            conv["messages"].append(msg)
            conv["updated_at"] = msg["created_at"]
        return dict(msg)

    def set_trace_events(
        self,
        conversation_id: str,
        message_id: str,
        trace_events: list[dict[str, Any]],
    ) -> None:
        with self._lock:
            conv = self._conversations.get(conversation_id)
            if conv is None:
                return
            for message in conv["messages"]:
                if message["id"] == message_id:
                    message["trace_events"] = list(trace_events or [])
                    return

    def set_summary(
        self, conversation_id: str, summary: str, summary_count: int
    ) -> None:
        with self._lock:
            conv = self._conversations.get(conversation_id)
            if conv is None:
                return
            conv["summary"] = summary
            conv["summary_count"] = summary_count

    def set_active_subagent(
        self, conversation_id: str, name: str, clarify_rounds: int = 0
    ) -> None:
        with self._lock:
            conv = self._conversations.get(conversation_id)
            if conv is None:
                return
            conv["active_subagent"] = name or ""
            conv["clarify_count"] = max(0, int(clarify_rounds)) if name else 0

    def truncate(self, conversation_id: str, message_id: str) -> dict[str, Any]:
        with self._lock:
            conv = self._conversations.get(conversation_id)
            if conv is None:
                raise KeyError(conversation_id)
            messages = conv.get("messages", [])
            index = next(
                (i for i, item in enumerate(messages) if item.get("id") == message_id),
                -1,
            )
            if index < 0:
                raise KeyError(message_id)
            removed = len(messages) - index
            conv["messages"] = messages[:index]
            kept = {item["id"] for item in conv["messages"]}
            conv["subagents"] = [
                run
                for run in conv.get("subagents", [])
                if not run.get("message_id") or run["message_id"] in kept
            ]
            # 摘要覆盖了被删消息时直接丢弃，避免把已回退的内容带进下一轮。
            if int(conv.get("summary_count") or 0) > len(conv["messages"]):
                conv["summary"] = ""
                conv["summary_count"] = 0
            # 回退后不应再粘住已被回退轮次的子 Agent。
            conv["active_subagent"] = ""
            conv["clarify_count"] = 0
            conv["updated_at"] = _now()
            return {"removed_messages": removed, "message_count": len(conv["messages"])}

    def fork(
        self,
        tenant_id: str,
        user_id: str,
        conversation_id: str,
        message_id: str,
    ) -> str:
        with self._lock:
            conv = self._conversations.get(conversation_id)
            if (
                conv is None
                or conv["tenant_id"] != tenant_id
                or conv["user_id"] != user_id
            ):
                raise KeyError(conversation_id)
            messages = conv.get("messages", [])
            index = next(
                (i for i, item in enumerate(messages) if item.get("id") == message_id),
                -1,
            )
            if index < 0:
                raise KeyError(message_id)
            prefix = messages[:index]
            new_id = uuid.uuid4().hex
            ts = _now()
            forked = {
                "id": new_id,
                "tenant_id": tenant_id,
                "user_id": user_id,
                "kb_id": conv.get("kb_id") or "default",
                "workflow_id": conv.get("workflow_id") or "",
                "title": conv.get("title") or "",
                "created_at": ts,
                "updated_at": ts,
                "message_count": 0,
                "messages": [],
                "summary": "",
                "summary_count": 0,
                "active_subagent": "",
                "clarify_count": 0,
                "subagents": [],
            }
            id_map: dict[str, str] = {}
            for message in prefix:
                copied = {**message, "id": uuid.uuid4().hex}
                id_map[message["id"]] = copied["id"]
                forked["messages"].append(copied)
            summary_count = int(conv.get("summary_count") or 0)
            if conv.get("summary") and 0 < summary_count <= len(prefix):
                forked["summary"] = conv["summary"]
                forked["summary_count"] = summary_count
            for run in conv.get("subagents", []):
                mapped = id_map.get(run.get("message_id") or "")
                if not mapped:
                    continue
                forked["subagents"].append(
                    {
                        **run,
                        "id": uuid.uuid4().hex,
                        "conversation_id": new_id,
                        "message_id": mapped,
                    }
                )
            if forked["messages"]:
                forked["updated_at"] = forked["messages"][-1]["created_at"]
            self._conversations[new_id] = forked
            return new_id

    def list(
        self,
        tenant_id: str,
        user_id: str,
        limit: int,
        offset: int,
        kb_id: str | None = None,
    ) -> tuple[list[dict[str, Any]], int]:
        with self._lock:
            owned = [
                c
                for c in self._conversations.values()
                if c["tenant_id"] == tenant_id
                and c["user_id"] == user_id
                and (kb_id is None or (c.get("kb_id") or "default") == kb_id)
            ]
            owned.sort(key=lambda c: (c["updated_at"], c["id"]), reverse=True)
            total = len(owned)
            page = owned[offset : offset + limit]
            items = [
                {**_summary(c), "message_count": len(c["messages"])} for c in page
            ]
        return items, total

    def record_subagent(
        self,
        conversation_id: str,
        message_id: str,
        skill: str,
        agent: str,
        status: str,
        started_at: str,
        ended_at: str | None,
        duration_ms: int,
        usage: dict[str, int] | None = None,
        error: str = "",
        mode: str = "skill",
        depth: int = 1,
        detail: str = "",
        steps: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        record = _new_subagent(
            conversation_id,
            message_id,
            skill,
            agent,
            status,
            started_at,
            ended_at,
            duration_ms,
            usage,
            error,
            mode,
            depth,
            detail,
            steps,
        )
        with self._lock:
            conv = self._conversations.get(conversation_id)
            if conv is None:
                return dict(record)
            conv.setdefault("subagents", []).append(record)
        return dict(record)

    def list_subagents(self, conversation_id: str) -> list[dict[str, Any]]:
        with self._lock:
            conv = self._conversations.get(conversation_id)
            if conv is None:
                return []
            rows = [dict(item) for item in conv.get("subagents", [])]
        rows.sort(key=lambda item: (item.get("started_at") or "", item["id"]))
        return rows


class PostgresConversationStore:
    """Postgres-backed store: conversations + messages in two tables."""

    def __init__(self, dsn: str) -> None:
        self._dsn = dsn
        self._init_schema()

    def _connect(self):  # pragma: no cover - exercised against a real database
        import psycopg
        from psycopg.rows import dict_row

        return psycopg.connect(self._dsn, row_factory=dict_row)

    def _init_schema(self) -> None:  # pragma: no cover - real database only
        with self._connect() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS rag_conversations (
                    id TEXT PRIMARY KEY,
                    tenant_id TEXT NOT NULL,
                    user_id TEXT NOT NULL,
                    kb_id TEXT NOT NULL DEFAULT 'default',
                    workflow_id TEXT NOT NULL DEFAULT '',
                    title TEXT NOT NULL,
                    summary TEXT NOT NULL DEFAULT '',
                    summary_count INTEGER NOT NULL DEFAULT 0,
                    active_subagent TEXT NOT NULL DEFAULT '',
                    clarify_count INTEGER NOT NULL DEFAULT 0,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
                )
                """
            )
            # Isolate history per knowledge base; older rows default to "default".
            conn.execute(
                "ALTER TABLE rag_conversations "
                "ADD COLUMN IF NOT EXISTS kb_id TEXT NOT NULL DEFAULT 'default'"
            )
            conn.execute(
                "ALTER TABLE rag_conversations "
                "ADD COLUMN IF NOT EXISTS workflow_id TEXT NOT NULL DEFAULT ''"
            )
            # Add the compaction columns to databases created before summaries.
            conn.execute(
                "ALTER TABLE rag_conversations "
                "ADD COLUMN IF NOT EXISTS summary TEXT NOT NULL DEFAULT ''"
            )
            conn.execute(
                "ALTER TABLE rag_conversations "
                "ADD COLUMN IF NOT EXISTS summary_count INTEGER NOT NULL DEFAULT 0"
            )
            # Sticky SubAgent awaiting a clarification reply; old rows default empty.
            conn.execute(
                "ALTER TABLE rag_conversations "
                "ADD COLUMN IF NOT EXISTS active_subagent TEXT NOT NULL DEFAULT ''"
            )
            conn.execute(
                "ALTER TABLE rag_conversations "
                "ADD COLUMN IF NOT EXISTS clarify_count INTEGER NOT NULL DEFAULT 0"
            )
            conn.execute(
                """
                CREATE INDEX IF NOT EXISTS rag_conversations_owner_idx
                ON rag_conversations (tenant_id, user_id, updated_at DESC)
                """
            )
            conn.execute(
                """
                CREATE INDEX IF NOT EXISTS rag_conversations_kb_idx
                ON rag_conversations (tenant_id, user_id, kb_id, updated_at DESC)
                """
            )
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS rag_messages (
                    id TEXT PRIMARY KEY,
                    conversation_id TEXT NOT NULL
                        REFERENCES rag_conversations(id) ON DELETE CASCADE,
                    role TEXT NOT NULL,
                    content TEXT NOT NULL,
                    citations JSONB NOT NULL DEFAULT '[]'::jsonb,
                    usage JSONB NOT NULL DEFAULT '{}'::jsonb,
                    trace_events JSONB NOT NULL DEFAULT '[]'::jsonb,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
                )
                """
            )
            # Token usage was added after the first release; keep old rows valid.
            conn.execute(
                "ALTER TABLE rag_messages "
                "ADD COLUMN IF NOT EXISTS usage JSONB NOT NULL DEFAULT '{}'::jsonb"
            )
            # Persisted runtime trace (intent / stage / tool events) for history replay.
            conn.execute(
                "ALTER TABLE rag_messages "
                "ADD COLUMN IF NOT EXISTS trace_events JSONB NOT NULL DEFAULT '[]'::jsonb"
            )
            conn.execute(
                """
                CREATE INDEX IF NOT EXISTS rag_messages_conversation_idx
                ON rag_messages (conversation_id, created_at)
                """
            )
            # SubAgent (skill) lineage per answer, so the console can replay the
            # agent tree of historical conversations.
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS rag_subagents (
                    id TEXT PRIMARY KEY,
                    conversation_id TEXT NOT NULL
                        REFERENCES rag_conversations(id) ON DELETE CASCADE,
                    message_id TEXT NOT NULL DEFAULT '',
                    skill TEXT NOT NULL,
                    agent TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL DEFAULT 'done',
                    mode TEXT NOT NULL DEFAULT 'skill',
                    depth INTEGER NOT NULL DEFAULT 1,
                    started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                    ended_at TIMESTAMPTZ,
                    duration_ms INTEGER NOT NULL DEFAULT 0,
                    prompt_tokens INTEGER NOT NULL DEFAULT 0,
                    completion_tokens INTEGER NOT NULL DEFAULT 0,
                    total_tokens INTEGER NOT NULL DEFAULT 0,
                    error TEXT NOT NULL DEFAULT '',
                    detail TEXT NOT NULL DEFAULT '',
                    steps JSONB NOT NULL DEFAULT '[]'::jsonb
                )
                """
            )
            # SubAgent self-reported internal steps (loop / tool calls); old
            # databases created before this column existed degrade to [].
            conn.execute(
                "ALTER TABLE rag_subagents "
                "ADD COLUMN IF NOT EXISTS steps JSONB NOT NULL DEFAULT '[]'::jsonb"
            )
            conn.execute(
                """
                CREATE INDEX IF NOT EXISTS rag_subagents_conversation_idx
                ON rag_subagents (conversation_id, started_at)
                """
            )

    def create(
        self,
        tenant_id: str,
        user_id: str,
        title: str,
        kb_id: str = "default",
        workflow_id: str = "",
    ) -> dict[str, Any]:
        conv_id = uuid.uuid4().hex
        with self._connect() as conn:
            row = conn.execute(
                """
                INSERT INTO rag_conversations
                    (id, tenant_id, user_id, kb_id, workflow_id, title)
                VALUES (%s, %s, %s, %s, %s, %s)
                RETURNING id, kb_id, workflow_id, title, created_at, updated_at
                """,
                (conv_id, tenant_id, user_id, kb_id or "default", workflow_id or "", title),
            ).fetchone()
        return {**_row(row), "message_count": 0}

    def get(
        self, tenant_id: str, user_id: str, conversation_id: str
    ) -> dict[str, Any] | None:
        with self._connect() as conn:
            conv = conn.execute(
                """
                SELECT id, kb_id, workflow_id, title, summary, summary_count,
                       active_subagent, clarify_count, created_at, updated_at
                FROM rag_conversations
                WHERE id = %s AND tenant_id = %s AND user_id = %s
                """,
                (conversation_id, tenant_id, user_id),
            ).fetchone()
            if conv is None:
                return None
            rows = conn.execute(
                """
                SELECT id, role, content, citations, usage, trace_events, created_at
                FROM rag_messages
                WHERE conversation_id = %s
                ORDER BY created_at ASC, id ASC
                """,
                (conversation_id,),
            ).fetchall()
        messages = [_message_row(r) for r in rows]
        return {
            **_row(conv),
            "message_count": len(messages),
            "messages": messages,
            "summary": conv.get("summary") or "",
            "summary_count": int(conv.get("summary_count") or 0),
            "active_subagent": conv.get("active_subagent") or "",
            "clarify_count": int(conv.get("clarify_count") or 0),
        }

    def append(
        self,
        conversation_id: str,
        role: str,
        content: str,
        citations: list[dict[str, Any]],
        usage: dict[str, int] | None = None,
        trace_events: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        from psycopg.types.json import Jsonb

        msg_id = uuid.uuid4().hex
        with self._connect() as conn:
            row = conn.execute(
                """
                INSERT INTO rag_messages
                    (id, conversation_id, role, content, citations, usage, trace_events)
                VALUES (%s, %s, %s, %s, %s, %s, %s)
                RETURNING id, role, content, citations, usage, trace_events, created_at
                """,
                (
                    msg_id,
                    conversation_id,
                    role,
                    content,
                    Jsonb(citations),
                    Jsonb(usage or {}),
                    Jsonb(list(trace_events or [])),
                ),
            ).fetchone()
            conn.execute(
                "UPDATE rag_conversations SET updated_at = now() WHERE id = %s",
                (conversation_id,),
            )
        return _message_row(row)

    def set_trace_events(
        self,
        conversation_id: str,
        message_id: str,
        trace_events: list[dict[str, Any]],
    ) -> None:
        from psycopg.types.json import Jsonb

        with self._connect() as conn:
            conn.execute(
                """
                UPDATE rag_messages
                SET trace_events = %s
                WHERE id = %s AND conversation_id = %s
                """,
                (Jsonb(list(trace_events or [])), message_id, conversation_id),
            )

    def set_summary(
        self, conversation_id: str, summary: str, summary_count: int
    ) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                UPDATE rag_conversations
                SET summary = %s, summary_count = %s, updated_at = now()
                WHERE id = %s
                """,
                (summary, summary_count, conversation_id),
            )

    def set_active_subagent(
        self, conversation_id: str, name: str, clarify_rounds: int = 0
    ) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                UPDATE rag_conversations
                SET active_subagent = %s, clarify_count = %s, updated_at = now()
                WHERE id = %s
                """,
                (
                    name or "",
                    max(0, int(clarify_rounds)) if name else 0,
                    conversation_id,
                ),
            )

    def truncate(self, conversation_id: str, message_id: str) -> dict[str, Any]:
        with self._connect() as conn:
            target = conn.execute(
                """
                SELECT created_at, id FROM rag_messages
                WHERE conversation_id = %s AND id = %s
                """,
                (conversation_id, message_id),
            ).fetchone()
            if target is None:
                raise KeyError(message_id)
            deleted = conn.execute(
                """
                DELETE FROM rag_messages
                WHERE conversation_id = %s AND (created_at, id) >= (%s, %s)
                """,
                (conversation_id, target["created_at"], target["id"]),
            ).rowcount
            # 被回退消息对应的子 Agent 运行记录一并清理。
            conn.execute(
                """
                DELETE FROM rag_subagents
                WHERE conversation_id = %s AND message_id <> ''
                  AND NOT EXISTS (
                      SELECT 1 FROM rag_messages m WHERE m.id = rag_subagents.message_id
                  )
                """,
                (conversation_id,),
            )
            remaining = conn.execute(
                "SELECT COUNT(*) AS total FROM rag_messages WHERE conversation_id = %s",
                (conversation_id,),
            ).fetchone()
            conv = conn.execute(
                "SELECT summary_count FROM rag_conversations WHERE id = %s",
                (conversation_id,),
            ).fetchone()
            message_count = int(remaining["total"] if remaining else 0)
            # 摘要覆盖了被删消息时直接丢弃，避免把已回退的内容带进下一轮。
            if conv is not None and int(conv.get("summary_count") or 0) > message_count:
                conn.execute(
                    """
                    UPDATE rag_conversations
                    SET summary = '', summary_count = 0,
                        active_subagent = '', clarify_count = 0, updated_at = now()
                    WHERE id = %s
                    """,
                    (conversation_id,),
                )
            else:
                conn.execute(
                    """
                    UPDATE rag_conversations
                    SET active_subagent = '', clarify_count = 0, updated_at = now()
                    WHERE id = %s
                    """,
                    (conversation_id,),
                )
        return {
            "removed_messages": int(deleted or 0),
            "message_count": message_count,
        }

    def fork(
        self,
        tenant_id: str,
        user_id: str,
        conversation_id: str,
        message_id: str,
    ) -> str:
        from psycopg.types.json import Jsonb

        with self._connect() as conn:
            conv = conn.execute(
                """
                SELECT id, kb_id, workflow_id, title, summary, summary_count
                FROM rag_conversations
                WHERE id = %s AND tenant_id = %s AND user_id = %s
                """,
                (conversation_id, tenant_id, user_id),
            ).fetchone()
            if conv is None:
                raise KeyError(conversation_id)
            target = conn.execute(
                """
                SELECT created_at, id FROM rag_messages
                WHERE conversation_id = %s AND id = %s
                """,
                (conversation_id, message_id),
            ).fetchone()
            if target is None:
                raise KeyError(message_id)
            prefix = conn.execute(
                """
                SELECT id, role, content, citations, usage, trace_events, created_at
                FROM rag_messages
                WHERE conversation_id = %s AND (created_at, id) < (%s, %s)
                ORDER BY created_at ASC, id ASC
                """,
                (conversation_id, target["created_at"], target["id"]),
            ).fetchall()
            new_id = uuid.uuid4().hex
            conn.execute(
                """
                INSERT INTO rag_conversations
                    (id, tenant_id, user_id, kb_id, workflow_id, title, summary, summary_count)
                VALUES (%s, %s, %s, %s, %s, %s, '', 0)
                """,
                (
                    new_id,
                    tenant_id,
                    user_id,
                    conv.get("kb_id") or "default",
                    conv.get("workflow_id") or "",
                    conv.get("title") or "",
                ),
            )
            id_map: dict[str, str] = {}
            for row in prefix:
                copied_id = uuid.uuid4().hex
                id_map[row["id"]] = copied_id
                conn.execute(
                    """
                    INSERT INTO rag_messages
                        (id, conversation_id, role, content, citations, usage,
                         trace_events, created_at)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
                    """,
                    (
                        copied_id,
                        new_id,
                        row["role"],
                        row["content"],
                        Jsonb(row.get("citations") or []),
                        Jsonb(row.get("usage") or {}),
                        Jsonb(row.get("trace_events") or []),
                        row["created_at"],
                    ),
                )
            if prefix:
                runs = conn.execute(
                    "SELECT * FROM rag_subagents WHERE conversation_id = %s",
                    (conversation_id,),
                ).fetchall()
                for run in runs:
                    mapped = id_map.get(run.get("message_id") or "")
                    if not mapped:
                        continue
                    conn.execute(
                        """
                        INSERT INTO rag_subagents
                            (id, conversation_id, message_id, skill, agent, status,
                             mode, depth, started_at, ended_at, duration_ms,
                             prompt_tokens, completion_tokens, total_tokens,
                             error, detail, steps)
                        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s,
                                %s, %s, %s, %s, %s, %s)
                        """,
                        (
                            uuid.uuid4().hex,
                            new_id,
                            mapped,
                            run["skill"],
                            run.get("agent") or "",
                            run.get("status") or "done",
                            run.get("mode") or "skill",
                            int(run.get("depth") or 1),
                            run["started_at"],
                            run.get("ended_at"),
                            int(run.get("duration_ms") or 0),
                            int(run.get("prompt_tokens") or 0),
                            int(run.get("completion_tokens") or 0),
                            int(run.get("total_tokens") or 0),
                            run.get("error") or "",
                            run.get("detail") or "",
                            Jsonb(run.get("steps") or []),
                        ),
                    )
            summary = conv.get("summary") or ""
            summary_count = int(conv.get("summary_count") or 0)
            if summary and 0 < summary_count <= len(prefix):
                conn.execute(
                    "UPDATE rag_conversations SET summary = %s, summary_count = %s WHERE id = %s",
                    (summary, summary_count, new_id),
                )
            conn.execute(
                "UPDATE rag_conversations SET updated_at = now() WHERE id = %s",
                (new_id,),
            )
        return new_id

    def list(
        self,
        tenant_id: str,
        user_id: str,
        limit: int,
        offset: int,
        kb_id: str | None = None,
    ) -> tuple[list[dict[str, Any]], int]:
        where = "tenant_id = %s AND user_id = %s"
        params: list[Any] = [tenant_id, user_id]
        if kb_id:
            where += " AND kb_id = %s"
            params.append(kb_id)
        with self._connect() as conn:
            total = conn.execute(
                f"SELECT count(*) AS n FROM rag_conversations WHERE {where}",
                params,
            ).fetchone()["n"]
            rows = conn.execute(
                f"""
                SELECT c.id, c.kb_id, c.workflow_id, c.title, c.active_subagent,
                       c.created_at, c.updated_at,
                       (SELECT count(*) FROM rag_messages m
                        WHERE m.conversation_id = c.id) AS message_count
                FROM rag_conversations c
                WHERE {where}
                ORDER BY c.updated_at DESC, c.id DESC
                LIMIT %s OFFSET %s
                """,
                [*params, limit, offset],
            ).fetchall()
        return [{**_row(r), "message_count": int(r["message_count"])} for r in rows], int(
            total
        )

    def record_subagent(
        self,
        conversation_id: str,
        message_id: str,
        skill: str,
        agent: str,
        status: str,
        started_at: str,
        ended_at: str | None,
        duration_ms: int,
        usage: dict[str, int] | None = None,
        error: str = "",
        mode: str = "skill",
        depth: int = 1,
        detail: str = "",
        steps: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        from psycopg.types.json import Jsonb

        usage = usage or {}
        with self._connect() as conn:
            row = conn.execute(
                """
                INSERT INTO rag_subagents
                    (id, conversation_id, message_id, skill, agent, status, mode,
                     depth, started_at, ended_at, duration_ms, prompt_tokens,
                     completion_tokens, total_tokens, error, detail, steps)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                RETURNING id, conversation_id, message_id, skill, agent, status,
                          mode, depth, started_at, ended_at, duration_ms,
                          prompt_tokens, completion_tokens, total_tokens, error, detail,
                          steps
                """,
                (
                    uuid.uuid4().hex,
                    conversation_id,
                    message_id,
                    skill,
                    agent,
                    status,
                    mode,
                    depth,
                    started_at,
                    ended_at,
                    duration_ms,
                    int(usage.get("prompt_tokens") or 0),
                    int(usage.get("completion_tokens") or 0),
                    int(usage.get("total_tokens") or 0),
                    error,
                    detail,
                    Jsonb(list(steps or [])),
                ),
            ).fetchone()
        return _subagent_row(row)

    def list_subagents(self, conversation_id: str) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT id, conversation_id, message_id, skill, agent, status,
                       mode, depth, started_at, ended_at, duration_ms,
                       prompt_tokens, completion_tokens, total_tokens, error, detail,
                       steps
                FROM rag_subagents
                WHERE conversation_id = %s
                ORDER BY started_at ASC, id ASC
                """,
                (conversation_id,),
            ).fetchall()
        return [_subagent_row(r) for r in rows]


def _row(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": row["id"],
        "kb_id": row.get("kb_id") or "default",
        "workflow_id": row.get("workflow_id") or "",
        "active_subagent": row.get("active_subagent") or "",
        "title": row["title"],
        "created_at": _iso(row["created_at"]),
        "updated_at": _iso(row["updated_at"]),
    }


def _message_row(row: dict[str, Any]) -> dict[str, Any]:
    usage = row.get("usage") or {}
    return {
        "id": row["id"],
        "role": row["role"],
        "content": row["content"],
        "citations": row.get("citations") or [],
        "usage": usage if usage else None,
        "trace_events": list(row.get("trace_events") or []),
        "created_at": _iso(row["created_at"]),
    }


def _subagent_row(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": row["id"],
        "conversation_id": row["conversation_id"],
        "message_id": row.get("message_id") or "",
        "skill": row["skill"],
        "agent": row.get("agent") or "",
        "status": row.get("status") or "done",
        "mode": row.get("mode") or "skill",
        "depth": int(row.get("depth") or 1),
        "started_at": _iso(row["started_at"]),
        "ended_at": _iso(row["ended_at"]) if row.get("ended_at") else None,
        "duration_ms": int(row.get("duration_ms") or 0),
        "prompt_tokens": int(row.get("prompt_tokens") or 0),
        "completion_tokens": int(row.get("completion_tokens") or 0),
        "total_tokens": int(row.get("total_tokens") or 0),
        "error": row.get("error") or "",
        "detail": row.get("detail") or "",
        "steps": list(row.get("steps") or []),
    }
