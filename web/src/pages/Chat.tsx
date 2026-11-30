import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { useOutletContext } from "react-router-dom";
import {
  chatStream,
  forkConversation,
  getConversation,
  hasPermission,
  listConversations,
  listKnowledgeBases,
  listWorkflowDefinitions,
  submitFeedback,
  truncateConversation,
} from "../api/client";
import type { LayoutContext } from "../components/Layout";
import type {
  ChatMessage,
  Citation,
  ConversationDetail,
  ConversationSummary,
  SubAgentRun,
  WorkflowDefinition,
} from "../types";
import MediaGallery, { parseImageUrls } from "../components/MediaGallery";
import ContextStats from "../components/ContextStats";
import TrajectoryView from "../components/TrajectoryView";
import {
  INTENT_LABELS,
  STAGE_LABELS,
  formatMs,
  previewValue,
  reconstructedTrace,
  withStep,
  traceFromMessage,
  type RunTrace,
} from "../components/trajectory";
import { Button, EmptyState, PageHeader, Select, Spinner } from "../components/ui";

type Phase = "idle" | "intent" | "retrieve" | "generate" | "done";
const STREAMING_ID = "__streaming__";

function citationAnchor(messageId: string, index: number): string {
  return `cite-${messageId}-${index}`;
}

function panelCitationAnchor(messageId: string, index: number): string {
  return `panel-cite-${messageId}-${index}`;
}

/** 1.2k 风格的紧凑 token 数，供底部状态条使用。 */
function compactTokenCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

function subagentStatusLabel(status: string): string {
  switch (status) {
    case "running":
      return "进行中";
    case "degraded":
      return "已回退";
    case "error":
      return "失败";
    default:
      return "已完成";
  }
}

function IconSubAgent({ className = "h-3 w-3" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      className={className}
    >
      <circle cx="12" cy="5" r="2" />
      <circle cx="6" cy="19" r="2" />
      <circle cx="18" cy="19" r="2" />
      <path d="M12 7v4M12 11H6v6M12 11h6v6" strokeLinecap="round" />
    </svg>
  );
}

function IconTrace({ className = "h-3 w-3" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      className={className}
    >
      <path d="M4 7h16M4 12h10M4 17h6" strokeLinecap="round" />
    </svg>
  );
}

