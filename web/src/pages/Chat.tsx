import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useOutletContext } from "react-router-dom";
import {
  chatStream,
  getConversation,
  hasPermission,
  listConversations,
  listWorkflowDefinitions,
  submitFeedback,
} from "../api/client";
import type { LayoutContext } from "../components/Layout";
import type {
  ChatMessage,
  Citation,
  ConversationSummary,
  WorkflowDefinition,
} from "../types";
import MediaGallery, { parseImageUrls } from "../components/MediaGallery";
import TrajectoryView from "../components/TrajectoryView";
import {
  INTENT_LABELS,
  STAGE_LABELS,
  formatMs,
  previewValue,
  withStep,
  type RunTrace,
} from "../components/trajectory";
import { Button, EmptyState, PageHeader, Select, Spinner } from "../components/ui";

type Phase = "idle" | "intent" | "retrieve" | "generate" | "done";
type ChatView = "chat" | "trajectory";
const STREAMING_ID = "__streaming__";

function citationAnchor(messageId: string, index: number): string {
  return `cite-${messageId}-${index}`;
}

function panelCitationAnchor(messageId: string, index: number): string {
  return `panel-cite-${messageId}-${index}`;
}

/** Renders [n] markers in the answer as buttons that focus the source card. */
function renderInlineCitations(
  text: string,
  citations: Citation[] | undefined,
  onJump: (index: number) => void,
): ReactNode[] {
  const parts = text.split(/(\[\d+\])/g);
  return parts.map((part, i) => {
    const match = /^\[(\d+)\]$/.exec(part);
    if (!match) return <span key={i}>{part}</span>;
    const n = Number(match[1]);
    const cite = citations?.[n - 1];
    if (!cite) return <span key={i}>{part}</span>;
    return (
      <button
        key={i}
        type="button"
        onClick={() => onJump(n - 1)}
        title={cite.meta?.file_name ? `查看来源：${cite.meta.file_name}` : `查看来源 ${n}`}
        className="mx-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded bg-accent/15 px-1 align-super text-[9px] font-medium text-accent transition hover:bg-accent/30"
      >
        {n}
      </button>
    );
  });
}

/** One retrieved chunk, reused by the right panel and the narrow-screen fallback. */
function SourceCard({
  index,
  citation,
  active,
  anchorId,
  onSelect,
}: {
  index: number;
  citation: Citation;
  active: boolean;
  anchorId: string;
  onSelect: () => void;
}) {
  const images = parseImageUrls(citation.meta);
  const file = citation.meta?.file_name;
  const header = citation.meta?.header_path;
  return (
    <div
      id={anchorId}
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect();
        }
      }}
      className={`cursor-pointer rounded-xl border p-3 text-left transition ${
        active
          ? "border-accent/60 bg-accent/[0.07]"
          : "border-white/5 bg-white/[0.02] hover:border-white/15 hover:bg-white/[0.04]"
      }`}
    >
      <div className="flex items-center gap-2">
        <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[9px] font-medium text-accent">
          [{index + 1}]
        </span>
        <span className="min-w-0 flex-1 truncate text-[11px] text-slate-300">
          {file || "知识片段"}
        </span>
        <span className="shrink-0 font-mono text-[9px] text-slate-500">
          {Number.isFinite(citation.score) ? citation.score.toFixed(3) : "-"}
        </span>
      </div>
      {header && (
        <p className="mt-1 truncate text-[9px] text-slate-500" title={header}>
          {header}
        </p>
      )}
      <p className="mt-2 max-h-44 overflow-y-auto whitespace-pre-wrap pr-1 text-[11px] leading-relaxed text-slate-400">
        {citation.content}
      </p>
      {images.length > 0 && (
        <div className="mt-2">
          <MediaGallery urls={images} />
        </div>
      )}
      <p className="mt-1.5 truncate font-mono text-[8px] text-slate-600" title={citation.chunk_id}>
        {citation.chunk_id}
      </p>
    </div>
  );
}

