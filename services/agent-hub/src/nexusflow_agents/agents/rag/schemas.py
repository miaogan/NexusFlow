from typing import Any

from pydantic import BaseModel, Field


class ChatMessage(BaseModel):
    role: str = Field(pattern="^(system|user|assistant)$")
    content: str = Field(max_length=8000)


class ChatRequest(BaseModel):
    message: str = Field(min_length=1, max_length=8000)
    conversation_id: str | None = None
    top_k: int | None = Field(default=None, ge=1, le=50)
    kb_id: str | None = None
    # Workflow fixed for the conversation; the Go gateway executes it before
    # calling the RAG service. Stored so history can restore the selection.
    workflow_id: str | None = Field(default=None, max_length=64)
    filters: dict[str, str] | None = None
    # Approved high-risk tool call to replay after /v1/approvals/{id}/decide.
    approval_id: str | None = Field(default=None, max_length=64)
    # Stateless callers (OpenAI-compatible endpoint) send their own history and
    # opt out of conversation persistence.
    history: list[ChatMessage] | None = Field(default=None, max_length=50)
    stateless: bool = False
    # OpenAI-compatible generation controls. system_prompt is appended to the
    # built-in assistant prompt; sampling values are forwarded to the model.
    system_prompt: str | None = Field(default=None, max_length=8000)
    temperature: float | None = Field(default=None, ge=0, le=2)
    max_tokens: int | None = Field(default=None, ge=1, le=32768)


class Citation(BaseModel):
    chunk_id: str
    content: str
    score: float = 0.0
    meta: dict[str, str] = Field(default_factory=dict)


class ChatUsage(BaseModel):
    prompt_tokens: int = 0
    completion_tokens: int = 0
    total_tokens: int = 0


class ChatResponse(BaseModel):
    conversation_id: str
    message_id: str
    answer: str
    citations: list[Citation] = Field(default_factory=list)
    trace_id: str | None = None
    created_at: str
    usage: ChatUsage | None = None
    blocked: bool = False


class ConversationSummary(BaseModel):
    id: str
    kb_id: str = "default"
    workflow_id: str = ""
    # Sticky SubAgent waiting for a clarification reply; empty when idle.
    active_subagent: str = ""
    title: str
    message_count: int
    created_at: str
    updated_at: str


class ConversationListResponse(BaseModel):
    conversations: list[ConversationSummary] = Field(default_factory=list)
    total: int
    limit: int
    offset: int


class MessageOut(BaseModel):
    id: str
    role: str
    content: str
    citations: list[Citation] = Field(default_factory=list)
    # Real token usage of an assistant turn; None for user turns or old rows.
    usage: ChatUsage | None = None
    # Persisted runtime trace events (intent / stages / tool calls).
    trace_events: list[dict[str, Any]] = Field(default_factory=list)
    created_at: str


class SubAgentRun(BaseModel):
    """One SubAgent (skill) invocation spawned while answering a message."""

    id: str
    conversation_id: str
    message_id: str = ""
    skill: str
    agent: str = ""
    # running | done | error | degraded
    status: str = "done"
    mode: str = "skill"
    depth: int = 1
    started_at: str
    ended_at: str | None = None
    duration_ms: int = 0
    prompt_tokens: int = 0
    completion_tokens: int = 0
    total_tokens: int = 0
    error: str = ""
    detail: str = ""
    # Steps the SubAgent reported for its own run (internal loop / tool calls).
    steps: list[dict[str, Any]] = Field(default_factory=list)


class ConversationDetail(BaseModel):
    conversation: ConversationSummary
    messages: list[MessageOut] = Field(default_factory=list)
    subagents: list[SubAgentRun] = Field(default_factory=list)


class ConversationForkRequest(BaseModel):
    """Fork a conversation at a message: copy only the messages before it."""

    message_id: str = Field(min_length=1, max_length=64)