function IconStats({ className = "h-3 w-3" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      className={className}
    >
      <path d="M5 19V9M12 19V5M19 19v-7" strokeLinecap="round" />
    </svg>
  );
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
  const [defaultChatWF, setDefaultChatWF] = useState("");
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
  // 运行轨迹作为对话区底部面板，上下文统计作为右侧可切换的侧栏标签。
  const [trajectoryOpen, setTrajectoryOpen] = useState(false);
  const [rightTab, setRightTab] = useState<"sources" | "context">("sources");
  // 窄屏下右侧栏按需浮出。宽屏（xl）常驻，无需此开关。
  const [panelOpen, setPanelOpen] = useState(false);
  // 轨迹坞高度：null 用默认 30vh，拖拽后为像素值，expanded 时占满剩余空间。
  const [dockHeight, setDockHeight] = useState<number | null>(null);
  const [dockExpanded, setDockExpanded] = useState(false);
  const dockRef = useRef<HTMLElement | null>(null);

  const dockStyle: CSSProperties | undefined = dockExpanded
    ? undefined
    : dockHeight
      ? { height: dockHeight }
      : { height: "30vh", minHeight: 190, maxHeight: 360 };

  const startDockResize = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    const element = dockRef.current;
    if (!element) return;
    const startY = event.clientY;
    const startHeight = element.getBoundingClientRect().height;
    setDockExpanded(false);
    const move = (moveEvent: MouseEvent) => {
      const next = startHeight + (startY - moveEvent.clientY);
      setDockHeight(
        Math.min(Math.max(next, 150), Math.round(window.innerHeight * 0.8)),
      );
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };
  const [traces, setTraces] = useState<Record<string, RunTrace>>({});
  // SubAgent lineage per assistant message, restored from history or streamed
  // live; drives the header catalog and the per-message entry point.
  const [subagents, setSubagents] = useState<Record<string, SubAgentRun[]>>({});
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [feedback, setFeedback] = useState<Record<string, number>>({});
  // Tracks which message is showing the "corrected answer" editor and which
  // messages already received a correction (upserts over the negative rating).
  const [correctingId, setCorrectingId] = useState<string | null>(null);
  const [correction, setCorrection] = useState("");
  const [corrected, setCorrected] = useState<Record<string, boolean>>({});
  // 回退是破坏性操作，需要点两次确认（4 秒内有效）。
  const [confirmRewind, setConfirmRewind] = useState<string | null>(null);
  // 重新问答方式选择：新建对话重问 / 覆盖本次对话。
  const [reaskFor, setReaskFor] = useState<ChatMessage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!confirmRewind) return;
    const timer = window.setTimeout(() => setConfirmRewind(null), 4000);
    return () => window.clearTimeout(timer);
  }, [confirmRewind]);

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
    let alive = true;
    listKnowledgeBases()
      .then((res) => {
        if (!alive) return;
        const kb = res.knowledge_bases.find((item) => item.id === kbID);
        setDefaultChatWF(kb?.default_chat_workflow_id ?? "");
      })
      .catch(() => alive && setDefaultChatWF(""));
    return () => {
      alive = false;
    };
  }, [kbID]);

  // 新会话未手动选择时，默认选中知识库绑定且仍已发布的问答工作流。
  useEffect(() => {
    if (activeId || workflowLocked || !defaultChatWF) return;
    if (!workflows.some((definition) => definition.id === defaultChatWF)) return;
    setWorkflowID(defaultChatWF);
  }, [activeId, workflowLocked, defaultChatWF, workflows]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "auto" });
  }, [messages, sending, trajectoryOpen]);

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

  // Flat catalog across the conversation, oldest first.
  const subagentList = useMemo(() => {
    const list = Object.entries(subagents).flatMap(([messageId, runs]) =>
      runs.map((run) => ({ ...run, message_id: run.message_id || messageId })),
    );
    list.sort((a, b) => (a.started_at || "").localeCompare(b.started_at || ""));
    return list;
  }, [subagents]);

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
    setTrajectoryOpen(false);
    setTraces({});
    setSubagents({});
    setCatalogOpen(false);
    resetStage();
  }, [kbID]);

  const focusSource = (msg: ChatMessage, index: number) => {
    setActiveMessageId(msg.id);
    setRightTab("sources");
    setPanelOpen(true);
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

  /** 用会话详情同步本地消息、子 Agent、轨迹缓存与工作流绑定。 */
  const applyDetail = useCallback((detail: ConversationDetail) => {
    // Enrich assistant turns with their question so feedback keeps the query
    // even when the rating is submitted from history.
    const enriched = detail.messages.map((m, i) => {
      if (m.role !== "assistant" || i === 0) return m;
      const prev = detail.messages[i - 1];
      return prev.role === "user" ? { ...m, query: prev.content } : m;
    });
    setMessages(enriched);
    const grouped: Record<string, SubAgentRun[]> = {};
    for (const run of detail.subagents ?? []) {
      if (!run.message_id) continue;
      (grouped[run.message_id] ??= []).push(run);
    }
    setSubagents(grouped);
    setWorkflowID(detail.conversation.workflow_id ?? "");
    setWorkflowLocked(true);
    // 用服务端持久化的 trace_events 还原历史运行轨迹。
    const restored: Record<string, RunTrace> = {};
    for (const message of enriched) {
      if (message.role !== "assistant") continue;
      const trace = traceFromMessage(message);
      if (trace) restored[message.id] = trace;
    }
    // 回退后同步丢弃已删除消息的客户端轨迹缓存。
    const keep = new Set(enriched.map((m) => m.id));
    setTraces((prev) => ({
      ...Object.fromEntries(Object.entries(prev).filter(([id]) => keep.has(id))),
      ...restored,
    }));
  }, []);

  const openConversation = async (id: string) => {
    if (id === activeId) return;
    setActiveId(id);
    setCorrectingId(null);
    setCorrection("");
    setError(null);
    setActiveMessageId(null);
    setTrajectoryOpen(false);
    setCatalogOpen(false);
    setConfirmRewind(null);
    resetStage();
    setLoading(true);
    try {
      applyDetail(await getConversation(id));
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
    setTrajectoryOpen(false);
    setTraces({});
    setSubagents({});
    setCatalogOpen(false);
    setConfirmRewind(null);
    resetStage();
  };

  /** 发送一条提问；重新问答时可直接复用同一段文本。 */
  const submit = async (text: string, conversationId?: string) => {
    if (!text || sending) return;

    const streamId = `${STREAMING_ID}-${Date.now()}`;
    const userId = `local-${Date.now()}`;
    const now = new Date().toISOString();
    const traceStart = Date.now();
    setSending(true);
    setError(null);
    setPhase("intent");
    setStageMessageId(streamId);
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
    // Buffered until done, when the server assigns the assistant message id.
    const pendingSubagents: SubAgentRun[] = [];
    const patchTrace = (fn: (trace: RunTrace) => RunTrace) => {
      setTraces((prev) => {
        const trace = prev[streamId];
        if (!trace) return prev;
        return { ...prev, [streamId]: fn(trace) };
      });
    };

    try {
      await chatStream(text, conversationId ?? activeId ?? undefined, {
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
        onStage: (stage, status, count, detail) => {
          if (stage === "retrieve" && status === "start") setPhase("retrieve");
          if (stage === "generate") setPhase("generate");
          patchTrace((trace) => {
            const label = STAGE_LABELS[stage] ?? stage;
            const stageDetail =
              stage === "skill" && detail
                ? `SubAgent · ${detail}`
                : stage === "reasoning" && detail
                  ? detail
                  : undefined;
            if (status === "start") {
              const existing = trace.steps.find((step) => step.key === stage);
              return withStep(trace, stage, label, {
                status: "active",
                startedAt: existing?.startedAt ?? Date.now(),
                detail: stageDetail ?? existing?.detail,
              });
            }
            if (status === "done") {
              const detailText =
                stage === "retrieve" && typeof count === "number"
                  ? `召回 ${count} 条`
                  : stageDetail ?? trace.steps.find((step) => step.key === stage)?.detail;
              return withStep(trace, stage, label, {
                status: "done",
                endedAt: Date.now(),
                detail: detailText,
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
        onSubagent: (run) => {
          pendingSubagents.push(run);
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
                    blocked: res.blocked,
                    created_at: res.created_at,
                  }
                : m,
            ),
          );
          if (pendingSubagents.length > 0) {
            setSubagents((prev) => ({
              ...prev,
              [res.message_id]: [
                ...(prev[res.message_id] ?? []),
                ...pendingSubagents,
              ],
            }));
          }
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
          // 用服务端详情替换本地临时消息 id，保证「重新问答 / 回退」可用。
          void getConversation(res.conversation_id)
            .then((detail) => applyDetail(detail))
            .catch(() => undefined);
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

  /** 输入框发送入口：清空草稿后复用 submit。 */
  const send = () => {
    const text = input.trim();
    if (!text || sending) return;
    setInput("");
    void submit(text);
  };

  /** 新建对话重问：先把本轮之前的上下文 fork 到新会话，再重新生成。 */
  const reaskInNewChat = async (question: ChatMessage) => {
    if (!activeId || sending) return;
    setActiveMessageId(null);
    try {
      const detail = await forkConversation(activeId, question.id);
      const forkedId = detail.conversation.id;
      setActiveId(forkedId);
      applyDetail(detail);
      resetStage();
      void refreshConversations();
      await submit(question.content, forkedId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  /** 从本轮重新问答：回退本轮及之后的记录，再用同一个问题重新生成。 */
  const reaskTurn = async (question: ChatMessage) => {
    if (!activeId || sending) return;
    setActiveMessageId(null);
    try {
      applyDetail(await truncateConversation(activeId, question.id));
      resetStage();
      await submit(question.content);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  /** 回退本轮对话及产物：删除本轮及之后的消息与子 Agent 记录，问题放回输入框。 */
  const rollbackTurn = async (question: ChatMessage) => {
    if (!activeId || sending) return;
    setActiveMessageId(null);
    try {
      applyDetail(await truncateConversation(activeId, question.id));
      resetStage();
      setInput(question.content);
      void refreshConversations();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const liveLabel =
    phase === "intent" ? "识别意图…" : phase === "retrieve" ? "检索知识…" : "生成回答…";
  const citationCount = activeAssistant?.citations?.length ?? 0;

  /** 打开底部轨迹坞，并让「轨迹」成为唯一激活的视图标签。 */
  const openTrajectory = (messageId?: string) => {
    if (messageId) setActiveMessageId(messageId);
    setTrajectoryOpen(true);
    setRightTab("sources");
    setPanelOpen(false);
  };

  // 输入框下方的会话状态条：轮次/步骤/token/耗时，随时可见。
  const sessionStats = useMemo(() => {
    const assistants = messages.filter((message) => message.role === "assistant");
    const users = messages.filter((message) => message.role === "user");
    let steps = 0;
    let tokens = 0;
    let latest = 0;
    let modelMs = 0;
    for (const message of assistants) {
      const trace = traces[message.id];
      // 历史会话没有流式 trace，用重建结果保证与统计侧栏口径一致。
      steps += trace?.steps.length ?? reconstructedTrace(message).steps.length;
      const usage = trace?.usage ?? message.usage;
      if (usage?.total_tokens) {
        tokens += usage.total_tokens;
        latest = usage.total_tokens;
      }
      if (trace?.startedAt && trace.endedAt) modelMs += trace.endedAt - trace.startedAt;
    }
    return {
      turns: users.length,
      steps,
      tokens,
      latest,
      modelMs,
      subagents: subagentList.length,
    };
  }, [messages, traces, subagentList]);

  return (
    <div className="flex h-[calc(100vh-7.5rem)] flex-col">
      <PageHeader
        title="智能问答"
        description="多轮 RAG 问答：右侧知识来源可跳转，运行轨迹按轮次回放"
        actions={
          <div className="flex items-center gap-2">
            {subagentList.length > 0 && (
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setCatalogOpen((value) => !value)}
                  aria-expanded={catalogOpen}
                  title="查看本会话所有子 Agent 调用"
                  className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-[10px] transition ${
                    catalogOpen
                      ? "border-violet-400/40 bg-violet-500/15 text-violet-200"
                      : "border-white/10 bg-ink-950 text-slate-300 hover:border-violet-400/30 hover:text-violet-200"
                  }`}
                >
                  <IconSubAgent />
                  子 Agent {subagentList.length}
                </button>
                {catalogOpen && (
                  <div className="absolute right-0 top-full z-30 mt-1 w-80 rounded-lg border border-white/10 bg-ink-950/95 p-1 shadow-2xl shadow-black/50 backdrop-blur">
                    <div className="flex items-center justify-between px-2 py-1">
                      <span className="text-[9px] uppercase tracking-[0.12em] text-slate-600">
                        子 Agent 目录
                      </span>
                      <button
                        type="button"
                        onClick={() => setCatalogOpen(false)}
                        aria-label="关闭子 Agent 目录"
                        className="rounded px-1 text-[11px] text-slate-500 transition hover:bg-white/5 hover:text-slate-300"
                      >
                        ×
                      </button>
                    </div>
                    <div className="max-h-72 overflow-auto">
                      {subagentList.map((run) => {
                        const dot =
                          run.status === "running"
                            ? "bg-accent animate-pulse"
                            : run.status === "error"
                              ? "bg-rose-400"
                              : run.status === "degraded"
                                ? "bg-amber-400"
                                : "bg-emerald-400";
                        return (
                          <button
                            key={run.id}
                            type="button"
                            onClick={() => {
                              openTrajectory(run.message_id);
                              setCatalogOpen(false);
                            }}
                            className="flex w-full items-start gap-2 rounded px-2 py-1.5 text-left transition hover:bg-white/5"
                          >
                            <span className={`mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full ${dot}`} />
                            <span className="min-w-0 flex-1">
                              <span className="flex items-center gap-1.5">
                                <span className="min-w-0 truncate text-[11px] text-slate-200">
                                  {run.agent || run.skill}
                                </span>
                                <span className="shrink-0 rounded border border-violet-400/30 bg-violet-500/10 px-1 text-[8px] text-violet-300">
                                  子 Agent
                                </span>
                                {run.status !== "done" && (
                                  <span className="shrink-0 rounded bg-white/5 px-1 text-[8px] text-slate-400">
                                    {subagentStatusLabel(run.status)}
                                  </span>
                                )}
                              </span>
                              <span className="mt-0.5 flex items-center gap-2 text-[9px] text-slate-500">
                                <span className="min-w-0 truncate font-mono">{run.skill}</span>
                                {run.duration_ms > 0 && (
                                  <span className="shrink-0">{formatMs(run.duration_ms)}</span>
                                )}
                                {run.total_tokens > 0 && (
                                  <span className="shrink-0 font-mono">
                                    {run.total_tokens} tok
                                  </span>
                                )}
                              </span>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}
            <div className="flex rounded-lg border border-white/10 bg-ink-950 p-0.5 text-[10px]">
              {(
                [
                  { key: "chat", label: "对话", icon: null },
                  { key: "trajectory", label: "轨迹", icon: <IconTrace /> },
                  { key: "context", label: "上下文", icon: <IconStats /> },
                ] as const
              ).map((tab) => {
                const active =
                  tab.key === "trajectory"
                    ? trajectoryOpen
                    : tab.key === "context"
                      ? rightTab === "context"
                      : !trajectoryOpen && rightTab !== "context";
                return (
                  <button
                    key={tab.key}
                    type="button"
                    onClick={() => {
                      if (tab.key === "chat") {
                        setTrajectoryOpen(false);
                        setRightTab("sources");
                      } else if (tab.key === "trajectory") {
                        setTrajectoryOpen(true);
                        setRightTab("sources");
                        setPanelOpen(false);
                      } else {
                        setRightTab("context");
                        setPanelOpen(true);
                        setTrajectoryOpen(false);
                      }
                    }}
                    aria-pressed={active}
                    className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 transition ${
                      active
                        ? "bg-white/10 text-slate-100"
                        : "text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    {tab.icon}
                    {tab.label}
                  </button>
                );
              })}
            </div>
          </div>
        }
      />

      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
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
                    className={`group flex ${isAssistant ? "justify-start" : "justify-end"}`}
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
                        msg.blocked ? (
                          <div className="rounded-lg border border-amber-500/20 bg-amber-500/5 p-3 text-[11px] text-amber-200">
                            <p className="font-medium">该内容不符合平台内容规范</p>
                            <p className="mt-1 text-amber-200/70">
                              已拦截本次回答，请调整问题后重试。
                            </p>
                          </div>
                        ) : (
                          <div className="whitespace-pre-wrap">
                            {renderInlineCitations(msg.content, msg.citations, (index) =>
                              focusSource(msg, index),
                            )}
                            {showLive && !msg.content && (
                              <span className="text-slate-500">正在生成…</span>
                            )}
                          </div>
                        )
                      ) : (
                        <div className="whitespace-pre-wrap">{msg.content}</div>
                      )}

                      {!isAssistant &&
                        activeId &&
                        !sending &&
                        !msg.id.startsWith("local-") &&
                        !msg.id.startsWith(STREAMING_ID) && (
                          <div className="mt-1.5 flex items-center justify-end gap-1.5 border-t border-white/10 pt-1.5 opacity-0 transition focus-within:opacity-100 group-hover:opacity-100">
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                setReaskFor(msg);
                              }}
                              title="选择在新对话或当前对话中重新回答本轮"
                              className="rounded-full border border-white/15 px-2 py-0.5 text-[9px] text-slate-300 transition hover:border-accent/50 hover:text-accent"
                            >
                              从本轮重新问答
                            </button>
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                if (confirmRewind === msg.id) {
                                  setConfirmRewind(null);
                                  void rollbackTurn(msg);
                                  return;
                                }
                                setConfirmRewind(msg.id);
                              }}
                              title="删除本轮及之后的对话、回答与子 Agent 产物（需再次点击确认）"
                              className={`rounded-full border px-2 py-0.5 text-[9px] transition ${
                                confirmRewind === msg.id
                                  ? "border-rose-400/60 bg-rose-500/10 text-rose-300"
                                  : "border-white/15 text-slate-300 hover:border-rose-400/50 hover:text-rose-300"
                              }`}
                            >
                              {confirmRewind === msg.id ? "确认回退？" : "回退本轮"}
                            </button>
                          </div>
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
                                  setRightTab("sources");
                                  setPanelOpen(true);
                                }}
                                className="rounded-full border border-white/10 px-2 py-0.5 text-[9px] text-slate-400 transition hover:border-accent/40 hover:text-accent"
                              >
                                来源 {citations.length}
                              </button>
                            )}
                            {(subagents[msg.id]?.length ?? 0) > 0 && (
                              <button
                                type="button"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  openTrajectory(msg.id);
                                }}
                                className="inline-flex items-center gap-1 rounded-full border border-violet-400/30 bg-violet-500/10 px-2 py-0.5 text-[9px] text-violet-200 transition hover:bg-violet-500/20"
                              >
                                <IconSubAgent className="h-2.5 w-2.5" />
                                子 Agent {subagents[msg.id].length}
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation();
                                openTrajectory(msg.id);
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
                      label: `手动编排 · ${definition.name} v${definition.version}${
                        definition.id === defaultChatWF ? "（知识库默认）" : ""
                      }`,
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
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-white/5 px-3 py-1.5 text-[9px] text-slate-500">
            <span className="font-mono">
              {sessionStats.turns} 轮 · {sessionStats.steps} 步
            </span>
            {sessionStats.tokens > 0 && (
              <span className="font-mono">
                累计 {compactTokenCount(sessionStats.tokens)} tok
              </span>
            )}
            {sessionStats.latest > 0 && (
              <span className="font-mono">
                本次 {compactTokenCount(sessionStats.latest)} tok
              </span>
            )}
            {sessionStats.subagents > 0 && <span>子 Agent {sessionStats.subagents}</span>}
            {sessionStats.modelMs > 0 && <span>模型 {formatMs(sessionStats.modelMs)}</span>}
            <button
              type="button"
              onClick={() => {
                setRightTab("context");
                setPanelOpen(true);
                setTrajectoryOpen(false);
              }}
              className="ml-auto rounded px-1 text-[9px] text-slate-500 transition hover:bg-white/5 hover:text-accent"
            >
              上下文统计 ↗
            </button>
          </div>
        </section>

        <aside
          className={`panel inset-y-0 right-0 z-20 w-[min(92%,360px)] shrink-0 flex-col shadow-2xl shadow-black/40 xl:static xl:z-auto xl:flex xl:w-80 xl:shadow-none 2xl:w-[22rem] ${
            panelOpen ? "absolute flex" : "hidden xl:flex"
          }`}
        >
          <div className="flex shrink-0 items-center gap-1 border-b border-white/5 px-2 py-1.5">
            <button
              type="button"
              onClick={() => setRightTab("sources")}
              className={`rounded-md px-2 py-1 text-[10px] transition ${
                rightTab === "sources"
                  ? "bg-white/10 text-slate-100"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              知识来源
              <span className="ml-1 text-[9px] text-slate-500">{citationCount}</span>
            </button>
            <button
              type="button"
              onClick={() => setRightTab("context")}
              className={`rounded-md px-2 py-1 text-[10px] transition ${
                rightTab === "context"
                  ? "bg-white/10 text-slate-100"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              上下文统计
            </button>
            <button
              type="button"
              onClick={() => {
                setPanelOpen(false);
                setRightTab("sources");
              }}
              aria-label="关闭上下文统计"
              className="ml-auto rounded p-1 text-slate-500 transition hover:bg-white/5 hover:text-slate-300"
            >
              ×
            </button>
          </div>

          {rightTab === "sources" ? (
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
          ) : (
            <div className="dsh-shell min-h-0 flex-1 overflow-hidden">
              <ContextStats messages={messages} traces={traces} subagents={subagentList} />
            </div>
          )}
        </aside>
        </div>

        {trajectoryOpen && (
          <section
            ref={dockRef}
            style={dockStyle}
            className={`panel dsh-shell relative flex min-h-[150px] flex-col overflow-hidden ${
              dockExpanded ? "flex-[4_1_0%]" : "shrink-0"
            }`}
          >
            {/* 拖拽上沿调整高度；双击恢复默认。 */}
            <div
              onMouseDown={startDockResize}
              onDoubleClick={() => {
                setDockHeight(null);
                setDockExpanded(false);
              }}
              role="separator"
              aria-label="调整运行轨迹高度"
              className="group absolute inset-x-0 top-0 z-30 h-2 cursor-row-resize"
            >
              <span className="mx-auto mt-0.5 block h-0.5 w-10 rounded-full bg-white/10 transition group-hover:bg-accent/60" />
            </div>
            <TrajectoryView
              embedded
              messages={messages}
              traces={traces}
              subagents={subagentList}
              focusMessageId={activeMessageId}
              sending={sending}
              expanded={dockExpanded}
              onToggleExpand={() => setDockExpanded((value) => !value)}
              onClose={() => setTrajectoryOpen(false)}
            />
          </section>
        )}

        {reaskFor && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
            onClick={() => setReaskFor(null)}
            role="presentation"
          >
            <div
              className="w-[min(92vw,400px)] rounded-2xl border border-white/10 bg-ink-900 p-4 shadow-2xl"
              onClick={(event) => event.stopPropagation()}
              role="dialog"
              aria-label="选择重新回答方式"
            >
              <p className="text-sm font-medium text-slate-100">重新回答本轮问题</p>
              <p className="mt-1 text-[11px] leading-relaxed text-slate-500">
                可以带着本轮之前的上下文开一个新对话重问，也可以直接覆盖当前对话。
              </p>
              <div className="mt-3 space-y-2">
                <button
                  type="button"
                  onClick={() => {
                    const question = reaskFor;
                    setReaskFor(null);
                    void reaskInNewChat(question);
                  }}
                  className="w-full rounded-lg border border-accent/30 bg-accent/10 px-3 py-2 text-left transition hover:bg-accent/15"
                >
                  <span className="block text-[12px] text-slate-100">新建对话重问</span>
                  <span className="mt-0.5 block text-[9px] text-slate-500">
                    复制本轮之前的上下文到新会话，原对话保持不变
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const question = reaskFor;
                    setReaskFor(null);
                    void reaskTurn(question);
                  }}
                  className="w-full rounded-lg border border-rose-400/30 bg-rose-500/10 px-3 py-2 text-left transition hover:bg-rose-500/15"
                >
                  <span className="block text-[12px] text-slate-100">覆盖本次对话</span>
                  <span className="mt-0.5 block text-[9px] text-slate-500">
                    删除本轮及之后的对话与子 Agent 产物，再重新生成
                  </span>
                </button>
              </div>
              <button
                type="button"
                onClick={() => setReaskFor(null)}
                className="mt-3 w-full rounded-lg border border-white/10 px-3 py-1.5 text-[10px] text-slate-400 transition hover:bg-white/5"
              >
                取消
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