export default function Chat() {
  const { kbID } = useOutletContext<LayoutContext>();
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [workflows, setWorkflows] = useState<WorkflowDefinition[]>([]);
  const [workflowID, setWorkflowID] = useState("");
  const [workflowLocked, setWorkflowLocked] = useState(false);
  const [convTotal, setConvTotal] = useState(0);
  const [convLoading, setConvLoading] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [loading, setLoading] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [stageMessageId, setStageMessageId] = useState<string | null>(null);
  const [highlight, setHighlight] = useState<string | null>(null);
  const [activeMessageId, setActiveMessageId] = useState<string | null>(null);
  const [view, setView] = useState<ChatView>("chat");
  const [traces, setTraces] = useState<Record<string, RunTrace>>({});
  const [feedback, setFeedback] = useState<Record<string, number>>({});
  // Tracks which message is showing the "corrected answer" editor and which
  // messages already received a correction (upserts over the negative rating).
  const [correctingId, setCorrectingId] = useState<string | null>(null);
  const [correction, setCorrection] = useState("");
  const [corrected, setCorrected] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const refreshConversations = useCallback(async () => {
    try {
      // History is scoped to the active knowledge base so a conversation from
      // another corpus never shows up with mismatched citations.
      const res = await listConversations(20, 0, kbID);
      setConversations(res.conversations ?? []);
      setConvTotal(res.total ?? 0);
    } catch {
      // Listing is best-effort; chat errors are surfaced separately.
    }
  }, [kbID]);

  const loadMoreConversations = async () => {
    if (convLoading || conversations.length >= convTotal) return;
    setConvLoading(true);
    try {
      const res = await listConversations(20, conversations.length, kbID);
      setConversations((prev) => [...prev, ...(res.conversations ?? [])]);
      setConvTotal(res.total ?? convTotal);
    } catch {
      // Best-effort; keep the currently loaded page.
    } finally {
      setConvLoading(false);
    }
  };

  useEffect(() => {
    void refreshConversations();
  }, [refreshConversations]);

  // Published workflows users can pick for a conversation.
  useEffect(() => {
    if (!hasPermission("workflow:run")) return;
    let alive = true;
    listWorkflowDefinitions()
      .then((res) => {
        if (alive) {
          setWorkflows(
            res.definitions.filter(
              (item) => item.status === "published" && item.category === "chat",
            ),
          );
        }
      })
      .catch(() => alive && setWorkflows([]));
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "auto" });
  }, [messages, sending]);

  // Keep the right panel pointed at the newest assistant turn unless the user
  // explicitly selected an older one.
  const lastAssistantId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === "assistant") return messages[i].id;
    }
    return null;
  }, [messages]);

  useEffect(() => {
    if (activeMessageId && messages.some((m) => m.id === activeMessageId)) return;
    setActiveMessageId(lastAssistantId);
  }, [activeMessageId, lastAssistantId, messages]);

  const activeAssistant = useMemo(() => {
    const selected = messages.find((m) => m.id === activeMessageId);
    if (selected?.role === "assistant") return selected;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === "assistant") return messages[i];
    }
    return null;
  }, [messages, activeMessageId]);

  const resetStage = () => {
    setPhase("idle");
    setStageMessageId(null);
  };

  // Switching knowledge base starts a fresh thread so old citations never
  // appear to belong to the newly selected corpus.
  useEffect(() => {
    setActiveId(null);
    setMessages([]);
    setWorkflowID("");
    setWorkflowLocked(false);
    setCorrectingId(null);
    setCorrection("");
    setError(null);
    setActiveMessageId(null);
    setView("chat");
    setTraces({});
    resetStage();
  }, [kbID]);

  const focusSource = (msg: ChatMessage, index: number) => {
    setActiveMessageId(msg.id);
    setView("chat");
    const desktop = window.matchMedia("(min-width: 1024px)").matches;
    const anchor = desktop
      ? panelCitationAnchor(msg.id, index)
      : citationAnchor(msg.id, index);
    const el = document.getElementById(anchor);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      setHighlight(anchor);
      window.setTimeout(() => setHighlight((cur) => (cur === anchor ? null : cur)), 1800);
    }
    if (!msg.id.startsWith("local-") && !msg.id.startsWith(STREAMING_ID)) {
      void submitFeedback({
        trace_id: msg.trace_id,
        message_id: msg.id,
        conversation_id: activeId ?? undefined,
        name: "user.citation_click",
        value: 1,
        meta: { anchor },
      }).catch(() => {
        // Implicit signals are best-effort.
      });
    }
  };

  const feedbackBase = (msg: ChatMessage) => ({
    trace_id: msg.trace_id,
    message_id: msg.id,
    conversation_id: activeId ?? undefined,
    query: msg.query,
    answer: msg.content,
    cited_chunk_ids: msg.citations?.map((c) => c.chunk_id) ?? [],
    meta: msg.intent ? { intent: msg.intent } : undefined,
  });

  const rate = async (msg: ChatMessage, value: number) => {
    if (feedback[msg.id] === value) return;
    const prev = feedback[msg.id];
    setFeedback((cur) => ({ ...cur, [msg.id]: value }));
    try {
      await submitFeedback({ ...feedbackBase(msg), name: "user.rating", value });
    } catch (e) {
      setFeedback((cur) => {
        const next = { ...cur };
        if (prev === undefined) delete next[msg.id];
        else next[msg.id] = prev;
        return next;
      });
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const submitCorrection = async (msg: ChatMessage) => {
    const text = correction.trim();
    if (!text) {
      setCorrectingId(null);
      return;
    }
    try {
      // Same subject/name as the rating, so this upserts instead of adding a row.
      await submitFeedback({
        ...feedbackBase(msg),
        name: "user.rating",
        value: -1,
        corrected_answer: text,
      });
      setCorrected((cur) => ({ ...cur, [msg.id]: true }));
      setCorrectingId(null);
      setCorrection("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const openConversation = async (id: string) => {
    if (id === activeId) return;
    setActiveId(id);
    setCorrectingId(null);
    setCorrection("");
    setError(null);
    setActiveMessageId(null);
    setView("chat");
    resetStage();
    setLoading(true);
    try {
      const detail = await getConversation(id);
      // Enrich assistant turns with their question so feedback keeps the query
      // even when the rating is submitted from history.
      const enriched = detail.messages.map((m, i) => {
        if (m.role !== "assistant" || i === 0) return m;
        const prev = detail.messages[i - 1];
        return prev.role === "user" ? { ...m, query: prev.content } : m;
      });
      setMessages(enriched);
      setWorkflowID(detail.conversation.workflow_id ?? "");
      setWorkflowLocked(true);
    } catch (e) {
      setMessages([]);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  const newChat = () => {
    setActiveId(null);
    setMessages([]);
    setWorkflowID("");
    setWorkflowLocked(false);
    setCorrectingId(null);
    setCorrection("");
    setError(null);
    setActiveMessageId(null);
    setView("chat");
    setTraces({});
    resetStage();
  };

  const send = async () => {
    const text = input.trim();
    if (!text || sending) return;

    const streamId = `${STREAMING_ID}-${Date.now()}`;
    const userId = `local-${Date.now()}`;
    const now = new Date().toISOString();
    const traceStart = Date.now();
    setSending(true);
    setError(null);
    setPhase("intent");
    setStageMessageId(streamId);
    setInput("");
    setActiveMessageId(streamId);
    setTraces((prev) => ({
      ...prev,
      [streamId]: {
        startedAt: traceStart,
        steps: [
          {
            key: "intent",
            label: STAGE_LABELS.intent,
            status: "active",
            startedAt: traceStart,
          },
        ],
        tools: [],
      },
    }));
    setMessages((prev) => [
      ...prev,
      { id: userId, role: "user", content: text, created_at: now },
      {
        id: streamId,
        role: "assistant",
        content: "",
        citations: [],
        query: text,
        created_at: now,
      },
    ]);

    let answer = "";
    let intentLabel = "";
    let toolSeq = 0;
    let firstTokenAt: number | undefined;
    const patchTrace = (fn: (trace: RunTrace) => RunTrace) => {
      setTraces((prev) => {
        const trace = prev[streamId];
        if (!trace) return prev;
        return { ...prev, [streamId]: fn(trace) };
      });
    };

    try {
      await chatStream(text, activeId ?? undefined, {
        onIntent: (info) => {
          intentLabel = info.intent;
          setPhase(info.need_retrieval ? "retrieve" : "generate");
          patchTrace((trace) => {
            let next: RunTrace = { ...trace, intent: info };
            next = withStep(next, "intent", STAGE_LABELS.intent, {
              detail: `${INTENT_LABELS[info.intent] ?? info.intent} · 置信度 ${info.confidence.toFixed(2)}`,
            });
            if (!info.need_retrieval) {
              next = withStep(next, "retrieve", STAGE_LABELS.retrieve, {
                status: "skipped",
                detail: "意图判断无需检索",
              });
            }
            return next;
          });
        },
        onStage: (stage, status, count) => {
          if (stage === "retrieve" && status === "start") setPhase("retrieve");
          if (stage === "generate") setPhase("generate");
          patchTrace((trace) => {
            const label = STAGE_LABELS[stage] ?? stage;
            if (status === "start") {
              const existing = trace.steps.find((step) => step.key === stage);
              return withStep(trace, stage, label, {
                status: "active",
                startedAt: existing?.startedAt ?? Date.now(),
              });
            }
            if (status === "done") {
              const detail =
                stage === "retrieve" && typeof count === "number"
                  ? `召回 ${count} 条`
                  : trace.steps.find((step) => step.key === stage)?.detail;
              return withStep(trace, stage, label, {
                status: "done",
                endedAt: Date.now(),
                detail,
              });
            }
            if (status === "degraded") {
              return withStep(trace, stage, label, {
                status: "skipped",
                endedAt: Date.now(),
                detail: "不可用，已回退",
              });
            }
            return trace;
          });
        },
        onSources: (citations) => {
          setMessages((prev) =>
            prev.map((m) => (m.id === streamId ? { ...m, citations } : m)),
          );
        },
        onToken: (chunk) => {
          if (!firstTokenAt) {
            firstTokenAt = Date.now();
            patchTrace((trace) => ({ ...trace, firstTokenAt }));
          }
          answer += chunk;
          setMessages((prev) =>
            prev.map((m) => (m.id === streamId ? { ...m, content: answer } : m)),
          );
        },
        onToolCall: (event) => {
          toolSeq += 1;
          patchTrace((trace) => ({
            ...trace,
            tools: [
              ...trace.tools,
              {
                id: toolSeq,
                name: event.tool || "tool",
                args: event.args,
                status: "running",
                startedAt: Date.now(),
              },
            ],
          }));
        },
        onToolResult: (event) => {
          patchTrace((trace) => {
            const tools = [...trace.tools];
            for (let i = tools.length - 1; i >= 0; i -= 1) {
              if (tools[i].name === event.tool && tools[i].status === "running") {
                tools[i] = {
                  ...tools[i],
                  status: event.ok ? "ok" : "error",
                  result: previewValue(event.result),
                  endedAt: Date.now(),
                };
                break;
              }
            }
            return { ...trace, tools };
          });
        },
        onApproval: (tool, approvalId) => {
          patchTrace((trace) =>
            withStep(trace, "approval", STAGE_LABELS.approval, {
              status: "active",
              detail: `${tool}${approvalId ? ` · ${approvalId}` : ""}`,
            }),
          );
        },
        onDone: (res) => {
          const finished = Date.now();
          setActiveId(res.conversation_id);
          setMessages((prev) =>
            prev.map((m) =>
              m.id === streamId
                ? {
                    ...m,
                    id: res.message_id,
                    content: res.answer,
                    citations: res.citations,
                    trace_id: res.trace_id,
                    intent: intentLabel,
                    created_at: res.created_at,
                  }
                : m,
            ),
          );
          setStageMessageId(res.message_id);
          setPhase("done");
          setWorkflowLocked(true);
          setTraces((prev) => {
            const trace = prev[streamId];
            if (!trace) return prev;
            // Close any step still marked active; a finished run must never
            // leave an open-ended bar in the overview.
            const closed: RunTrace = {
              ...trace,
              steps: trace.steps.map((step) =>
                step.status === "active"
                  ? { ...step, status: "done", endedAt: step.endedAt ?? finished }
                  : step,
              ),
            };
            const generate = closed.steps.find((step) => step.key === "generate");
            const ttft =
              trace.firstTokenAt && generate?.startedAt
                ? trace.firstTokenAt - generate.startedAt
                : 0;
            const decode = trace.firstTokenAt ? finished - trace.firstTokenAt : 0;
            let next = withStep(closed, "generate", STAGE_LABELS.generate, {
              status: "done",
              endedAt: finished,
              detail:
                ttft > 0
                  ? `TTFT ${formatMs(ttft)} · 解码 ${formatMs(decode)}`
                  : generate?.detail,
            });
            next = withStep(next, "answer", STAGE_LABELS.answer, {
              status: "done",
              startedAt: finished,
              endedAt: finished,
            });
            next = { ...next, endedAt: finished, usage: res.usage };
            const copy = { ...prev };
            delete copy[streamId];
            return { ...copy, [res.message_id]: next };
          });
          setActiveMessageId((current) =>
            current === streamId ? res.message_id : current,
          );
          void refreshConversations();
        },
      }, kbID, workflowID);
    } catch (e) {
      setMessages((prev) => prev.filter((m) => m.id !== streamId));
      setTraces((prev) => {
        const copy = { ...prev };
        delete copy[streamId];
        return copy;
      });
      setInput(text);
      setStageMessageId(null);
      setPhase("idle");
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  };

  const liveLabel =
    phase === "intent" ? "识别意图…" : phase === "retrieve" ? "检索知识…" : "生成回答…";
  const citationCount = activeAssistant?.citations?.length ?? 0;

  return (
    <div className="flex h-[calc(100vh-7.5rem)] flex-col">
      <PageHeader
        title="智能问答"
        description="多轮 RAG 问答：右侧知识来源可跳转，运行轨迹按轮次回放"
        actions={
          <div className="flex rounded-lg border border-white/10 bg-ink-950 p-0.5 text-[10px]">
            <button
              type="button"
              onClick={() => setView("chat")}
              className={`rounded-md px-3 py-1.5 transition ${
                view === "chat"
                  ? "bg-accent/15 text-accent"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              对话
            </button>
            <button
              type="button"
              onClick={() => setView("trajectory")}
              className={`rounded-md px-3 py-1.5 transition ${
                view === "trajectory"
                  ? "bg-accent/15 text-accent"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              运行轨迹
            </button>
          </div>
        }
      />

      <div className="flex min-h-0 min-w-0 flex-1 gap-4">
        <aside className="panel flex w-60 shrink-0 flex-col p-3">
          <Button onClick={newChat} className="w-full">
            新对话
          </Button>
          <div className="mt-3 flex-1 space-y-1 overflow-auto">
            {conversations.length === 0 ? (
              <p className="px-1 py-3 text-[10px] text-slate-500">暂无历史会话</p>
            ) : (
              <>
                {conversations.map((conv) => (
                <button
                  key={conv.id}
                  type="button"
                  onClick={() => void openConversation(conv.id)}
                  className={`w-full rounded-lg px-2.5 py-2 text-left transition ${
                    conv.id === activeId
                      ? "bg-accent/10 text-accent"
                      : "text-slate-300 hover:bg-white/5"
                  }`}
                >
                  <p className="truncate text-xs">{conv.title}</p>
                  <p className="mt-0.5 text-[9px] text-slate-500">
                    {conv.message_count} 条消息
                  </p>
                </button>
                ))}
                {conversations.length < convTotal && (
                  <button
                    type="button"
                    onClick={() => void loadMoreConversations()}
                    disabled={convLoading}
                    className="w-full rounded-lg px-2 py-1.5 text-center text-[10px] text-slate-500 transition hover:bg-white/5 hover:text-slate-300 disabled:opacity-50"
                  >
                    {convLoading ? "加载中…" : `加载更多（${convTotal - conversations.length}）`}
                  </button>
                )}
              </>
            )}
          </div>
        </aside>

        {view === "chat" ? (
        <section className="panel flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 space-y-4 overflow-auto p-4">
            {loading ? (
              <div className="flex items-center gap-2 py-6 text-xs text-slate-500">
                <Spinner /> 加载会话…
              </div>
            ) : messages.length === 0 ? (
              <EmptyState
                title="开始提问"
                hint="例如：NexusFlow 的检索链路是如何工作的？回答中的 [n] 会在右侧定位到对应知识片段。"
              />
            ) : (
              messages.map((msg) => {
                const isAssistant = msg.role === "assistant";
                const showLive = isAssistant && msg.id === stageMessageId && sending;
                const citations = msg.citations ?? [];
                return (
                  <div
                    key={msg.id}
                    className={`flex ${isAssistant ? "justify-start" : "justify-end"}`}
                  >
                    <div
                      onClick={isAssistant ? () => setActiveMessageId(msg.id) : undefined}
                      className={`max-w-[82%] rounded-xl px-3.5 py-2.5 text-xs leading-relaxed ${
                        isAssistant
                          ? "cursor-pointer border border-white/5 bg-white/[0.03] text-slate-200"
                          : "bg-accent/15 text-slate-100"
                      }`}
                    >
                      {showLive && (
                        <div className="mb-2 flex items-center gap-1.5 border-b border-white/5 pb-2 text-[9px] text-slate-500">
                          <Spinner className="h-2.5 w-2.5" />
                          {liveLabel}
                        </div>
                      )}

                      {isAssistant ? (
                        <div className="whitespace-pre-wrap">
                          {renderInlineCitations(msg.content, msg.citations, (index) =>
                            focusSource(msg, index),
                          )}
                          {showLive && !msg.content && (
                            <span className="text-slate-500">正在生成…</span>
                          )}
                        </div>
                      ) : (
                        <div className="whitespace-pre-wrap">{msg.content}</div>
                      )}

                      {isAssistant && citations.length > 0 && (
                        <div className="mt-2.5 space-y-1 border-t border-white/5 pt-2 lg:hidden">
                          <p className="text-[9px] uppercase tracking-wider text-slate-500">
                            检索到的知识 · {citations.length} 条
                          </p>
                          {citations.map((citation, index) => {
                            const anchor = citationAnchor(msg.id, index);
                            return (
                              <SourceCard
                                key={`${citation.chunk_id}-${index}`}
                                index={index}
                                citation={citation}
                                active={highlight === anchor}
                                anchorId={anchor}
                                onSelect={() => {
                                  setActiveMessageId(msg.id);
                                  setHighlight(anchor);
                                }}
                              />
                            );
                          })}
                        </div>
                      )}

                      {isAssistant && !sending && msg.content && !msg.id.startsWith(STREAMING_ID) && (
                        <>
                          <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-white/5 pt-2">
                            {citations.length > 0 && (
                              <button
                                type="button"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  setActiveMessageId(msg.id);
                                  setView("chat");
                                }}
                                className="rounded-full border border-white/10 px-2 py-0.5 text-[9px] text-slate-400 transition hover:border-accent/40 hover:text-accent"
                              >
                                来源 {citations.length}
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                setActiveMessageId(msg.id);
                                setView("trajectory");
                              }}
                              className="rounded-full border border-white/10 px-2 py-0.5 text-[9px] text-slate-400 transition hover:border-accent/40 hover:text-accent"
                            >
                              运行轨迹
                            </button>
                            <span className="text-[9px] text-slate-600">·</span>
                            <span className="text-[9px] text-slate-500">这个回答：</span>
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                setCorrectingId(null);
                                void rate(msg, 1);
                              }}
                              className={`rounded-full border px-2 py-0.5 text-[9px] transition ${
                                feedback[msg.id] === 1
                                  ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                                  : "border-white/10 text-slate-400 hover:bg-white/5"
                              }`}
                            >
                              有帮助
                            </button>
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                void rate(msg, -1);
                                setCorrection("");
                                setCorrectingId(msg.id);
                              }}
                              className={`rounded-full border px-2 py-0.5 text-[9px] transition ${
                                feedback[msg.id] === -1
                                  ? "border-rose-500/40 bg-rose-500/10 text-rose-300"
                                  : "border-white/10 text-slate-400 hover:bg-white/5"
                              }`}
                            >
                              没帮助
                            </button>
                            {feedback[msg.id] !== undefined && (
                              <span className="text-[9px] text-slate-500">已记录</span>
                            )}
                            {corrected[msg.id] && (
                              <span className="text-[9px] text-emerald-400/70">已提交纠正</span>
                            )}
                          </div>
                          {correctingId === msg.id && (
                            <div
                              className="mt-2 rounded-lg border border-white/10 bg-white/[0.02] p-2"
                              onClick={(event) => event.stopPropagation()}
                            >
                              <textarea
                                value={correction}
                                onChange={(e) => setCorrection(e.target.value)}
                                rows={2}
                                autoFocus
                                placeholder="可选：填写你认为正确的答案，帮助改进检索与生成"
                                className="w-full resize-none rounded-md border border-white/10 bg-transparent px-2 py-1 text-[11px] text-slate-200 placeholder:text-slate-600 focus:border-sky-500/40 focus:outline-none"
                              />
                              <div className="mt-1 flex items-center justify-end gap-2">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setCorrectingId(null);
                                    setCorrection("");
                                  }}
                                  className="rounded-full border border-white/10 px-2 py-0.5 text-[9px] text-slate-400 hover:bg-white/5"
                                >
                                  跳过
                                </button>
                                <button
                                  type="button"
                                  disabled={!correction.trim()}
                                  onClick={() => void submitCorrection(msg)}
                                  className="rounded-full border border-sky-500/40 bg-sky-500/10 px-2 py-0.5 text-[9px] text-sky-300 transition hover:bg-sky-500/20 disabled:opacity-40"
                                >
                                  提交纠正
                                </button>
                              </div>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                );
              })
            )}
            {sending && (
              <div className="flex items-center gap-2 text-[10px] text-slate-500">
                <Spinner className="h-3 w-3" /> 正在检索并生成回答…
              </div>
            )}
            <div ref={bottomRef} />
          </div>

          {error && <div className="px-4 pb-2 text-xs text-rose-300">请求失败：{error}</div>}

          <div className="border-t border-white/5 px-3 pt-2.5">
              <div className="flex flex-wrap items-center gap-2 text-[10px] text-slate-500">
                <span>执行方式</span>
                {workflowID === "" && (
                  <span className="rounded-full border border-accent/30 bg-accent/10 px-1.5 py-0.5 text-[8px] text-accent">
                    自动
                  </span>
                )}
                <Select
                  value={workflowID}
                  onChange={setWorkflowID}
                  disabled={workflowLocked || sending}
                  className="max-w-72"
                  options={[
                    { value: "", label: "自动（按问题判断节点与工具）" },
                    ...workflows.map((definition) => ({
                      value: definition.id,
                      label: `手动编排 · ${definition.name} v${definition.version}`,
                    })),
                    ...(workflowID && !workflows.some((item) => item.id === workflowID)
                      ? [{ value: workflowID, label: "已选工作流（不可用或未发布）" }]
                      : []),
                  ]}
                />
                <span>
                  {workflowLocked
                    ? "已固定到本会话；新建对话可更换"
                    : workflowID === ""
                      ? "先判断意图，再按需检索、调用工具或 SubAgent"
                      : "发送后固定到本会话"}
                </span>
              </div>
          </div>
          <div className="flex items-end gap-2 px-3 pb-3 pt-2">
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void send();
                }
              }}
              rows={2}
              placeholder="输入问题，Enter 发送，Shift+Enter 换行"
              className="flex-1 resize-none rounded-lg border border-white/10 bg-ink-950 px-3 py-2 text-xs text-slate-200 outline-none focus:border-accent/40"
            />
            <Button onClick={() => void send()} disabled={sending || !input.trim()}>
              {sending ? <Spinner /> : "发送"}
            </Button>
          </div>
        </section>
        ) : (
          <section className="panel flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            <TrajectoryView
              messages={messages}
              traces={traces}
              focusMessageId={activeMessageId}
              sending={sending}
            />
          </section>
        )}

        {view === "chat" && (
          <aside className="panel hidden w-80 shrink-0 flex-col lg:flex xl:w-[22rem]">
            <div className="flex items-center justify-between border-b border-white/5 px-3 py-2">
              <span className="text-[11px] text-slate-200">
                知识来源
                <span className="ml-1 text-[9px] text-slate-500">{citationCount}</span>
              </span>
              <span className="font-mono text-[8px] text-slate-600">
                {activeAssistant && !activeAssistant.id.startsWith(STREAMING_ID)
                  ? activeAssistant.id.slice(0, 8)
                  : ""}
              </span>
            </div>

            <div className="min-h-0 flex-1 overflow-auto p-3">
              {!activeAssistant ? (
                <p className="py-10 text-center text-[10px] text-slate-500">
                  提问后，这里会展示该回答引用的知识片段。
                </p>
              ) : citationCount === 0 ? (
                <p className="py-10 text-center text-[10px] text-slate-500">
                  当前回答没有引用知识片段。
                </p>
              ) : (
                <div className="space-y-2">
                  {activeAssistant.citations?.map((citation, index) => {
                    const anchor = panelCitationAnchor(activeAssistant.id, index);
                    return (
                      <SourceCard
                        key={`${citation.chunk_id}-${index}`}
                        index={index}
                        citation={citation}
                        active={highlight === anchor}
                        anchorId={anchor}
                        onSelect={() => {
                          setActiveMessageId(activeAssistant.id);
                          setHighlight(anchor);
                          window.setTimeout(
                            () => setHighlight((cur) => (cur === anchor ? null : cur)),
                            1800,
                          );
                        }}
                      />
                    );
                  })}
                </div>
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
