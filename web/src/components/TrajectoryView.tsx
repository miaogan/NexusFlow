import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type WheelEvent as ReactWheelEvent,
} from "react";

import ReactFlow, {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  Position,
  ReactFlowProvider,
  useReactFlow,
  type Edge as FlowEdge,
  type Node as FlowNode,
  type NodeProps,
  type NodeTypes,
} from "reactflow";
import type {
  ChatMessage,
  ChatUsage,
  Citation,
  IntentInfo,
  SubAgentRun,
  SubAgentStep,
} from "../types";
import MediaGallery, { parseImageUrls } from "./MediaGallery";
import {
  INTENT_LABELS,
  durationLabel,
  formatMs,
  previewValue,
  reconstructedTrace,
  type RunStep,
  type RunTrace,
  type ToolRun,
} from "./trajectory";
import { Spinner } from "./ui";

type RecordKind = "user" | "assistant" | "step" | "tool";
type RecordStatus = "done" | "running" | "pending" | "skipped" | "error";
type DetailTab = "overview" | "input" | "output" | "timing" | "usage" | "citations";

/** Timeline lanes mirror the DeepSeek Harness overview: input / model / tools. */
const LANE_INPUT = 0;
const LANE_MODEL = 1;
const LANE_TOOL = 2;
const LANE_LABELS = ["输入", "模型", "工具"];

interface LedgerRecord {
  key: string;
  kind: RecordKind;
  label: string;
  status: RecordStatus;
  lane: number;
  startedAt?: number;
  endedAt?: number;
  detail?: string;
  text?: string;
  citations?: Citation[];
  usage?: ChatUsage;
  intent?: IntentInfo;
  firstTokenAt?: number;
  tool?: ToolRun;
  step?: RunStep;
  stepIndex?: number;
  /** Display name of the SubAgent that served a skill step, when known. */
  agentName?: string;
  /** Persisted SubAgent invocation behind a skill step (skill / agent / tokens / error). */
  subagent?: SubAgentRun;
  messageId: string;
  request: number;
  searchText: string;
}

interface LedgerTurn {
  index: number;
  request: number;
  user?: LedgerRecord;
  assistant?: LedgerRecord;
  steps: LedgerRecord[];
  tools: LedgerRecord[];
  startedAt?: number;
  endedAt?: number;
  usage?: ChatUsage;
}

interface TimelineSpan {
  key: string;
  recordKey: string;
  lane: number;
  label: string;
  start: number;
  end: number;
  tone: string;
  error: boolean;
}

const STREAMING_PREFIX = "__streaming__";
const STAGE_TONES: Record<string, string> = {
  intent: "bg-[#9474bc]",
  skill: "bg-[#89d19d]",
  retrieve: "bg-[#dd8629]",
  reasoning: "bg-[#9474bc]",
  generate: "bg-[#9474bc]",
  answer: "bg-[#89d19d]",
  approval: "bg-[#ef5f5f]",
};

/*
 * The ledger renders thousands of rows for long runs, so it is virtualized:
 * every turn expands into fixed-height rows and only the visible slice is
 * mounted, with spacer rows keeping the scroll position stable.
 */
const TURN_HEIGHT = 30;
const GROUP_HEIGHT = 22;
const RECORD_HEIGHT = 30;
const HINT_HEIGHT = 20;
const OVERSCAN = 12;

type VirtualRow =
  | {
      key: string;
      kind: "turn";
      turn: LedgerTurn;
      stepCount: number;
      toolCount: number;
      height: number;
    }
  | { key: string; kind: "group"; title: string; description?: string; height: number }
  | { key: string; kind: "record"; record: LedgerRecord; height: number }
  | { key: string; kind: "hint"; text: string; height: number; indent: boolean };

/** First index whose offset is >= target (rows are sorted by offset). */
function lowerBound(offsets: number[], target: number): number {
  let low = 0;
  let high = offsets.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (offsets[mid] < target) low = mid + 1;
    else high = mid;
  }
  return low;
}

function statusOf(step: RunStep, finished: boolean): RecordStatus {
  if (step.status === "active") return finished ? "done" : "running";
  return step.status;
}

function statusLabel(status: RecordStatus): string {
  switch (status) {
    case "running":
      return "进行中";
    case "pending":
      return "等待中";
    case "skipped":
      return "跳过";
    case "error":
      return "失败";
    default:
      return "已完成";
  }
}

/** SubAgentRun.status → 中文（running / done / error / degraded）。 */
function subagentStatusLabel(status: string): string {
  switch (status) {
    case "running":
      return "进行中";
    case "error":
      return "失败";
    case "degraded":
      return "已回退";
    default:
      return "已完成";
  }
}

function buildTurns(
  messages: ChatMessage[],
  traces: Record<string, RunTrace>,
  subagentsByMessage: Map<string, SubAgentRun[]>,
): LedgerTurn[] {
  const turns: LedgerTurn[] = [];
  let current: LedgerTurn | null = null;
  let request = 0;

  const openTurn = () => {
    current = { index: turns.length + 1, request: 0, steps: [], tools: [] };
    turns.push(current);
    return current;
  };

  for (const message of messages) {
    if (message.role === "user") {
      const turn = openTurn();
      turn.user = {
        key: `msg:${message.id}`,
        kind: "user",
        label: "用户",
        status: "done",
        lane: LANE_INPUT,
        startedAt: Date.parse(message.created_at) || undefined,
        text: message.content,
        messageId: message.id,
        request: 0,
        searchText: message.content,
      };
      continue;
    }
    if (message.role !== "assistant") continue;
    if (!current) current = openTurn();
    const turn: LedgerTurn = current;
    request += 1;
    turn.request = request;
    const trace = traces[message.id];
    const streaming = message.id.startsWith(STREAMING_PREFIX);
    const effectiveTrace =
      trace ?? (streaming ? undefined : reconstructedTrace(message));
    const finished = Boolean(effectiveTrace?.endedAt) || !streaming;
    turn.startedAt =
      effectiveTrace && !effectiveTrace.reconstructed ? effectiveTrace.startedAt : undefined;
    turn.endedAt =
      effectiveTrace && !effectiveTrace.reconstructed ? effectiveTrace.endedAt : undefined;
    turn.usage = effectiveTrace?.usage ?? message.usage;
    if (turn.user) {
      turn.user.request = request;
      if (!turn.user.endedAt) turn.user.endedAt = turn.startedAt;
    }
    turn.assistant = {
      key: `msg:${message.id}`,
      kind: "assistant",
      label: "助手",
      status: streaming && !effectiveTrace?.endedAt ? "running" : "done",
      lane: LANE_MODEL,
      startedAt: turn.startedAt,
      endedAt: turn.endedAt,
      text: message.content,
      citations: message.citations,
      usage: effectiveTrace?.usage ?? message.usage,
      intent: effectiveTrace?.intent,
      firstTokenAt: effectiveTrace?.firstTokenAt,
      messageId: message.id,
      request,
      searchText: [
        message.content,
        ...(message.citations ?? []).map((citation) => citation.meta?.file_name ?? ""),
      ].join("\n"),
    };
    // Persisted SubAgent runs are authoritative: when present they replace the
    // coarse client-side "skill" stage so history turns keep their lineage.
    const runs = subagentsByMessage.get(message.id) ?? [];
    const traceSteps = runs.length
      ? (effectiveTrace?.steps ?? []).filter((step) => step.key !== "skill")
      : effectiveTrace?.steps ?? [];
    turn.steps = traceSteps.map((step, index) => ({
      key: `step:${message.id}:${step.key}`,
      kind: "step",
      label: step.label,
      status: statusOf(step, finished),
      lane: LANE_TOOL,
      startedAt: step.startedAt,
      endedAt: step.endedAt,
      detail: step.detail,
      step,
      stepIndex: index,
      messageId: message.id,
      request,
      searchText: `${step.label}\n${step.detail ?? ""}`,
    }));
    for (const run of runs) {
      const startedAt = Date.parse(run.started_at) || undefined;
      const endedAt = run.ended_at ? Date.parse(run.ended_at) || undefined : undefined;
      const status: RecordStatus =
        run.status === "running"
          ? "running"
          : run.status === "degraded"
            ? "skipped"
            : run.status === "error"
              ? "error"
              : "done";
      const name = run.agent || run.skill;
      const extra = [
        run.skill,
        run.total_tokens > 0 ? `${run.total_tokens} tok` : "",
        run.status === "degraded" ? "已回退检索" : "",
        run.error,
      ]
        .filter(Boolean)
        .join(" · ");
      const record: LedgerRecord = {
        key: `subagent:${message.id}:${run.id}`,
        kind: "step",
        label: name,
        status,
        lane: LANE_TOOL,
        startedAt,
        endedAt,
        detail: extra,
        agentName: name,
        subagent: run,
        step: {
          key: "skill",
          label: "SubAgent 调用",
          status: status === "running" ? "active" : status === "done" ? "done" : status,
          startedAt,
          endedAt,
          detail: extra,
        },
        stepIndex: traceSteps.length,
        messageId: message.id,
        request,
        searchText: `${name}\n${run.skill}\n${run.error}`,
      };
      // 子 Agent 在本轮生成回答之前接管，插到 generate/answer 之前更贴近真实时序。
      const answerAt = turn.steps.findIndex(
        (step) => step.step?.key === "generate" || step.step?.key === "answer",
      );
      if (answerAt >= 0) turn.steps.splice(answerAt, 0, record);
      else turn.steps.push(record);
    }
    turn.tools = (effectiveTrace?.tools ?? []).map((tool) => ({
      key: `tool:${message.id}:${tool.id}`,
      kind: "tool",
      label: tool.name,
      status:
        tool.status === "ok" ? "done" : tool.status === "error" ? "error" : "running",
      lane: LANE_TOOL,
      startedAt: tool.startedAt,
      endedAt: tool.endedAt,
      tool,
      messageId: message.id,
      request,
      searchText: `${tool.name}\n${previewValue(tool.args, 400)}\n${tool.result ?? ""}`,
    }));
    current = null;
  }
  return turns;
}

function KindTag({ kind, className = "" }: { kind: RecordKind; className?: string }) {
  const letter = kind === "user" ? "U" : kind === "assistant" ? "A" : kind === "tool" ? "T" : "S";
  const tone =
    kind === "user"
      ? "dsh-tone-user"
      : kind === "assistant"
        ? "dsh-tone-model"
        : kind === "tool"
          ? "dsh-tone-tool"
          : "dsh-tone-step";
  return (
    <span
      data-kind={kind}
      className={`dsh-kind flex h-[19px] w-[19px] shrink-0 items-center justify-center rounded border text-[10px] font-semibold tracking-wide ${tone} ${className}`}
      title={kind}
    >
      {letter}
    </span>
  );
}

/** 1.2k style compact token counts for the toolbar summary. */
function compactTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

function IconClock() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-3 w-3">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" strokeLinecap="round" />
    </svg>
  );
}

function IconRows() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-3 w-3">
      <path d="M4 6h16M4 12h16M4 18h10" strokeLinecap="round" />
    </svg>
  );
}

function IconTool() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-3 w-3">
      <path d="M14 6l4 4-9 9H5v-4z" strokeLinejoin="round" />
      <path d="M13 7l4 4" strokeLinecap="round" />
    </svg>
  );
}

function IconSearch() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-3 w-3">
      <circle cx="11" cy="11" r="6.5" />
      <path d="M16 16l4 4" strokeLinecap="round" />
    </svg>
  );
}

function IconExpand() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-3 w-3">
      <path d="M9 4H4v5M15 20h5v-5M20 9V4h-5M4 15v5h5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function IconCollapse() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-3 w-3">
      <path d="M4 9h5V4M20 15h-5v5M15 4v5h5M9 20v-5H4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function IconAgent() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-3 w-3">
      <circle cx="12" cy="5" r="2" />
      <circle cx="6" cy="19" r="2" />
      <circle cx="18" cy="19" r="2" />
      <path d="M12 7v4M12 11H6v6M12 11h6v6" strokeLinecap="round" />
    </svg>
  );
}

function IconSpark() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-3 w-3">
      <path d="M12 3l1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6z" strokeLinejoin="round" />
      <path d="M18 15l.8 2.2L21 18l-2.2.8L18 21l-.8-2.2L15 18l2.2-.8z" strokeLinejoin="round" />
    </svg>
  );
}

/**
 * 主链：用户 → 助手 → 步骤 → 工具，跨轮首尾相连；子 Agent 期间派生的工具
 * 作为侧向分支挂在对应步骤右侧，主线始终保持连通。
 */
interface FlowModel {
  chain: LedgerRecord[];
  branches: Map<string, LedgerRecord[]>;
}

function buildFlow(turns: LedgerTurn[]): FlowModel {
  const chain: LedgerRecord[] = [];
  const branches = new Map<string, LedgerRecord[]>();
  for (const turn of turns) {
    const skills = turn.steps.filter((step) => step.step?.key === "skill");
    const used = new Set<string>();
    for (const skill of skills) {
      const spawned = turn.tools.filter(
        (tool) =>
          !used.has(tool.key) &&
          tool.startedAt &&
          skill.startedAt &&
          tool.startedAt >= skill.startedAt &&
          (!skill.endedAt || tool.startedAt <= skill.endedAt),
      );
      if (spawned.length > 0) {
        branches.set(skill.key, spawned);
        spawned.forEach((tool) => used.add(tool.key));
      }
    }
    const rest = turn.tools.filter((tool) => !used.has(tool.key));
    for (const record of [turn.user, turn.assistant, ...turn.steps, ...rest]) {
      if (record) chain.push(record);
    }
  }
  return { chain, branches };
}

/* ------------------------------------------------------------------ *
 * 运行图：复用工作流编排的画布（React Flow）。每轮从左到右展开，
 * 超长轮次换行呈 S 形，视口自动 fitView，避免全部竖排的观感。
 * ------------------------------------------------------------------ */

interface TraceNodeData {
  label: string;
  kind: RecordKind;
  status: RecordStatus;
  duration?: string;
  reached: boolean;
  current: boolean;
  selected: boolean;
  /** 子 Agent 调用节点：循环徽标 + 虚线边框，和普通步骤区分。 */
  agent: boolean;
  /** 子 Agent 运行窗口内派生的工具调用数，作为内部循环的可视证据。 */
  loopCount: number;
  /** 游标正停在该子 Agent 的内部循环里。 */
  loopActive?: boolean;
}

const TRACE_TONE: Record<RecordKind, { badge: string; dot: string; letter: string }> = {
  user: { badge: "bg-sky-400/15 text-sky-300", dot: "bg-sky-400", letter: "U" },
  assistant: { badge: "bg-violet-400/15 text-violet-300", dot: "bg-violet-400", letter: "A" },
  step: { badge: "bg-emerald-400/15 text-emerald-300", dot: "bg-emerald-400", letter: "S" },
  tool: { badge: "bg-amber-400/15 text-amber-300", dot: "bg-amber-400", letter: "T" },
};

const TRACE_NODE_W = 196;
const TRACE_COL_PITCH = 264;
const TRACE_ROW_PITCH = 104;
// 每行 4 个节点：行更短，fitView 的缩放更大，文字更可读。
const TRACE_COLS = 4;
const TRACE_PAD = 28;
const TRACE_TURN_GAP = 56;
const TRACE_BRANCH_PITCH = 76;

/** 子 Agent 自报状态收敛到记录状态，未知值按已完成处理。 */
function innerStatus(status: string): RecordStatus {
  if (status === "running" || status === "error" || status === "skipped") return status;
  return "done";
}

/** 按轮次分组，供画布与检查器共用。 */
function groupRounds(steps: SubAgentStep[]): { round: number; steps: SubAgentStep[] }[] {
  const map = new Map<number, SubAgentStep[]>();
  for (const step of steps) {
    const round = Math.max(1, Math.round(step.round ?? 1));
    const list = map.get(round);
    if (list) list.push(step);
    else map.set(round, [step]);
  }
  return [...map.entries()]
    .sort(([a], [b]) => a - b)
    .map(([round, list]) => ({ round, steps: list }));
}

/** 内部步骤节点 id：画布布局与回放序列必须用同一套。 */
function innerNodeId(
  recordKey: string,
  step: SubAgentStep,
  round: number,
  colIndex: number,
): string {
  return `inner:${recordKey}:${step.key || `${round}-${colIndex}`}`;
}

/** 回放序列的一格：主链记录，或子 Agent 内部循环中的某个步骤。 */
type ReplayItem =
  | { key: string; kind: "record"; record: LedgerRecord }
  | {
      key: string;
      kind: "inner";
      record: LedgerRecord;
      step: SubAgentStep;
      stepIndex: number;
    };

/** 把子 Agent 的内部步骤插入到父记录之后，让回放能走进循环。 */
function buildReplay(records: LedgerRecord[]): ReplayItem[] {
  const items: ReplayItem[] = [];
  for (const record of records) {
    items.push({ key: record.key, kind: "record", record });
    const steps = record.subagent?.steps ?? [];
    if (!steps.length) continue;
    for (const group of groupRounds(steps)) {
      group.steps.forEach((step, stepIndex) => {
        items.push({
          key: innerNodeId(record.key, step, group.round, stepIndex),
          kind: "inner",
          record,
          step,
          stepIndex,
        });
      });
    }
  }
  return items;
}

function traceLabel(record: LedgerRecord): string {
  const isAgent = record.kind === "step" && record.step?.key === "skill";
  if (isAgent) {
    return record.agentName || record.detail?.replace(/^SubAgent · /, "") || "SubAgent";
  }
  if (record.kind === "assistant" && record.request > 0) return `助手 #${record.request}`;
  return record.label;
}

/** 子 Agent 内部步骤的状态圆点：窄节点里比文字更省空间。 */
function innerDot(status: RecordStatus): string {
  switch (status) {
    case "running":
      return "bg-accent";
    case "error":
      return "bg-rose-400";
    case "skipped":
      return "bg-slate-600";
    default:
      return "bg-emerald-400/80";
  }
}

/** 画布节点：左侧为输入、右侧为输出，上下两个隐藏连线点用于换行与分支。 */
function TraceNode({ data }: NodeProps<TraceNodeData>) {
  const tone = TRACE_TONE[data.kind];
  const loopTag = data.agent && data.loopCount > 0 ? ` · ${data.loopCount} 工具` : "";
  const statusText = data.agent
    ? `子 Agent 循环${loopTag}${
        data.status === "error" ? " · 失败" : data.status === "skipped" ? " · 已回退" : ""
      }`
    : statusLabel(data.status);
  const active = data.current || Boolean(data.loopActive);
  const hint = !data.reached
    ? "未执行"
    : active
      ? data.agent
        ? "子 Agent 循环中…"
        : "执行中…"
      : `${statusText}${data.duration ? ` · ${data.duration}` : ""}`;
  const border = data.agent
    ? active
      ? "border-dashed border-[#b48df5]/85"
      : data.selected
        ? "border-dashed border-[#b48df5]/60"
        : "border-dashed border-[#b48df5]/40"
    : active
      ? "border-[#b48df5]/80"
      : data.selected
        ? "border-[#b48df5]/55"
        : "border-white/10";
  const background = active
    ? "rgba(180,141,245,0.16)"
    : data.selected
      ? "rgba(180,141,245,0.1)"
      : data.agent
        ? "rgba(180,141,245,0.07)"
        : "rgba(255,255,255,0.045)";
  return (
    <div
      title={
        data.agent
          ? `${data.label} · 子 Agent 内部循环${loopTag.replace(" · ", "：")}${
              data.duration ? ` · ${data.duration}` : ""
            }`
          : `${data.label} · ${hint}`
      }
      className={`relative rounded-xl border px-2.5 py-1.5 shadow-lg transition ${border}`}
      style={{
        width: TRACE_NODE_W,
        background,
        opacity: data.reached ? 1 : 0.5,
      }}
    >
      <Handle
        id="tl"
        type="target"
        position={Position.Left}
        className="!h-1.5 !w-1.5 !border-0 !bg-slate-600"
      />
      <Handle
        id="tr"
        type="target"
        position={Position.Right}
        className="!h-1.5 !w-1.5 !border-0 !bg-slate-600"
      />
      <Handle
        id="tt"
        type="target"
        position={Position.Top}
        className="!h-1.5 !w-1.5 !border-0 !bg-slate-600"
      />
      <div className="flex items-center gap-2">
        <span
          className={`flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded text-[9px] font-semibold ${
            data.agent ? "bg-[#b48df5]/20 text-[#c9aef8]" : tone.badge
          }`}
        >
          {data.agent ? "⟳" : tone.letter}
        </span>
        <span className="min-w-0 flex-1 truncate text-[12px] text-slate-100">{data.label}</span>
        {data.agent && data.loopCount > 0 ? (
          <span className="shrink-0 rounded bg-[#b48df5]/15 px-1 text-[8px] text-[#c9aef8]">
            循环 {data.loopCount}
          </span>
        ) : (
          <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
              data.reached ? tone.dot : "bg-slate-600"
            }`}
          />
        )}
      </div>
      <p className="mt-0.5 truncate text-[10px] text-slate-500">{hint}</p>
      <Handle
        id="sl"
        type="source"
        position={Position.Left}
        className="!h-1.5 !w-1.5 !border-0 !bg-slate-600"
      />
      <Handle
        id="sr"
        type="source"
        position={Position.Right}
        className="!h-1.5 !w-1.5 !border-0 !bg-slate-600"
      />
      <Handle
        id="sb"
        type="source"
        position={Position.Bottom}
        className="!h-1.5 !w-1.5 !border-0 !bg-slate-600"
      />
    </div>
  );
}

/* 子 Agent 内部循环的画布尺寸：一轮一行，行内步骤横排，外层包一个循环框。 */
const TRACE_INNER_W = 118;
const TRACE_INNER_GAP = 14;
const TRACE_ROUND_PITCH = 44;
const TRACE_LOOP_HEADER = 24;
const TRACE_LOOP_PAD = 12;
const TRACE_TAG_GAP = 10;
const TRACE_ROUND_TAG_W = 54;

interface InnerNodeData {
  label: string;
  /** step | tool */
  kind: string;
  status: RecordStatus;
  detail?: string;
  reached: boolean;
  /** 回放游标正停在这一步。 */
  current: boolean;
}

/** 子 Agent 内部步骤（循环里的工具调用 / 中间步骤）的紧凑节点。 */
function InnerTraceNode({ data }: NodeProps<InnerNodeData>) {
  const isTool = data.kind === "tool";
  return (
    <div
      title={data.detail || data.label}
      className={`relative rounded-lg border px-2 py-[3px] ${
        data.current
          ? "border-[#b48df5]/80 bg-[#b48df5]/[0.18]"
          : isTool
            ? "border-dashed border-amber-400/35 bg-amber-400/[0.07]"
            : "border-dashed border-[#b48df5]/30 bg-[#b48df5]/[0.06]"
      }`}
      style={{ width: TRACE_INNER_W, opacity: data.reached ? 1 : 0.45 }}
    >
      <Handle
        id="tl"
        type="target"
        position={Position.Left}
        className="!h-1 !w-1 !border-0 !bg-[#b48df5]/50"
      />
      <Handle
        id="tt"
        type="target"
        position={Position.Top}
        className="!h-1 !w-1 !border-0 !bg-[#b48df5]/50"
      />
      <div className="flex items-center gap-1.5">
        <span
          className={`flex h-[14px] w-[14px] shrink-0 items-center justify-center rounded text-[8px] font-semibold ${
            isTool ? "bg-amber-400/15 text-amber-300" : "bg-[#b48df5]/15 text-[#c9aef8]"
          }`}
        >
          {isTool ? "T" : "•"}
        </span>
        <span className="min-w-0 flex-1 truncate text-[10px] text-slate-200">{data.label}</span>
        <span
          title={statusLabel(data.status)}
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${innerDot(data.status)}`}
        />
      </div>
      <Handle
        id="sr"
        type="source"
        position={Position.Right}
        className="!h-1 !w-1 !border-0 !bg-[#b48df5]/50"
      />
      <Handle
        id="sb"
        type="source"
        position={Position.Bottom}
        className="!h-1 !w-1 !border-0 !bg-[#b48df5]/50"
      />
      <Handle
        id="sl"
        type="source"
        position={Position.Left}
        className="!h-1 !w-1 !border-0 !bg-[#b48df5]/50"
      />
    </div>
  );
}

interface RoundTagData {
  round: number;
  reached: boolean;
}

/** 循环轮次标签：把内部步骤按「第 N 轮」分组。 */
function RoundTag({ data }: NodeProps<RoundTagData>) {
  return (
    <div
      className="relative flex h-[22px] items-center justify-center rounded-full border border-[#b48df5]/30 bg-[#b48df5]/10 text-[10px] text-[#c9aef8]"
      style={{ width: TRACE_ROUND_TAG_W, opacity: data.reached ? 1 : 0.45 }}
    >
      <Handle
        id="tt"
        type="target"
        position={Position.Top}
        className="!h-1 !w-1 !border-0 !bg-[#b48df5]/50"
      />
      <Handle
        id="tl"
        type="target"
        position={Position.Left}
        className="!h-1 !w-1 !border-0 !bg-[#b48df5]/50"
      />
      <Handle
        id="sr"
        type="source"
        position={Position.Right}
        className="!h-1 !w-1 !border-0 !bg-[#b48df5]/50"
      />
      第 {data.round} 轮
    </div>
  );
}

interface LoopFrameData {
  rounds: number;
  steps: number;
  reached: boolean;
  /** 游标正停在这组内部循环里。 */
  active: boolean;
}

/** 内部循环容器：虚线框 + ⟳ 标题，子节点相对它定位。 */
function LoopFrame({ data }: NodeProps<LoopFrameData>) {
  return (
    <div
      className={`h-full w-full rounded-xl border border-dashed ${
        data.active
          ? "border-[#b48df5]/60 bg-[#b48df5]/[0.07]"
          : "border-[#b48df5]/30 bg-[#b48df5]/[0.035]"
      }`}
      style={{ opacity: data.reached ? 1 : 0.45 }}
    >
      <div className="flex items-center gap-1 px-2 pt-1 text-[10px] text-slate-500">
        <span className="text-[#c9aef8]">⟳</span>
        <span>内部循环</span>
        <span className="font-mono text-[9px] text-slate-600">
          {data.rounds} 轮 · {data.steps} 步
        </span>
      </div>
    </div>
  );
}

const traceNodeTypes = {
  trace: TraceNode,
  inner: InnerTraceNode,
  round: RoundTag,
  loop: LoopFrame,
} as NodeTypes;

interface TraceGraph {
  nodes: FlowNode[];
  edges: FlowEdge[];
}

/**
 * 生成画布节点与连线：
 * - 每轮一行，从左往右；超过 TRACE_COLS 个节点自动换行并反向，形成 S 形；
 * - 子 Agent 派生的工具挂在所属步骤下方，用虚线表示侧向分支。
 */
function buildTraceGraph(
  flow: FlowModel,
  recordOrder: Map<string, number> | undefined,
  cursor: number | null,
  selectedKey: string | null,
  manual?: Record<string, { x: number; y: number }>,
): TraceGraph {
  const nodes: FlowNode[] = [];
  const edges: FlowEdge[] = [];
  const placed = new Map<string, { x: number; y: number }>();
  const lastOrder = (recordOrder?.size ?? 0) - 1;

  const stateOfKey = (key: string) => {
    const order = recordOrder?.get(key);
    const reached = cursor == null || order === undefined || order <= cursor;
    // 游标停在最后一步时视为全部完成，不再标“执行中”。
    const current =
      cursor != null && cursor < lastOrder && order !== undefined && order === cursor;
    return { order: order ?? 0, reached, current };
  };
  const stateOf = (record: LedgerRecord) => stateOfKey(record.key);

  const pushNode = (record: LedgerRecord, x: number, y: number) => {
    const { reached, current } = stateOf(record);
    const agent = record.kind === "step" && record.step?.key === "skill";
    nodes.push({
      id: record.key,
      type: "trace",
      position: { x, y },
      draggable: true,
      data: {
        label: traceLabel(record),
        kind: record.kind,
        status: record.status,
        duration: durationLabel(record.startedAt, record.endedAt),
        reached,
        current,
        selected: selectedKey === record.key,
        agent,
        loopCount: agent ? flow.branches.get(record.key)?.length ?? 0 : 0,
      },
    });
  };

  // 用户输入开启新一轮。
  const groups: LedgerRecord[][] = [];
  for (const record of flow.chain) {
    const group = groups[groups.length - 1];
    const previous = group?.[group.length - 1];
    if (!group || !previous || record.kind === "user" || record.request !== previous.request) {
      groups.push([record]);
    } else {
      group.push(record);
    }
  }

  let top = TRACE_PAD;
  // 跨轮保持同一个 tail：上一轮最后一个节点连到下一轮的用户输入，避免出现互不相连的平行链。
  let tail: { record: LedgerRecord; x: number; y: number } | null = null;

  for (const group of groups) {
    const rows: LedgerRecord[][] = [];
    for (let i = 0; i < group.length; i += TRACE_COLS) {
      rows.push(group.slice(i, i + TRACE_COLS));
    }
    const groupTop = top;

    const place = (record: LedgerRecord, x: number, y: number) => {
      pushNode(record, x, y);
      placed.set(record.key, { x, y });
      const previous = tail;
      if (previous) {
        const down = y > previous.y;
        const backwards = !down && x < previous.x;
        const to = stateOf(record);
        const from = stateOf(previous.record);
        const hot =
          cursor != null &&
          cursor < lastOrder &&
          to.order === cursor &&
          from.order < to.order;
        edges.push({
          id: `e:${previous.record.key}->${record.key}`,
          source: previous.record.key,
          target: record.key,
          sourceHandle: down ? "sb" : backwards ? "sl" : "sr",
          targetHandle: down ? "tt" : backwards ? "tr" : "tl",
          type: "smoothstep",
          pathOptions: { borderRadius: 14 },
          style: {
            stroke: hot
              ? "#f5b26b"
              : to.reached
                ? "rgba(137,209,157,0.45)"
                : "rgba(255,255,255,0.1)",
            strokeWidth: hot ? 2 : 1.2,
          },
        });
      }
      tail = { record, x, y };
    };

    rows.forEach((row, rowIndex) => {
      const forward = rowIndex % 2 === 0;
      row.forEach((record, index) => {
        const column = forward ? index : row.length - 1 - index;
        place(record, TRACE_PAD + column * TRACE_COL_PITCH, groupTop + rowIndex * TRACE_ROW_PITCH);
      });
    });

    // 子 Agent 分支统一排在整轮右侧一列，用虚线指向，避免压住跨轮连线。
    const branchX =
      TRACE_PAD + (Math.min(TRACE_COLS, group.length) - 1) * TRACE_COL_PITCH + TRACE_NODE_W + 56;
    let branchCount = 0;
    for (const record of group) {
      const children = flow.branches.get(record.key);
      if (!children?.length) continue;
      for (const child of children) {
        pushNode(child, branchX, groupTop + branchCount * TRACE_BRANCH_PITCH);
        branchCount += 1;
        edges.push({
          id: `e:${record.key}->${child.key}`,
          source: record.key,
          target: child.key,
          sourceHandle: "sr",
          targetHandle: "tl",
          type: "smoothstep",
          pathOptions: { borderRadius: 12 },
          style: {
            stroke: "rgba(148,116,188,0.6)",
            strokeWidth: 1.2,
            strokeDasharray: "4 3",
          },
        });
      }
    }

    // 子 Agent 内部循环：把自报步骤按轮分组，包进一个 ⟳ 循环框。
    // 轮内横排、轮间竖向串联，最后一条回边回到第 1 轮，形成可见的闭环。
    // 循环框排在本轮主链行与分支列之下，避免和侧向分支堆叠。
    const loopBase =
      Math.max(rows.length * TRACE_ROW_PITCH, branchCount * TRACE_BRANCH_PITCH + 12) + 10;
    let loopHeight = 0;
    for (const record of group) {
      const steps = record.subagent?.steps ?? [];
      const parent = placed.get(record.key);
      if (!steps.length || !parent) continue;
      const { reached } = stateOf(record);

      const byRound = new Map<number, SubAgentStep[]>();
      for (const step of steps) {
        const round = Math.max(1, Math.round(step.round ?? 1));
        const list = byRound.get(round);
        if (list) list.push(step);
        else byRound.set(round, [step]);
      }
      const roundList = [...byRound.entries()].sort(([a], [b]) => a - b);
      // 游标是否正停在这组循环内部（用于高亮循环框）。
      const active =
        cursor != null &&
        roundList.some(([round, list]) =>
          list.some(
            (step, colIndex) =>
              recordOrder?.get(innerNodeId(record.key, step, round, colIndex)) === cursor,
          ),
        );
      if (active) {
        // 回放进入循环时，子 Agent 主节点同步显示“循环中…”。
        const parentNode = nodes.find((node) => node.id === record.key);
        if (parentNode) {
          parentNode.data = { ...(parentNode.data as TraceNodeData), loopActive: true };
        }
      }
      const maxCols = roundList.reduce((max, [, list]) => Math.max(max, list.length), 1);
      const frameW =
        TRACE_LOOP_PAD * 2 +
        TRACE_ROUND_TAG_W +
        TRACE_TAG_GAP +
        maxCols * TRACE_INNER_W +
        (maxCols - 1) * TRACE_INNER_GAP;
      const frameH =
        TRACE_LOOP_HEADER + roundList.length * TRACE_ROUND_PITCH + TRACE_LOOP_PAD + 6;
      const frameId = `loop:${record.key}`;
      // 循环框尽量与父节点左对齐，并限制在本行宽度内，避免把画布撑宽、缩放变小。
      const frameLimit = TRACE_PAD + (TRACE_COLS - 1) * TRACE_COL_PITCH + TRACE_NODE_W;
      const frameX = Math.max(TRACE_PAD, Math.min(parent.x, frameLimit - frameW));
      nodes.push({
        id: frameId,
        type: "loop",
        position: {
          x: frameX,
          y: groupTop + loopBase + loopHeight,
        },
        style: { width: frameW, height: frameH },
        draggable: true,
        selectable: false,
        zIndex: 0,
        data: {
          rounds: roundList.length,
          steps: steps.length,
          reached,
          active,
        } satisfies LoopFrameData,
      });

      let previousId = record.key;
      let previousHandle = "sb";
      let firstTagId = "";
      let lastInnerId = "";

      roundList.forEach(([round, list], rowIndex) => {
        const tagId = `round:${record.key}:${round}`;
        const rowY = TRACE_LOOP_HEADER + rowIndex * TRACE_ROUND_PITCH;
        if (!firstTagId) firstTagId = tagId;
        const firstStepId = list.length
          ? innerNodeId(record.key, list[0], round, 0)
          : "";
        const tagReached = firstStepId ? stateOfKey(firstStepId).reached : reached;
        nodes.push({
          id: tagId,
          type: "round",
          parentNode: frameId,
          extent: "parent",
          position: { x: TRACE_LOOP_PAD, y: rowY },
          draggable: false,
          selectable: false,
          zIndex: 1,
          data: { round, reached: tagReached } satisfies RoundTagData,
        });
        edges.push({
          id: `e:${previousId}->${tagId}`,
          source: previousId,
          target: tagId,
          sourceHandle: previousHandle,
          targetHandle: "tt",
          type: "smoothstep",
          label: previousId === record.key ? "进入循环" : "下一轮",
          labelStyle: { fill: "#9a8fb5", fontSize: 8 },
          labelBgStyle: { fill: "#15131a", fillOpacity: 0.85 },
          labelBgPadding: [3, 1],
          labelBgBorderRadius: 3,
          style: {
            stroke: "rgba(148,116,188,0.6)",
            strokeWidth: 1.1,
            strokeDasharray: "3 3",
          },
        });
        previousId = tagId;
        previousHandle = "sr";

        list.forEach((step, colIndex) => {
          const stepId = innerNodeId(record.key, step, round, colIndex);
          const stepState = stateOfKey(stepId);
          nodes.push({
            id: stepId,
            type: "inner",
            parentNode: frameId,
            extent: "parent",
            position: {
              x:
                TRACE_LOOP_PAD +
                TRACE_ROUND_TAG_W +
                TRACE_TAG_GAP +
                colIndex * (TRACE_INNER_W + TRACE_INNER_GAP),
              y: rowY,
            },
            // 内部步骤可以单独拖动微调，但仍受循环框边界约束。
            draggable: true,
            zIndex: 1,
            data: {
              label: step.label,
              kind: step.kind === "tool" ? "tool" : "step",
              status: innerStatus(step.status),
              detail:
                step.detail ||
                (step.tool
                  ? `${previewValue(step.tool.args, 160)}${
                      step.tool.result ? ` → ${step.tool.result}` : ""
                    }`
                  : ""),
              reached: stepState.reached,
              current: stepState.current,
            } satisfies InnerNodeData,
          });
          edges.push({
            id: `e:${previousId}->${stepId}`,
            source: previousId,
            target: stepId,
            sourceHandle: previousHandle,
            targetHandle: "tl",
            type: "smoothstep",
            style: {
              stroke: stepState.current
                ? "#f5b26b"
                : stepState.reached
                  ? "rgba(148,116,188,0.65)"
                  : "rgba(255,255,255,0.08)",
              strokeWidth: stepState.current ? 1.8 : 1.1,
              strokeDasharray: "3 3",
            },
          });
          previousId = stepId;
          previousHandle = "sr";
          lastInnerId = stepId;
        });
      });

      // 闭环回边：最后一轮的最后一步回到第 1 轮入口。
      if (lastInnerId && firstTagId) {
        edges.push({
          id: `e:${lastInnerId}->${firstTagId}`,
          source: lastInnerId,
          target: firstTagId,
          sourceHandle: "sl",
          targetHandle: "tl",
          type: "bezier",
          label: "⟳ 循环",
          labelStyle: { fill: "#c9aef8", fontSize: 8 },
          labelBgStyle: { fill: "#15131a", fillOpacity: 0.85 },
          labelBgPadding: [3, 1],
          labelBgBorderRadius: 3,
          style: {
            stroke: "rgba(180,141,245,0.55)",
            strokeWidth: 1.2,
            strokeDasharray: "4 3",
          },
        });
      }

      loopHeight += frameH + 10;
    }

    top =
      groupTop +
      Math.max(
        rows.length * TRACE_ROW_PITCH,
        branchCount * TRACE_BRANCH_PITCH + 12,
        loopHeight > 0 ? loopBase + loopHeight : 0,
      ) +
      TRACE_TURN_GAP;
  }

  if (manual && Object.keys(manual).length > 0) {
    // 手动拖动过的节点用记录的位置覆盖自动布局；内部步骤存的是相对循环框的坐标。
    for (const node of nodes) {
      const override = manual[node.id];
      if (override) node.position = { ...override };
    }
  }

  return { nodes, edges };
}

/** 等一段时间，用于等 fitView 动画结束再读取缩放。 */
function wait(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function TraceCanvas({
  flow,
  selectedKey,
  onSelect,
  cursor = null,
  recordOrder,
}: {
  flow: FlowModel;
  selectedKey: string | null;
  onSelect: (key: string) => void;
  /** 调试游标：记录在回放序列中的位置，null 表示全部已完成。 */
  cursor?: number | null;
  recordOrder?: Map<string, number>;
}) {
  const { fitView, getZoom } = useReactFlow();
  // 手动拖动的节点位置：只覆盖布局，不改变连线与回放语义。
  const [manual, setManual] = useState<Record<string, { x: number; y: number }>>({});
  /** 视口是否聚焦在子 Agent 循环上（全图缩得太小读不清时使用）。 */
  const [loopFocused, setLoopFocused] = useState(false);
  const graph = useMemo(
    () => buildTraceGraph(flow, recordOrder, cursor, selectedKey, manual),
    [flow, recordOrder, cursor, selectedKey, manual],
  );
  // 结构变化时才重新适配视口，回放推进不打断用户当前的缩放/平移。
  const layoutKey = useMemo(() => graph.nodes.map((node) => node.id).join("|"), [graph.nodes]);

  // 可聚焦的循环框：优先当前选中的子 Agent，否则取第一个。
  const loopIds = useMemo(
    () => graph.nodes.filter((node) => node.type === "loop").map((node) => node.id),
    [graph.nodes],
  );
  const focusId = useMemo(() => {
    const selectedLoop = selectedKey ? `loop:${selectedKey}` : "";
    return loopIds.includes(selectedLoop) ? selectedLoop : loopIds[0] ?? "";
  }, [loopIds, selectedKey]);

  // 记录本次布局的位置，拖动结束时用它换算位移。
  const positionsRef = useRef<Map<string, { x: number; y: number }>>(new Map());
  useEffect(() => {
    const map = new Map<string, { x: number; y: number }>();
    for (const node of graph.nodes) map.set(node.id, node.position);
    positionsRef.current = map;
  }, [graph.nodes]);

  // 切换会话/轮次结构变化时丢掉手动位置，回到自动布局。
  useEffect(() => {
    setManual({});
  }, [flow]);

  const fitAll = useCallback(
    (duration = 280) => fitView({ padding: 0.08, duration, minZoom: 0.35, maxZoom: 1.1 }),
    [fitView],
  );

  const fitLoop = useCallback(
    (duration = 320) => {
      if (!focusId) return Promise.resolve(false);
      return fitView({ nodes: [{ id: focusId }], padding: 0.08, duration, maxZoom: 1.4 });
    },
    [fitView, focusId],
  );

  useEffect(() => {
    if (!layoutKey) return;
    const timer = window.setTimeout(() => {
      setLoopFocused(false);
      void fitAll(280);
    }, 60);
    return () => window.clearTimeout(timer);
  }, [layoutKey, fitAll]);

  const handleDragStop = useCallback((_: unknown, node: FlowNode) => {
    const base = positionsRef.current.get(node.id);
    setManual((prev) => {
      const next: Record<string, { x: number; y: number }> = {
        ...prev,
        [node.id]: { x: node.position.x, y: node.position.y },
      };
      // 拖动子 Agent 主节点时，把它的内部循环框一起带走（子节点相对框定位）。
      const frameKey = `loop:${node.id}`;
      const frame = positionsRef.current.get(frameKey);
      if (!node.parentNode && base && frame) {
        next[frameKey] = {
          x: frame.x + (node.position.x - base.x),
          y: frame.y + (node.position.y - base.y),
        };
      }
      return next;
    });
  }, []);

  /**
   * 一键美化：清掉手动位置并重新排布。
   * 全图缩得太小（< 0.62）时自动聚焦子 Agent 循环，避免循环区挤成一小坨；
   * 此时右上角切换为「全览」，可随时回到全图。
   */
  const handleBeautify = useCallback(() => {
    setManual({});
    window.setTimeout(async () => {
      setLoopFocused(false);
      await fitAll(300);
      await wait(340);
      if (focusId && getZoom() < 0.62) {
        await fitLoop(320);
        setLoopFocused(true);
      }
    }, 60);
  }, [fitAll, fitLoop, focusId, getZoom]);

  if (graph.nodes.length === 0) {
    return (
      <div className="flex h-full items-center justify-center px-3">
        <p className="text-center text-[10px] text-slate-500">
          暂无执行记录。提问后这里会按执行顺序展示用户、模型、步骤与工具的连接。
        </p>
      </div>
    );
  }

  return (
    <div className="relative h-full w-full">
      <ReactFlow
        nodes={graph.nodes}
        edges={graph.edges}
        nodeTypes={traceNodeTypes}
        nodesDraggable
        nodesConnectable={false}
        nodesFocusable={false}
        edgesFocusable={false}
        onNodeDragStop={handleDragStop}
        onNodeClick={(_, node) => {
          // 内部循环的框/标签/步骤不是回放记录，只有主链节点可选中。
          if (node.type === "trace") onSelect(node.id);
        }}
        fitView
        fitViewOptions={{ padding: 0.08, minZoom: 0.35 }}
        minZoom={0.25}
        maxZoom={1.5}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1} color="#1e293b" />
        <Controls showInteractive={false} className="!bottom-2 !left-2" />
      </ReactFlow>
      <div className="pointer-events-none absolute right-2 top-2 z-10 flex items-center gap-1">
        {Object.keys(manual).length > 0 && (
          <span className="rounded-full border border-white/10 bg-[#232126]/90 px-1.5 py-0.5 text-[8px] text-slate-500 backdrop-blur">
            已手动调整
          </span>
        )}
        {focusId && (
          <button
            type="button"
            onClick={() => {
              if (loopFocused) {
                setLoopFocused(false);
                void fitAll(300);
              } else {
                setLoopFocused(true);
                void fitLoop(320);
              }
            }}
            title={loopFocused ? "回到全图" : "放大聚焦子 Agent 循环"}
            aria-label={loopFocused ? "回到全图" : "聚焦子 Agent 循环"}
            className="pointer-events-auto flex items-center gap-1 rounded-full border border-[#b48df5]/30 bg-[#232126]/95 px-2 py-1 text-[9px] text-[#c9aef8] shadow-lg backdrop-blur transition hover:bg-[#b48df5]/15"
          >
            {loopFocused ? "全览" : "循环"}
          </button>
        )}
        <button
          type="button"
          onClick={handleBeautify}
          title="一键美化：重置自动布局并适配视图（子 Agent 循环过小时自动聚焦）"
          aria-label="一键美化运行图"
          className="pointer-events-auto flex items-center gap-1 rounded-full border border-white/10 bg-[#232126]/95 px-2 py-1 text-[9px] text-slate-300 shadow-lg backdrop-blur transition hover:bg-white/10 hover:text-accent"
        >
          <IconSpark />
          美化
        </button>
      </div>
    </div>
  );
}

function LineageGraph(props: {
  flow: FlowModel;
  selectedKey: string | null;
  onSelect: (key: string) => void;
  /** 调试游标：记录在回放序列中的位置，null 表示全部已完成。 */
  cursor?: number | null;
  recordOrder?: Map<string, number>;
}) {
  return (
    <ReactFlowProvider>
      <TraceCanvas {...props} />
    </ReactFlowProvider>
  );
}

function KeyValue({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="text-[9px] uppercase tracking-wider text-slate-600">{label}</p>
      <div className="mt-0.5 break-words text-[11px] text-slate-300">{children}</div>
    </div>
  );
}

function detailTabs(record: LedgerRecord): { key: DetailTab; label: string }[] {
  switch (record.kind) {
    case "assistant":
      return [
        { key: "overview", label: "概述" },
        { key: "output", label: "回答" },
        { key: "timing", label: "计时" },
        { key: "usage", label: "用量" },
        { key: "citations", label: "引用" },
      ];
    case "tool":
      return [
        { key: "overview", label: "概述" },
        { key: "input", label: "参数" },
        { key: "output", label: "结果" },
        { key: "timing", label: "计时" },
      ];
    case "user":
      return [
        { key: "overview", label: "概述" },
        { key: "input", label: "内容" },
        { key: "timing", label: "计时" },
      ];
    default:
      return [
        { key: "overview", label: "概述" },
        { key: "timing", label: "计时" },
      ];
  }
}

function DetailBody({ record, tab }: { record: LedgerRecord; tab: DetailTab }) {
  if (tab === "citations") {
    const citations = record.citations ?? [];
    if (citations.length === 0) {
      return <p className="py-6 text-center text-[10px] text-slate-500">没有引用片段。</p>;
    }
    const images = Array.from(
      new Set(citations.flatMap((citation) => parseImageUrls(citation.meta))),
    );
    return (
      <div className="space-y-2">
        {citations.map((citation, index) => (
          <div
            key={`${citation.chunk_id}-${index}`}
            className="rounded-lg border border-white/5 bg-white/[0.02] p-2"
          >
            <div className="flex items-center gap-2">
              <span className="rounded bg-accent/10 px-1 text-[8px] text-accent">
                [{index + 1}]
              </span>
              <span className="min-w-0 flex-1 truncate text-[10px] text-slate-300">
                {citation.meta?.file_name || citation.chunk_id}
              </span>
              <span className="font-mono text-[8px] text-slate-500">
                {Number.isFinite(citation.score) ? citation.score.toFixed(3) : "-"}
              </span>
            </div>
            <p className="mt-1 max-h-28 overflow-y-auto whitespace-pre-wrap text-[10px] leading-relaxed text-slate-400">
              {citation.content}
            </p>
          </div>
        ))}
        {images.length > 0 && <MediaGallery urls={images} />}
      </div>
    );
  }

  if (tab === "usage") {
    if (!record.usage) {
      return <p className="py-6 text-center text-[10px] text-slate-500">未报告用量。</p>;
    }
    return (
      <div className="grid grid-cols-2 gap-3">
        <KeyValue label="输入 tokens">{record.usage.prompt_tokens}</KeyValue>
        <KeyValue label="输出 tokens">{record.usage.completion_tokens}</KeyValue>
        <KeyValue label="总计 tokens">{record.usage.total_tokens}</KeyValue>
      </div>
    );
  }

  if (tab === "timing") {
    const ttft =
      record.startedAt && record.firstTokenAt
        ? record.firstTokenAt - record.startedAt
        : undefined;
    const decode =
      record.firstTokenAt && record.endedAt
        ? record.endedAt - record.firstTokenAt
        : undefined;
    return (
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <KeyValue label="总耗时">
            {durationLabel(record.startedAt, record.endedAt) || "未记录"}
          </KeyValue>
          <KeyValue label="状态">{statusLabel(record.status)}</KeyValue>
          <KeyValue label="开始偏移">
            {record.startedAt ? formatMs(record.startedAt) : "未记录"}
          </KeyValue>
          <KeyValue label="请求">
            {record.request > 0 ? `请求 #${record.request}` : "—"}
          </KeyValue>
        </div>
        {record.kind === "assistant" && (
          <div className="grid grid-cols-2 gap-3">
            <KeyValue label="首 token 延迟">
              {ttft === undefined ? "未记录" : formatMs(ttft)}
            </KeyValue>
            <KeyValue label="解码">{decode === undefined ? "未记录" : formatMs(decode)}</KeyValue>
          </div>
        )}
      </div>
    );
  }

  if (tab === "input") {
    if (record.kind === "tool") {
      return (
        <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-all rounded-lg border border-white/5 bg-white/[0.02] p-2 font-mono text-[10px] leading-relaxed text-slate-400">
          {record.tool?.args && Object.keys(record.tool.args).length > 0
            ? previewValue(record.tool.args, 4000)
            : "未捕获参数"}
        </pre>
      );
    }
    return (
      <p className="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-slate-300">
        {record.text || record.detail || "无内容"}
      </p>
    );
  }

  if (tab === "output") {
    if (record.kind === "tool") {
      return (
        <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-all rounded-lg border border-white/5 bg-white/[0.02] p-2 font-mono text-[10px] leading-relaxed text-slate-400">
          {record.tool?.result || (record.status === "running" ? "执行中…" : "无输出")}
        </pre>
      );
    }
    return (
      <p className="max-h-[60vh] overflow-y-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed text-slate-300">
        {record.text || "无内容"}
      </p>
    );
  }

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3">
        <KeyValue label="类型">{record.label}</KeyValue>
        <KeyValue label="状态">{statusLabel(record.status)}</KeyValue>
        <KeyValue label="耗时">
          {durationLabel(record.startedAt, record.endedAt) || "未记录"}
        </KeyValue>
        <KeyValue label="请求">
          {record.request > 0 ? `请求 #${record.request}` : "—"}
        </KeyValue>
      </div>
      {record.subagent && (
        <div className="rounded-lg border border-dashed border-[#b48df5]/30 bg-[#b48df5]/[0.06] p-2">
          <p className="mb-1 text-[9px] uppercase tracking-wider text-slate-500">
            子 Agent 调用 · 内部循环
          </p>
          <div className="grid grid-cols-2 gap-2">
            <KeyValue label="技能">{record.subagent.skill}</KeyValue>
            <KeyValue label="Agent">{record.subagent.agent || "—"}</KeyValue>
            <KeyValue label="状态">{subagentStatusLabel(record.subagent.status)}</KeyValue>
            <KeyValue label="耗时">{formatMs(record.subagent.duration_ms)}</KeyValue>
            <KeyValue label="执行模式">{record.subagent.mode || "skill"}</KeyValue>
            <KeyValue label="tokens">{record.subagent.total_tokens}</KeyValue>
          </div>
          {record.subagent.error && (
            <p className="mt-1 text-[10px] leading-relaxed text-rose-300">
              {record.subagent.error}
            </p>
          )}
        </div>
      )}
      {record.intent && (
        <KeyValue label="意图">
          {INTENT_LABELS[record.intent.intent] ?? record.intent.intent} · 置信度{" "}
          {record.intent.confidence.toFixed(2)}
          {record.intent.reason ? ` · ${record.intent.reason}` : ""}
        </KeyValue>
      )}
      {(record.text || record.detail) && (
        <div>
          <p className="mb-1 text-[9px] uppercase tracking-wider text-slate-600">摘要</p>
          <p className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed text-slate-400">
            {record.text || record.detail}
          </p>
        </div>
      )}
      {record.tool?.args && Object.keys(record.tool.args).length > 0 && (
        <div>
          <p className="mb-1 text-[9px] uppercase tracking-wider text-slate-600">参数</p>
          <p className="max-h-32 overflow-y-auto break-all font-mono text-[9px] text-slate-500">
            {previewValue(record.tool.args, 1200)}
          </p>
        </div>
      )}
    </div>
  );
}

export interface TrajectoryViewProps {
  messages: ChatMessage[];
  traces: Record<string, RunTrace>;
  /** Persisted SubAgent runs of the active conversation. */
  subagents?: SubAgentRun[];
  focusMessageId?: string | null;
  sending?: boolean;
  /** Docked under the chat: the inspector becomes an overlay, never a column. */
  embedded?: boolean;
  /** Closes the embedded dock from its toolbar. */
  onClose?: () => void;
  expanded?: boolean;
  onToggleExpand?: () => void;
}

/**
 * DeepSeek-Harness-style trajectory view: a compact toolbar, a three-lane
 * overview (input / model / tools), a dense two-column ledger and a right-hand
 * record inspector.
 */
export default function TrajectoryView({
  messages,
  traces,
  subagents = [],
  focusMessageId,
  sending = false,
  embedded = false,
  onClose,
  expanded = false,
  onToggleExpand,
}: TrajectoryViewProps) {
  const subagentsByMessage = useMemo(() => {
    const map = new Map<string, SubAgentRun[]>();
    for (const run of subagents) {
      if (!run.message_id) continue;
      const list = map.get(run.message_id);
      if (list) list.push(run);
      else map.set(run.message_id, [run]);
    }
    return map;
  }, [subagents]);
  const turns = useMemo(
    () => buildTurns(messages, traces, subagentsByMessage),
    [messages, traces, subagentsByMessage],
  );
  const [query, setQuery] = useState("");
  /** 记录类型快捷筛选，长会话里比全文搜索更直接。 */
  const [kindFilter, setKindFilter] = useState<"all" | "step" | "tool" | "error">("all");
  /** 主区二选一：时间轨迹账本 / 步骤调试（运行图 + 回放）。 */
  const [pane, setPane] = useState<"trace" | "debug">("trace");
  /** 调试游标（allRecords 下标）；null 表示全部完成。 */
  const [cursor, setCursor] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [actualDuration, setActualDuration] = useState(true);
  const [actualTime, setActualTime] = useState(true);
  const [collapsedTurns, setCollapsedTurns] = useState<Set<number>>(new Set());
  const [callsCollapsed, setCallsCollapsed] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<DetailTab>("overview");
  // Right sidebar shows the spawn graph until a record is inspected.
  const [sidebarTab, setSidebarTab] = useState<"graph" | "details">("graph");
  // Narrow screens hide the sidebar by default; this opens it as an overlay.
  const [showGraph, setShowGraph] = useState(false);
  const [range, setRange] = useState<{ start: number; end: number } | null>(null);
  const [follow, setFollow] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);

  const allRecords = useMemo(
    () =>
      turns.flatMap((turn) => [
        ...(turn.user ? [turn.user] : []),
        ...(turn.assistant ? [turn.assistant] : []),
        ...turn.steps,
        ...turn.tools,
      ]),
    [turns],
  );
  const selected = allRecords.find((record) => record.key === selectedKey) ?? null;

  // 回放序列：主链记录 + 子 Agent 内部循环的每个步骤，游标可以走进循环。
  const replay = useMemo(() => buildReplay(allRecords), [allRecords]);
  const lastIndex = replay.length - 1;
  const stepCount = replay.length;
  const effectiveCursor = cursor === null ? lastIndex : cursor;
  const currentItem = replay[effectiveCursor];

  const recordOrder = useMemo(() => {
    const map = new Map<string, number>();
    replay.forEach((item, index) => map.set(item.key, index));
    return map;
  }, [replay]);

  /** 主链视角的游标：泳道和运行状态仍按主链记录计数。 */
  const mainCursor = useMemo(() => {
    let index = -1;
    for (let i = 0; i <= effectiveCursor && i < replay.length; i += 1) {
      if (replay[i].kind === "record") index += 1;
    }
    return index;
  }, [replay, effectiveCursor]);

  /** 当前步骤：主链记录，或子 Agent 内部循环里的某一步。 */
  const currentRecord = useMemo<LedgerRecord | undefined>(() => {
    if (!currentItem) return undefined;
    if (currentItem.kind === "record") return currentItem.record;
    const parent = currentItem.record;
    const step = currentItem.step;
    const detail =
      step.detail ||
      (step.tool
        ? `${previewValue(step.tool.args, 200)}${
            step.tool.result ? ` → ${step.tool.result}` : ""
          }`
        : "");
    const status =
      step.status === "running"
        ? "active"
        : step.status === "error"
          ? "error"
          : step.status === "skipped"
            ? "skipped"
            : "done";
    return {
      ...parent,
      key: currentItem.key,
      kind: step.kind === "tool" ? "tool" : "step",
      label: `${parent.agentName || parent.label} · ${step.label}`,
      status: innerStatus(step.status),
      startedAt: undefined,
      endedAt: undefined,
      detail,
      text: undefined,
      usage: undefined,
      subagent: undefined,
      tool: step.tool
        ? {
            id: -1,
            name: step.tool.name,
            args: step.tool.args,
            status: step.status === "error" ? "error" : "ok",
            result: step.tool.result,
          }
        : undefined,
      step: {
        key: "subagent-inner",
        label: step.label,
        status,
        detail,
      },
      searchText: step.label,
    };
  }, [currentItem]);

  /** 游标处的运行状态（用现有记录聚合，等价于调试器的 State）。 */
  const debugState = useMemo(() => {
    const build = (index: number) => {
      let messages = 0;
      let steps = 0;
      let tools = 0;
      let citations = 0;
      let tokens = 0;
      let subagents = 0;
      for (const record of allRecords.slice(0, index + 1)) {
        if (record.kind === "user" || record.kind === "assistant") messages += 1;
        if (record.kind === "step") steps += 1;
        if (record.kind === "tool") tools += 1;
        if (record.kind === "assistant") {
          citations += record.citations?.length ?? 0;
          tokens += record.usage?.total_tokens ?? 0;
        }
        if (record.step?.key === "skill") subagents += 1;
      }
      return { messages, steps, tools, citations, tokens, subagents };
    };
    const current = build(mainCursor);
    const prev = mainCursor > 0 ? build(mainCursor - 1) : null;
    return { current, prev };
  }, [allRecords, mainCursor]);

  /** 检查点：每轮提问/回答与每个子 Agent 刚开始的位置，可点击跳转。 */
  const checkpoints = useMemo(() => {
    const list: { key: string; label: string; index: number }[] = [];
    for (const turn of turns) {
      if (turn.user) {
        list.push({
          key: `ck-user-${turn.index}`,
          label: `第 ${turn.index} 轮 · 提问`,
          index: recordOrder.get(turn.user.key) ?? 0,
        });
      }
      if (turn.assistant) {
        list.push({
          key: `ck-answer-${turn.index}`,
          label: `第 ${turn.index} 轮 · 回答`,
          index: recordOrder.get(turn.assistant.key) ?? 0,
        });
      }
      for (const step of turn.steps) {
        if (step.step?.key !== "skill") continue;
        list.push({
          key: `ck-agent-${step.key}`,
          label: `子 Agent · ${step.agentName || step.label}`,
          index: recordOrder.get(step.key) ?? 0,
        });
      }
    }
    return list.sort((a, b) => a.index - b.index);
  }, [turns, recordOrder]);

  const cursorRef = useRef<number | null>(null);
  cursorRef.current = cursor;

  // 自动播放：每 450ms 前进一步，到最后一步停下。
  useEffect(() => {
    if (!playing || lastIndex < 0) return;
    const timer = window.setInterval(() => {
      const current = cursorRef.current ?? -1;
      if (current >= lastIndex) {
        setCursor(lastIndex);
        setPlaying(false);
        return;
      }
      setCursor(current + 1);
    }, 450);
    return () => window.clearInterval(timer);
  }, [playing, lastIndex]);

  const togglePlayback = useCallback(() => {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (lastIndex < 0) return;
    if (cursor === null || cursor >= lastIndex) setCursor(0);
    setPlaying(true);
  }, [playing, cursor, lastIndex]);

  const [viewport, setViewport] = useState({ top: 0, height: 600 });
  const needle = query.trim().toLowerCase();

  /** Flattens visible turns into fixed-height rows for windowed rendering. */
  const rows = useMemo<VirtualRow[]>(() => {
    const visible = (record: LedgerRecord): boolean => {
      if (needle && !record.searchText.toLowerCase().includes(needle)) return false;
      if (kindFilter === "step" && record.kind !== "step") return false;
      if (kindFilter === "tool" && record.kind !== "tool") return false;
      if (kindFilter === "error" && record.status !== "error") return false;
      if (range) {
        if (!record.startedAt || !record.endedAt) return false;
        if (record.endedAt < range.start || record.startedAt > range.end) return false;
      }
      return true;
    };
    const recordRow = (record: LedgerRecord): VirtualRow => ({
      key: `row:${record.key}`,
      kind: "record",
      record,
      height: RECORD_HEIGHT,
    });
    const out: VirtualRow[] = [];
    for (const turn of turns) {
      const user = turn.user && visible(turn.user) ? turn.user : undefined;
      const assistant =
        turn.assistant && visible(turn.assistant) ? turn.assistant : undefined;
      const steps = turn.steps.filter(visible);
      const tools = turn.tools.filter(visible);
      if (!user && !assistant && steps.length === 0 && tools.length === 0) continue;
      const collapsed = collapsedTurns.has(turn.index);
      out.push({
        key: `turn:${turn.index}`,
        kind: "turn",
        turn,
        stepCount: steps.length,
        toolCount: tools.length,
        height: TURN_HEIGHT,
      });
      if (collapsed) {
        out.push({
          key: `turn:${turn.index}:hint`,
          kind: "hint",
          text: `… ${steps.length} 个步骤 · ${tools.length} 个工具调用`,
          height: HINT_HEIGHT,
          indent: false,
        });
        continue;
      }
      out.push({
        key: `turn:${turn.index}:group:msg`,
        kind: "group",
        title: "消息",
        description: durationLabel(turn.startedAt, turn.endedAt) || undefined,
        height: GROUP_HEIGHT,
      });
      if (user) out.push(recordRow(user));
      if (assistant) out.push(recordRow(assistant));
      if (steps.length > 0) {
        out.push({
          key: `turn:${turn.index}:group:steps`,
          kind: "group",
          title: "步骤",
          description: `${steps.length} 项`,
          height: GROUP_HEIGHT,
        });
        steps.forEach((step) => out.push(recordRow(step)));
      }
      if (tools.length > 0) {
        out.push({
          key: `turn:${turn.index}:group:tools`,
          kind: "group",
          title: "工具",
          description: `${tools.length} 个`,
          height: GROUP_HEIGHT,
        });
        if (callsCollapsed) {
          out.push({
            key: `turn:${turn.index}:tools:hint`,
            kind: "hint",
            text: `… ${tools.length} 个工具调用`,
            height: HINT_HEIGHT,
            indent: true,
          });
        } else {
          tools.forEach((tool) => out.push(recordRow(tool)));
        }
      }
    }
    return out;
  }, [turns, collapsedTurns, callsCollapsed, needle, range, kindFilter]);

  const offsets = useMemo(() => {
    const values = new Array<number>(rows.length);
    let sum = 0;
    for (let i = 0; i < rows.length; i += 1) {
      values[i] = sum;
      sum += rows[i].height;
    }
    return values;
  }, [rows]);
  const totalHeight = offsets.length
    ? offsets[offsets.length - 1] + rows[rows.length - 1].height
    : 0;
  const viewTop = Math.max(0, viewport.top - OVERSCAN * RECORD_HEIGHT);
  const viewBottom = viewport.top + viewport.height + OVERSCAN * RECORD_HEIGHT;
  const startIndex = lowerBound(offsets, viewTop);
  let endIndex = startIndex;
  while (endIndex < rows.length && offsets[endIndex] < viewBottom) endIndex += 1;
  const visibleRows = rows.slice(startIndex, endIndex);

  const focusKey = focusMessageId ? `msg:${focusMessageId}` : null;
  const lastFocusRef = useRef<string | null>(null);

  const scrollToRecord = useCallback(
    (key: string) => {
      const index = rows.findIndex(
        (row) => row.kind === "record" && row.record.key === key,
      );
      const element = scrollRef.current;
      if (index < 0 || !element) return;
      const centered =
        offsets[index] - element.clientHeight / 2 + rows[index].height / 2;
      const max = Math.max(0, element.scrollHeight - element.clientHeight);
      element.scrollTop = Math.max(0, Math.min(centered, max));
      setViewport({ top: element.scrollTop, height: element.clientHeight || 600 });
      setFollow(false);
    },
    [rows, offsets],
  );

  const selectRecord = useCallback((key: string) => {
    setSelectedKey(key);
    setDetailTab("overview");
    setSidebarTab("details");
  }, []);

  useEffect(() => {
    if (!focusKey) return;
    setCollapsedTurns(new Set());
    // 内嵌面板默认保持账本可见，打开某条记录的详情交给用户点击。
    if (!embedded) setSelectedKey(focusKey);
    setDetailTab("overview");
  }, [focusKey, embedded]);

  // 跳转到某一轮：展开该轮并滚动定位，不弹出详情浮层以免遮住账本。
  const jumpToTurn = useCallback(
    (index: number) => {
      const turn = turns.find((item) => item.index === index);
      const key = turn?.assistant?.key ?? turn?.user?.key;
      if (!key) return;
      setCollapsedTurns((prev) => {
        if (!prev.has(index)) return prev;
        const next = new Set(prev);
        next.delete(index);
        return next;
      });
      if (kindFilter !== "all") setKindFilter("all");
      if (query) setQuery("");
      window.requestAnimationFrame(() => scrollToRecord(key));
    },
    [turns, kindFilter, query, scrollToRecord],
  );

  // Records outside the rendered window still scroll into view: centering uses
  // the prefix offsets, then the scroll handler mounts the target row.
  useEffect(() => {
    if (!focusKey || lastFocusRef.current === focusKey) return;
    if (!rows.some((row) => row.kind === "record" && row.record.key === focusKey)) return;
    lastFocusRef.current = focusKey;
    const frame = window.requestAnimationFrame(() => scrollToRecord(focusKey));
    return () => window.cancelAnimationFrame(frame);
  }, [focusKey, rows, scrollToRecord]);

  // Track the scroll window; ResizeObserver keeps it in sync with the panel
  // splitter and window resizes.
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const update = () =>
      setViewport({ top: element.scrollTop, height: element.clientHeight || 600 });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!follow) return;
    const element = scrollRef.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
    setViewport({ top: element.scrollTop, height: element.clientHeight || 600 });
  }, [messages, traces, follow, totalHeight]);

  // Filtering or collapsing can shrink the ledger under the current offset.
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const max = Math.max(0, element.scrollHeight - element.clientHeight);
    if (element.scrollTop > max) {
      element.scrollTop = max;
      setViewport({ top: max, height: element.clientHeight || 600 });
    }
  }, [totalHeight]);

  const onScroll = () => {
    const element = scrollRef.current;
    if (!element) return;
    setFollow(element.scrollHeight - element.scrollTop - element.clientHeight < 48);
    setViewport({ top: element.scrollTop, height: element.clientHeight || 600 });
  };

  const totalUsage = useMemo(
    () =>
      turns.reduce(
        (acc, turn) => ({
          prompt: acc.prompt + (turn.usage?.prompt_tokens ?? 0),
          completion: acc.completion + (turn.usage?.completion_tokens ?? 0),
          total: acc.total + (turn.usage?.total_tokens ?? 0),
        }),
        { prompt: 0, completion: 0, total: 0 },
      ),
    [turns],
  );

  const flow = useMemo(() => buildFlow(turns), [turns]);

  const recordCount = allRecords.length;

  const allCollapsed = turns.length > 0 && turns.every((turn) => collapsedTurns.has(turn.index));
  const toggleAllTurns = () => {
    if (allCollapsed) setCollapsedTurns(new Set());
    else setCollapsedTurns(new Set(turns.map((turn) => turn.index)));
  };

  if (turns.length === 0) {
    return (
      <p className={`${embedded ? "py-10" : "py-16"} text-center text-[11px] text-slate-500`}>
        暂无运行记录。先在对话中提问，这里会按轮次记录消息、检索、生成、工具调用与耗时。
      </p>
    );
  }

  // Embedded panels have no room for a permanent inspector column; the
  // inspector only slides over the ledger when a record is opened. 调试视图自带
  // 右侧检查器，因此不再叠加浮层。
  const asideVisibility =
    pane === "debug"
      ? "hidden"
      : selected || showGraph
        ? embedded
          ? "absolute flex"
          : "absolute flex lg:static"
        : embedded
          ? "hidden"
          : "hidden lg:flex";

  return (
    <div className="dsh-traj flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
      {/* Compact toolbar */}
      <div className="dsh-toolbar flex h-9 shrink-0 items-center gap-1 border-b border-white/5 px-2">
        <div
          className={`flex min-w-0 flex-1 items-center overflow-x-auto [scrollbar-width:none] ${
            embedded ? "gap-0.5" : "gap-1"
          }`}
        >
        {embedded && (
          <>
            <span className="mr-1 shrink-0 text-[11px] text-slate-200">运行轨迹</span>
            <div className="mr-1 flex shrink-0 items-center rounded-md border border-white/10 bg-black/20 p-0.5">
              {(
                [
                  { key: "trace", label: "轨迹" },
                  { key: "debug", label: "调试" },
                ] as const
              ).map((item) => (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => {
                    setPane(item.key);
                    // 调试视图信息量大，首次进入时顺手最大化。
                    if (item.key === "debug" && embedded && !expanded) onToggleExpand?.();
                  }}
                  aria-pressed={pane === item.key}
                  className={`rounded px-1.5 py-0.5 text-[10px] transition ${
                    pane === item.key
                      ? "bg-accent/15 text-accent"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
            <span className="mr-1 h-4 w-px shrink-0 bg-white/10" />
          </>
        )}
        <button
          type="button"
          onClick={() => setActualDuration((value) => !value)}
          aria-pressed={actualDuration}
          title={actualDuration ? "使用实际时长" : "使用等宽操作"}
          className={`dsh-tool inline-flex h-5 shrink-0 items-center gap-1 rounded px-1.5 text-[11px] transition ${
            actualDuration ? "bg-accent/15 text-accent" : "text-slate-400 hover:bg-white/5"
          }`}
        >
          <IconClock /> 时长
        </button>
        <button
          type="button"
          onClick={() => {
            if (actualTime) setRange(null);
            setActualTime((value) => !value);
          }}
          aria-pressed={actualTime}
          title="实际时间保留空闲间隔；关闭后压缩空闲时间"
          className={`dsh-tool inline-flex h-5 shrink-0 items-center gap-1 rounded px-1.5 text-[11px] transition ${
            actualTime ? "text-accent" : "text-slate-500 hover:bg-white/5"
          }`}
        >
          <span
            className={`relative inline-block h-2.5 w-[18px] rounded-full transition ${
              actualTime ? "bg-[#5686fe]" : "bg-white/15"
            }`}
          >
            <span
              className={`absolute top-0.5 h-1.5 w-1.5 rounded-full bg-white transition-all ${
                actualTime ? "left-[9px]" : "left-0.5"
              }`}
            />
          </span>
          实际时间
        </button>
        {!embedded && <span className="mx-0.5 h-4 w-px shrink-0 bg-white/10" />}
        <button
          type="button"
          onClick={toggleAllTurns}
          title={allCollapsed ? "展开所有轮次" : "收起所有轮次"}
          className="dsh-tool inline-flex h-5 shrink-0 items-center gap-1 rounded px-1.5 text-[11px] text-slate-400 transition hover:bg-white/5"
        >
          <IconRows /> {allCollapsed ? "展开轮次" : "收起轮次"}
        </button>
        <button
          type="button"
          onClick={() => setCallsCollapsed((value) => !value)}
          title={callsCollapsed ? "展开所有调用" : "收起所有调用"}
          className={`dsh-tool inline-flex h-5 shrink-0 items-center gap-1 rounded px-1.5 text-[11px] text-slate-400 transition hover:bg-white/5 ${
            embedded ? "hidden" : ""
          }`}
        >
          <IconTool /> {callsCollapsed ? "展开调用" : "收起调用"}
        </button>
        {!embedded && (
          <span className="ml-2 hidden shrink-0 whitespace-nowrap text-[10px] text-slate-500 md:inline">
            {turns.length} 轮 · {recordCount} 条
            {totalUsage.total > 0 ? ` · ${compactTokens(totalUsage.total)} tok` : ""}
          </span>
        )}
        </div>
        {embedded && turns.length > 1 && (
          <select
            value=""
            onChange={(event) => {
              const index = Number(event.target.value);
              if (index) jumpToTurn(index);
            }}
            aria-label="跳转到指定轮次"
            className="ml-1 h-6 w-[86px] shrink-0 rounded border border-white/10 bg-white/[0.04] pl-1.5 pr-4 text-[10px] text-slate-300 outline-none"
          >
            <option value="">跳转轮次</option>
            {turns.map((turn) => (
              <option key={turn.index} value={turn.index}>
                第 {turn.index} 轮
                {turn.usage ? ` · ${compactTokens(turn.usage.total_tokens)} tok` : ""}
              </option>
            ))}
          </select>
        )}
        {embedded && (
          <select
            value={kindFilter}
            onChange={(event) =>
              setKindFilter(event.target.value as "all" | "step" | "tool" | "error")
            }
            aria-label="按记录类型筛选"
            className={`ml-1 h-6 w-[78px] shrink-0 rounded border bg-white/[0.04] pl-1.5 pr-4 text-[10px] outline-none ${
              kindFilter === "all"
                ? "border-white/10 text-slate-300"
                : "border-accent/40 text-accent"
            }`}
          >
            <option value="all">全部类型</option>
            <option value="step">仅步骤</option>
            <option value="tool">仅工具</option>
            <option value="error">仅失败</option>
          </select>
        )}
        <div className="relative ml-1 shrink-0">
          <span className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-slate-500">
            <IconSearch />
          </span>
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索"
            aria-label="搜索轨迹"
            style={embedded ? { width: 126 } : undefined}
            className="dsh-search border pl-6 pr-2 text-[11px] text-slate-200 outline-none placeholder:text-slate-500"
          />
        </div>
        {embedded && onToggleExpand && (
          <button
            type="button"
            onClick={onToggleExpand}
            aria-label={expanded ? "还原运行轨迹高度" : "最大化运行轨迹"}
            title={expanded ? "还原高度" : "最大化"}
            className="ml-1 shrink-0 rounded p-1 text-slate-500 transition hover:bg-white/5 hover:text-slate-300"
          >
            {expanded ? <IconCollapse /> : <IconExpand />}
          </button>
        )}
        {embedded && onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭运行轨迹"
            title="关闭运行轨迹"
            className="ml-0.5 shrink-0 rounded p-1 text-slate-500 transition hover:bg-white/5 hover:text-slate-300"
          >
            ×
          </button>
        )}
      </div>

      {pane === "trace" && (
        <>
          <Timeline
            turns={turns}
            actualDuration={actualDuration}
            actualTime={actualTime}
            selectedKey={selectedKey}
            onSelect={(key) => {
              selectRecord(key);
              window.requestAnimationFrame(() => scrollToRecord(key));
            }}
            onRangeChange={setRange}
            range={range}
            query={query}
          />
        </>
      )}

      <div className="relative flex min-h-0 min-w-0 flex-1">
        {pane === "debug" ? (
          <>
            <div className="min-w-0 flex-1 overflow-hidden">
              <LineageGraph
                flow={flow}
                selectedKey={selectedKey}
                cursor={effectiveCursor}
                recordOrder={recordOrder}
                onSelect={(key) => {
                  const index = recordOrder.get(key);
                  if (index !== undefined) {
                    setPlaying(false);
                    setCursor(index);
                  }
                  setSelectedKey(key);
                  setDetailTab("overview");
                }}
              />
            </div>
            <DebugInspector
              current={currentRecord}
              state={debugState}
              checkpoints={checkpoints}
              cursor={effectiveCursor}
              selected={selected}
              onSeek={(index) => {
                setPlaying(false);
                setCursor(index);
              }}
            />
          </>
        ) : (
        <div
          ref={scrollRef}
          onScroll={onScroll}
          className="dsh-ledger relative min-w-0 flex-1 overflow-auto"
        >
          <table className="w-full table-fixed border-separate border-spacing-0 text-[12px]">
            <colgroup>
              <col className="w-[84px]" />
              <col />
            </colgroup>
            <tbody>
              {startIndex > 0 && (
                <tr aria-hidden="true">
                  <td colSpan={2} className="p-0" style={{ height: offsets[startIndex] }} />
                </tr>
              )}
              {visibleRows.map((row) => {
                if (row.kind === "turn") {
                  const { turn } = row;
                  const duration = durationLabel(turn.startedAt, turn.endedAt);
                  return (
                    <tr
                      key={row.key}
                      className="h-[30px] border-t border-white/10"
                      data-turn-start={turn.index}
                      style={{ height: row.height }}
                    >
                      <td className="relative pl-2 pr-1 align-middle">
                        <span className="text-[9px] text-slate-500">#{turn.index}</span>
                      </td>
                      <td className="px-2 align-middle">
                        <div className="flex items-center gap-2 text-[11px] text-slate-400">
                          <span className="text-slate-300">
                            {turn.request > 0 ? `请求 #${turn.request}` : "用户输入"}
                          </span>
                          {duration && (
                            <span className="font-mono text-[9px] text-slate-500">{duration}</span>
                          )}
                          {turn.usage && (
                            <span className="font-mono text-[9px] text-slate-600">
                              {turn.usage.total_tokens} tok
                            </span>
                          )}
                          <span className="ml-auto text-[9px] text-slate-600">
                            {row.stepCount} 步 · {row.toolCount} 调用
                          </span>
                        </div>
                      </td>
                    </tr>
                  );
                }
                if (row.kind === "group") {
                  return (
                    <GroupRow
                      key={row.key}
                      title={row.title}
                      description={row.description}
                    />
                  );
                }
                if (row.kind === "hint") {
                  return (
                    <tr
                      key={row.key}
                      className="h-5 border-t border-white/5"
                      style={{ height: row.height }}
                    >
                      <td className="pl-2 pr-1 align-middle" />
                      <td
                        className={`py-0 align-middle text-[9px] text-slate-600 ${
                          row.indent ? "pl-6 pr-2" : "px-2"
                        }`}
                      >
                        {row.text}
                      </td>
                    </tr>
                  );
                }
                const record = row.record;
                return (
                  <RecordRow
                    key={row.key}
                    record={record}
                    selected={selectedKey === record.key}
                    onSelect={() => selectRecord(record.key)}
                  />
                );
              })}
              {endIndex < rows.length && (
                <tr aria-hidden="true">
                  <td
                    colSpan={2}
                    className="p-0"
                    style={{ height: Math.max(0, totalHeight - offsets[endIndex]) }}
                  />
                </tr>
              )}
            </tbody>
          </table>
          {rows.length === 0 && (
            <p className="px-3 py-8 text-center text-[10px] text-slate-500">
              没有匹配的记录。可切换类型筛选或清空搜索词。
            </p>
          )}
          {sending && (
            <div className="flex items-center gap-2 px-3 py-2 text-[10px] text-slate-500">
              <Spinner className="h-3 w-3" /> 正在记录本次运行…
            </div>
          )}
          {!follow && !embedded && (
            <button
              type="button"
              onClick={() => {
                setFollow(true);
                const element = scrollRef.current;
                if (element) element.scrollTop = element.scrollHeight;
              }}
              className="sticky bottom-3 left-1/2 z-10 -translate-x-1/2 rounded-full border border-white/10 bg-ink-900/95 px-3 py-1 text-[9px] text-slate-300 shadow-lg transition hover:border-accent/40 hover:text-accent"
            >
              回到最新
            </button>
          )}
        </div>
        )}

        {/* 底部坞里首行常被裁切，用一层渐变让裁切看起来是刻意的淡出。 */}
        {embedded && pane === "trace" && (
          <div className="pointer-events-none absolute inset-x-0 top-0 h-4 bg-gradient-to-b from-[#0b1220] to-transparent" />
        )}

        <aside
          className={`dsh-details inset-y-0 right-0 z-20 shrink-0 flex-col border-l shadow-2xl shadow-black/40 ${
            embedded
              ? "w-[min(90%,320px)]"
              : "w-[min(92%,380px)] lg:z-auto lg:w-[336px] lg:shadow-none xl:w-[368px]"
          } ${asideVisibility}`}
        >
          <div className="dsh-bar flex h-11 shrink-0 items-center gap-2 border-b px-2.5">
            {sidebarTab === "details" && selected ? (
              <>
                <KindTag kind={selected.kind} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[11px] text-slate-200">{selected.label}</p>
                  <p className="truncate text-[9px] text-slate-500">
                    {statusLabel(selected.status)}
                    {durationLabel(selected.startedAt, selected.endedAt)
                      ? ` · ${durationLabel(selected.startedAt, selected.endedAt)}`
                      : ""}
                    {selected.usage && selected.usage.total_tokens > 0
                      ? ` · ${selected.usage.total_tokens} tok`
                      : ""}
                    {selected.request > 0 ? ` · 请求 #${selected.request}` : ""}
                  </p>
                </div>
              </>
            ) : (
              <>
                <span className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-md border border-white/10 bg-white/5 text-slate-300">
                  <IconAgent />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[11px] text-slate-200">运行图</p>
                  <p className="truncate text-[9px] text-slate-500">
                    {flow.chain.length > 0
                      ? `${flow.chain.length} 步 · 执行顺序`
                      : "暂无执行记录"}
                  </p>
                </div>
              </>
            )}
            <div className="flex shrink-0 items-center rounded-md border border-white/10 bg-black/20 p-0.5">
              {(
                [
                  { key: "graph", label: "图" },
                  { key: "details", label: "详情" },
                ] as const
              ).map((tab) => {
                const disabled = tab.key === "details" && !selected;
                return (
                  <button
                    key={tab.key}
                    type="button"
                    disabled={disabled}
                    onClick={() => setSidebarTab(tab.key)}
                    className={`rounded px-2 py-0.5 text-[10px] transition ${
                      sidebarTab === tab.key
                        ? "bg-accent/15 text-accent"
                        : "text-slate-400 hover:text-slate-200"
                    } ${disabled ? "cursor-not-allowed opacity-40" : ""}`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>
            {(selected || showGraph) && (
              <button
                type="button"
                onClick={() => {
                  setSelectedKey(null);
                  setSidebarTab("graph");
                  setShowGraph(false);
                }}
                aria-label="关闭侧栏"
                className="shrink-0 rounded p-1 text-slate-500 transition hover:bg-white/5 hover:text-slate-300"
              >
                ×
              </button>
            )}
          </div>

          {sidebarTab === "details" && selected && (
            <>
              <div className="flex h-8 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-white/5 px-1.5 [scrollbar-width:none]">
                {detailTabs(selected).map((tab) => (
                  <button
                    key={tab.key}
                    type="button"
                    data-active={detailTab === tab.key}
                    onClick={() => setDetailTab(tab.key)}
                    className={`dsh-tab shrink-0 rounded px-2 py-1 text-[10px] transition ${
                      detailTab === tab.key
                        ? "bg-accent/15 text-accent"
                        : "text-slate-400 hover:bg-white/5"
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
              <div className="min-h-0 flex-1 overflow-auto p-3">
                <DetailBody record={selected} tab={detailTab} />
              </div>
            </>
          )}

          {sidebarTab === "details" && !selected && (
            <p className="px-3 py-10 text-center text-[10px] text-slate-500">
              在左侧选择一条记录查看详情。
            </p>
          )}

          {sidebarTab === "graph" && (
            <div className="min-h-0 flex-1 overflow-hidden">
              <LineageGraph
                flow={flow}
                selectedKey={selectedKey}
                onSelect={(key) => {
                  selectRecord(key);
                  window.requestAnimationFrame(() => scrollToRecord(key));
                }}
              />
            </div>
          )}
        </aside>
      </div>

      {pane === "debug" && (
        <>
          <DebugLanes
            records={allRecords}
            cursor={mainCursor}
            onSeek={(index) => {
              // 泳道给的是主链下标，回放游标需要换成含内部步骤的序列下标。
              const key = allRecords[index]?.key;
              const target = key ? recordOrder.get(key) : undefined;
              setPlaying(false);
              setCursor(target ?? index);
            }}
          />
          <div className="flex h-8 shrink-0 items-center gap-2 border-t border-white/5 bg-white/[0.02] px-2.5">
            <span className="shrink-0 font-mono text-[9px] text-slate-500">
              STEP {effectiveCursor + 1} / {stepCount}
            </span>
            <span className="min-w-0 max-w-[38%] shrink truncate text-[10px] text-slate-300">
              {currentRecord
                ? `${currentRecord.label} · ${
                    effectiveCursor < lastIndex ? "执行中…" : statusLabel(currentRecord.status)
                  }`
                : "—"}
            </span>
            <button
              type="button"
              onClick={() => {
                setPlaying(false);
                setCursor(0);
              }}
              aria-label="回到第一步"
              className="shrink-0 rounded px-1 text-[10px] text-slate-400 transition hover:bg-white/10 hover:text-slate-200"
            >
              ⏮
            </button>
            <button
              type="button"
              onClick={togglePlayback}
              aria-label={playing ? "暂停回放" : "开始回放"}
              className="shrink-0 rounded px-1 text-[10px] text-slate-300 transition hover:bg-white/10 hover:text-accent"
            >
              {playing ? "❚❚" : "▶"}
            </button>
            <button
              type="button"
              onClick={() => {
                setPlaying(false);
                setCursor(lastIndex);
              }}
              aria-label="跳到最后一歩"
              className="shrink-0 rounded px-1 text-[10px] text-slate-400 transition hover:bg-white/10 hover:text-slate-200"
            >
              ⏭
            </button>
            <input
              type="range"
              min={0}
              max={Math.max(lastIndex, 0)}
              step={1}
              value={effectiveCursor}
              onChange={(event) => {
                setPlaying(false);
                setCursor(Number(event.target.value));
              }}
              aria-label="步骤回放"
              className="h-1 min-w-0 flex-1 cursor-pointer accent-[#b48df5]"
            />
            <button
              type="button"
              onClick={() => {
                setPlaying(false);
                setCursor(null);
              }}
              className="shrink-0 rounded px-1 text-[9px] text-slate-500 transition hover:bg-white/5 hover:text-slate-300"
            >
              复位
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** 三条泳道的执行块：块内步数按总步数等分，游标之后的块不显示。 */
function DebugLanes({
  records,
  cursor,
  onSeek,
}: {
  records: LedgerRecord[];
  cursor: number;
  onSeek: (index: number) => void;
}) {
  const total = Math.max(records.length, 1);
  const lanes = [
    { lane: LANE_INPUT, name: "输入", tone: "#5686fe" },
    { lane: LANE_MODEL, name: "模型", tone: "#9474bc" },
    { lane: LANE_TOOL, name: "工具", tone: "#dd8629" },
  ];
  return (
    <div className="shrink-0 border-t border-white/5 px-2.5 py-1.5">
      {lanes.map((lane) => {
        const blocks: { start: number; end: number }[] = [];
        records.forEach((record, index) => {
          if (record.lane !== lane.lane) return;
          const last = blocks[blocks.length - 1];
          if (last && index === last.end + 1) last.end = index;
          else blocks.push({ start: index, end: index });
        });
        return (
          <div key={lane.lane} className="flex items-center gap-2 pb-1 last:pb-0">
            <span className="flex w-9 shrink-0 items-center gap-1 text-[9px] text-slate-500">
              <span className="h-1.5 w-1.5 rounded-full" style={{ background: lane.tone }} />
              {lane.name}
            </span>
            <div className="relative h-3.5 min-w-0 flex-1 overflow-hidden rounded border border-white/[0.06] bg-white/[0.03]">
              {blocks.map((block) => {
                if (block.start > cursor) return null;
                const visibleEnd = Math.min(cursor, block.end);
                const left = (block.start / total) * 100;
                const width = ((visibleEnd - block.start + 1) / total) * 100;
                return (
                  <button
                    key={`${lane.lane}-${block.start}`}
                    type="button"
                    onClick={() => onSeek(block.start)}
                    title={`跳到第 ${block.start + 1} 步`}
                    className="absolute top-[2px] bottom-[2px] rounded-[2px] opacity-80 transition hover:opacity-100"
                    style={{
                      left: `${left}%`,
                      width: `max(${width}%, 2px)`,
                      background: lane.tone,
                    }}
                  />
                );
              })}
              <span
                className="pointer-events-none absolute inset-y-0 w-px bg-white/70"
                style={{ left: `${(cursor / total) * 100}%` }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

interface DebugStateValues {
  messages: number;
  steps: number;
  tools: number;
  citations: number;
  tokens: number;
  subagents: number;
}

/** 调试视图右侧检查器：当前步骤 / 运行状态 / 节点详情 / 检查点。 */
function DebugInspector({
  current,
  state,
  checkpoints,
  cursor,
  selected,
  onSeek,
}: {
  current?: LedgerRecord;
  state: { current: DebugStateValues; prev: DebugStateValues | null };
  checkpoints: { key: string; label: string; index: number }[];
  cursor: number;
  selected: LedgerRecord | null;
  onSeek: (index: number) => void;
}) {
  const rows: { key: keyof DebugStateValues; label: string }[] = [
    { key: "messages", label: "消息" },
    { key: "steps", label: "步骤" },
    { key: "tools", label: "工具调用" },
    { key: "citations", label: "检索片段" },
    { key: "subagents", label: "子 Agent" },
    { key: "tokens", label: "累计 tokens" },
  ];
  return (
    <aside className="dsh-details flex w-[248px] shrink-0 flex-col border-l xl:w-[268px]">
      <div className="dsh-bar flex h-9 shrink-0 items-center gap-2 border-b px-2.5">
        <span className="text-[10px] text-slate-300">检查器</span>
        <span className="ml-auto font-mono text-[9px] text-slate-500">STEP {cursor + 1}</span>
      </div>
      <div className="min-h-0 flex-1 space-y-3 overflow-auto p-2.5">
        <section>
          <p className="mb-1 text-[9px] uppercase tracking-[0.12em] text-slate-500">当前步骤</p>
          {current ? (
            <div className="rounded-lg border border-white/[0.06] bg-white/[0.03] p-2">
              <div className="flex items-center gap-1.5">
                <KindTag kind={current.kind} className="h-4 w-4 text-[9px]" />
                <span className="min-w-0 flex-1 truncate text-[11px] text-slate-200">
                  {current.label}
                </span>
                <span className="shrink-0 text-[9px] text-slate-500">
                  {statusLabel(current.status)}
                </span>
              </div>
              <p className="mt-1 line-clamp-2 text-[9px] leading-relaxed text-slate-500">
                {current.detail || current.text || "无附加信息"}
              </p>
              <div className="mt-1 flex items-center gap-2 font-mono text-[9px] text-slate-500">
                <span>{durationLabel(current.startedAt, current.endedAt) || "无计时"}</span>
                {current.usage && current.usage.total_tokens > 0 && (
                  <span>{current.usage.total_tokens} tok</span>
                )}
                {current.request > 0 && <span>请求 #{current.request}</span>}
              </div>
            </div>
          ) : (
            <p className="text-[10px] text-slate-500">无记录。</p>
          )}
        </section>

        <section>
          <p className="mb-1 text-[9px] uppercase tracking-[0.12em] text-slate-500">
            运行状态 <span className="normal-case tracking-normal text-slate-600">本步变化高亮</span>
          </p>
          <div className="grid grid-cols-2 gap-1">
            {rows.map((row) => {
              const value = state.current[row.key];
              const changed = state.prev !== null && state.prev[row.key] !== value;
              return (
                <div
                  key={row.key}
                  className={`flex items-center gap-1.5 rounded border px-1.5 py-0.5 text-[10px] ${
                    changed
                      ? "border-amber-400/40 bg-amber-500/10 text-amber-200"
                      : "border-white/[0.06] bg-white/[0.02] text-slate-400"
                  }`}
                >
                  <span className="min-w-0 flex-1 truncate">{row.label}</span>
                  <span className="shrink-0 font-mono text-slate-100">
                    {row.key === "tokens" ? compactTokens(value) : value}
                  </span>
                </div>
              );
            })}
          </div>
        </section>

        <section>
          <p className="mb-1 text-[9px] uppercase tracking-[0.12em] text-slate-500">
            子 Agent 调用{" "}
            <span className="normal-case tracking-normal text-slate-600">内部循环</span>
          </p>
          {selected?.subagent ? (
            <div className="rounded-lg border border-dashed border-[#b48df5]/30 bg-[#b48df5]/[0.06] p-2">
              <div className="flex items-center gap-1.5">
                <span className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded bg-[#b48df5]/20 text-[9px] text-[#c9aef8]">
                  ⟳
                </span>
                <span className="min-w-0 flex-1 truncate text-[11px] text-slate-200">
                  {selected.subagent.agent || selected.subagent.skill}
                </span>
                <span className="shrink-0 text-[9px] text-slate-400">
                  {subagentStatusLabel(selected.subagent.status)}
                </span>
              </div>
              <div className="mt-1 grid grid-cols-2 gap-x-2 gap-y-0.5 font-mono text-[9px] text-slate-500">
                <span className="truncate">技能 {selected.subagent.skill}</span>
                <span className="truncate">模式 {selected.subagent.mode || "skill"}</span>
                <span>{formatMs(selected.subagent.duration_ms)}</span>
                <span>{selected.subagent.total_tokens} tok</span>
              </div>
              {selected.subagent.error && (
                <p className="mt-1 text-[9px] leading-relaxed text-rose-300">
                  {selected.subagent.error}
                </p>
              )}
              <div className="mt-1.5 flex items-center gap-1 text-[9px] text-slate-500">
                <span className="h-1 w-1 rounded-full bg-[#b48df5]" />
                调用
                <span className="h-px flex-1 bg-gradient-to-r from-[#b48df5]/60 to-[#b48df5]/10" />
                <span className="rounded bg-[#b48df5]/15 px-1 text-[8px] text-[#c9aef8]">
                  ⟳ 内部执行
                </span>
                <span className="h-px flex-1 bg-gradient-to-r from-[#b48df5]/10 to-[#b48df5]/60" />
                返回
                <span className="h-1 w-1 rounded-full bg-[#b48df5]" />
              </div>
              {(selected.subagent.steps?.length ?? 0) > 0 && (
                <div className="mt-1.5 space-y-1.5">
                  {groupRounds(selected.subagent.steps ?? []).map((group) => (
                    <div key={group.round}>
                      <div className="mb-0.5 flex items-center gap-1 text-[8px] text-[#c9aef8]">
                        <span>⟳ 第 {group.round} 轮</span>
                        <span className="h-px flex-1 bg-[#b48df5]/20" />
                        <span className="font-mono text-slate-600">
                          {group.steps.length} 步
                        </span>
                      </div>
                      <ul className="space-y-1">
                        {group.steps.map((step, index) => {
                          const isTool = step.kind === "tool";
                          return (
                            <li
                              key={`${step.key}:${index}`}
                              className="rounded border border-[#b48df5]/15 bg-white/[0.02] px-1.5 py-1"
                            >
                              <div className="flex items-center gap-1.5">
                                <span className="shrink-0 font-mono text-[8px] text-slate-600">
                                  {String(index + 1).padStart(2, "0")}
                                </span>
                                <span
                                  className={`shrink-0 rounded px-1 text-[8px] ${
                                    isTool
                                      ? "bg-amber-400/15 text-amber-300"
                                      : "bg-[#b48df5]/15 text-[#c9aef8]"
                                  }`}
                                >
                                  {isTool ? "工具" : "步骤"}
                                </span>
                                <span className="min-w-0 flex-1 truncate text-[10px] text-slate-200">
                                  {step.label}
                                </span>
                                <span className="shrink-0 text-[8px] text-slate-500">
                                  {subagentStatusLabel(step.status)}
                                </span>
                              </div>
                              {step.detail && (
                                <p className="mt-0.5 line-clamp-2 break-words text-[9px] leading-relaxed text-slate-500">
                                  {step.detail}
                                </p>
                              )}
                              {step.tool && (
                                <p className="mt-0.5 line-clamp-2 break-all font-mono text-[8px] leading-relaxed text-slate-500">
                                  {previewValue(step.tool.args, 160)}
                                  {step.tool.result ? ` → ${step.tool.result}` : ""}
                                </p>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <p className="text-[9px] leading-relaxed text-slate-500">
              在运行图里点选带 ⟳ 的节点，查看技能、Agent、耗时与内部循环。
            </p>
          )}
        </section>

        <section>
          <p className="mb-1 text-[9px] uppercase tracking-[0.12em] text-slate-500">节点详情</p>
          {selected ? (
            <div className="max-h-40 overflow-auto">
              <DetailBody record={selected} tab="overview" />
            </div>
          ) : (
            <p className="text-[9px] leading-relaxed text-slate-500">
              点击运行图节点查看输入 / 输出 / 耗时，并把游标跳到该步。
            </p>
          )}
        </section>

        <section>
          <p className="mb-1 text-[9px] uppercase tracking-[0.12em] text-slate-500">检查点</p>
          <div className="max-h-24 space-y-0.5 overflow-auto">
            {checkpoints.length === 0 ? (
              <p className="text-[10px] text-slate-500">暂无检查点。</p>
            ) : (
              checkpoints.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => onSeek(item.index)}
                  className={`flex w-full items-center gap-1.5 rounded px-1.5 py-0.5 text-left text-[10px] transition ${
                    item.index === cursor
                      ? "bg-accent/15 text-accent"
                      : "text-slate-400 hover:bg-white/5 hover:text-slate-200"
                  }`}
                >
                  <span className="shrink-0 font-mono text-[9px] text-slate-600">
                    {String(item.index + 1).padStart(2, "0")}
                  </span>
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                </button>
              ))
            )}
          </div>
        </section>
      </div>
    </aside>
  );
}

function GroupRow({ title, description }: { title: string; description?: string }) {
  return (
    <tr className="h-[22px]">
      <td className="pl-2 pr-1 align-middle text-[9px] text-slate-600">—</td>
      <td className="px-2 align-middle">
        <span className="text-[9px] uppercase tracking-[0.12em] text-slate-600">{title}</span>
        {description && (
          <span className="ml-2 text-[9px] text-slate-600">{description}</span>
        )}
      </td>
    </tr>
  );
}

function RecordRow({
  record,
  selected,
  onSelect,
}: {
  record: LedgerRecord;
  selected: boolean;
  onSelect: () => void;
}) {
  const preview =
    record.kind === "assistant" || record.kind === "user"
      ? record.text || "无内容"
      : record.kind === "tool"
        ? previewValue(record.tool?.args, 160) || "无参数"
        : record.detail || "无详情";
  const duration = durationLabel(record.startedAt, record.endedAt);
  return (
    <tr
      id={`traj-${record.key}`}
      tabIndex={0}
      data-selected={selected}
      onClick={onSelect}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onSelect();
        }
      }}
      className={`h-[30px] cursor-pointer border-t border-white/[0.04] transition ${
        selected ? "bg-accent/20" : "hover:bg-accent/10"
      }`}
    >
      <td className="relative pl-2 pr-1 align-middle">
        <div className="flex items-center gap-1">
          <KindTag kind={record.kind} className="h-[19px] w-[19px]" />
          {record.kind === "assistant" && record.request > 0 && (
            <span
              title={`请求 #${record.request}`}
              className="h-[5px] w-[5px] shrink-0 rounded-full bg-accent/70 ring-2 ring-accent/15"
            />
          )}
        </div>
      </td>
      <td className="px-2 align-middle">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={`min-w-0 flex-1 truncate ${
              record.kind === "tool"
                ? "font-mono text-[11px] text-slate-300"
                : "text-[12px] text-slate-200"
            } ${record.status === "skipped" ? "text-slate-500 line-through" : ""}`}
            title={preview}
          >
            {record.kind === "tool" ? `${record.label} ${preview}` : preview}
          </span>
          {record.status === "running" && (
            <span className="shrink-0 rounded-full bg-accent/15 px-1.5 text-[9px] text-accent">
              进行中
            </span>
          )}
          {record.status === "error" && (
            <span className="shrink-0 rounded-full bg-rose-500/15 px-1.5 text-[9px] text-rose-300">
              失败
            </span>
          )}
          {duration && <span className="shrink-0 font-mono text-[9px] text-slate-500">{duration}</span>}
          {record.usage && (
            <span className="shrink-0 font-mono text-[9px] text-slate-500">
              {record.usage.total_tokens} tok
            </span>
          )}
        </div>
      </td>
    </tr>
  );
}

function Timeline({
  turns,
  actualDuration,
  actualTime,
  selectedKey,
  onSelect,
  onRangeChange,
  range,
  query,
  playhead,
}: {
  turns: LedgerTurn[];
  actualDuration: boolean;
  actualTime: boolean;
  selectedKey: string | null;
  onSelect: (key: string) => void;
  onRangeChange: (range: { start: number; end: number } | null) => void;
  range: { start: number; end: number } | null;
  query: string;
  playhead?: number | null;
}) {
  const [zoom, setZoom] = useState<{ from: number; to: number } | null>(null);
  const [drag, setDrag] = useState<{ from: number; to: number } | null>(null);
  const dragRef = useRef<{ from: number; to: number; moved: boolean } | null>(null);

  const spans = useMemo<TimelineSpan[]>(() => {
    const list: TimelineSpan[] = [];
    for (const turn of turns) {
      if (turn.user?.startedAt) {
        const end = turn.assistant?.startedAt ?? turn.user.endedAt ?? turn.user.startedAt + 1;
        list.push({
          key: `${turn.user.key}-input`,
          recordKey: turn.user.key,
          lane: LANE_INPUT,
          label: "输入",
          start: turn.user.startedAt,
          end: Math.max(end, turn.user.startedAt + 1),
          tone: "bg-[#b48df5]",
          error: false,
        });
      }
      if (turn.assistant?.startedAt && turn.assistant.endedAt) {
        const first = turn.assistant.firstTokenAt;
        if (first && first > turn.assistant.startedAt && first < turn.assistant.endedAt) {
          list.push({
            key: `${turn.assistant.key}-ttft`,
            recordKey: turn.assistant.key,
            lane: LANE_MODEL,
            label: "首 token",
            start: turn.assistant.startedAt,
            end: first,
            tone: "bg-[#67547f]",
            error: false,
          });
          list.push({
            key: `${turn.assistant.key}-decode`,
            recordKey: turn.assistant.key,
            lane: LANE_MODEL,
            label: "解码",
            start: first,
            end: turn.assistant.endedAt,
            tone: "bg-[#9474bc]",
            error: false,
          });
        } else {
          list.push({
            key: turn.assistant.key,
            recordKey: turn.assistant.key,
            lane: LANE_MODEL,
            label: "助手",
            start: turn.assistant.startedAt,
            end: turn.assistant.endedAt,
            tone: "bg-[#9474bc]",
            error: false,
          });
        }
      }
      for (const record of [...turn.steps, ...turn.tools]) {
        if (!record.startedAt || !record.endedAt) continue;
        if (record.step?.key === "generate" || record.step?.key === "answer") continue;
        list.push({
          key: record.key,
          recordKey: record.key,
          lane: LANE_TOOL,
          label: record.label,
          start: record.startedAt,
          end: record.endedAt,
          tone:
            record.status === "error"
              ? "bg-[#ef5f5f]"
              : record.kind === "tool"
                ? "bg-[#dd8629]"
                : STAGE_TONES[record.step?.key ?? ""] ?? "bg-[#dd8629]",
          error: record.status === "error",
        });
      }
    }
    return list;
  }, [turns]);

  const bounds = useMemo(() => {
    if (spans.length === 0) return null;
    const start = Math.min(...spans.map((span) => span.start));
    const end = Math.max(...spans.map((span) => span.end));
    return { start, end: Math.max(end, start + 1) };
  }, [spans]);

  const compressed = useMemo(() => {
    const map = new Map<string, { start: number; end: number }>();
    let cursor = 0;
    for (const span of [...spans].sort((a, b) => a.start - b.start || a.end - b.end)) {
      const duration = Math.max(span.end - span.start, 1);
      map.set(span.key, { start: cursor, end: cursor + duration });
      cursor += duration;
    }
    return { map, total: Math.max(cursor, 1) };
  }, [spans]);

  const domain = useMemo(() => {
    const baseStart = actualTime ? bounds?.start ?? 0 : 0;
    const baseEnd = actualTime ? bounds?.end ?? 1 : compressed.total;
    const from = baseStart + (baseEnd - baseStart) * (zoom?.from ?? 0);
    const to = baseStart + (baseEnd - baseStart) * (zoom?.to ?? 1);
    return { start: from, end: Math.max(to, from + 1) };
  }, [actualTime, bounds, compressed.total, zoom]);
  const spanWidth = Math.max(domain.end - domain.start, 1);

  const timeOf = (span: TimelineSpan) =>
    actualTime ? { start: span.start, end: span.end } : compressed.map.get(span.key) ?? { start: 0, end: 1 };
  const position = (value: number) =>
    Math.min(Math.max(((value - domain.start) / spanWidth) * 100, 0), 100);
  const boundaries = actualTime
    ? turns
        .map((turn) => turn.startedAt)
        .filter((value): value is number => typeof value === "number")
        .map(position)
    : [];

  const beginSelect = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !actualTime) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const at = (clientX: number) =>
      Math.min(Math.max((clientX - rect.left) / Math.max(rect.width, 1), 0), 1);
    const start = at(event.clientX);
    dragRef.current = { from: start, to: start, moved: false };
    setDrag({ from: start, to: start });
    const move = (moveEvent: MouseEvent) => {
      const current = dragRef.current;
      if (!current) return;
      const point = at(moveEvent.clientX);
      current.from = Math.min(start, point);
      current.to = Math.max(start, point);
      current.moved = current.to - current.from > 0.008;
      setDrag({ from: current.from, to: current.to });
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      const current = dragRef.current;
      dragRef.current = null;
      setDrag(null);
      if (current?.moved) {
        onRangeChange({
          start: domain.start + current.from * spanWidth,
          end: domain.start + current.to * spanWidth,
        });
      }
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  const zoomAt = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (!actualTime || !bounds) return;
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    const fraction = Math.min(
      Math.max((event.clientX - rect.left) / Math.max(rect.width, 1), 0),
      1,
    );
    const current = zoom ?? { from: 0, to: 1 };
    const factor = event.deltaY < 0 ? 0.8 : 1.25;
    let from = fraction - (fraction - current.from) * factor;
    let to = fraction + (current.to - fraction) * factor;
    if (to - from < 0.05) {
      const mid = (from + to) / 2;
      from = Math.max(0, mid - 0.025);
      to = Math.min(1, mid + 0.025);
    }
    if (from <= 0 && to >= 1) setZoom(null);
    else setZoom({ from: Math.max(0, from), to: Math.min(1, to) });
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setDrag(null);
      onRangeChange(null);
      setZoom(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // onRangeChange is a stable state setter from the parent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (spans.length === 0 || !bounds) {
    return (
      <div className="dsh-timeline flex h-[44px] shrink-0 items-center justify-center border-b text-[10px] text-[#81858c]">
        无计时数据。历史会话未记录各阶段耗时。
      </div>
    );
  }

  const selectionLeft = drag
    ? drag.from * 100
    : range && actualTime
      ? position(range.start)
      : null;
  const selectionWidth = drag
    ? (drag.to - drag.from) * 100
    : range && actualTime
      ? Math.max(position(range.end) - position(range.start), 0.4)
      : 0;

  return (
    <section className="dsh-timeline h-[44px] shrink-0 border-b">
      <div className="grid h-[43px] grid-cols-[38px_minmax(0,1fr)]">
        <div className="flex flex-col justify-around border-r border-white/5 py-1 pr-1.5">
          {LANE_LABELS.map((label) => (
            <span key={label} className="text-right text-[9px] leading-none text-slate-500">
              {label}
            </span>
          ))}
        </div>
        <div
          className="relative cursor-crosshair overflow-hidden"
          onMouseDown={beginSelect}
          onWheel={zoomAt}
          onContextMenu={(event) => {
            event.preventDefault();
            if (zoom) setZoom(null);
            else onRangeChange(null);
          }}
        >
          <div className="absolute inset-y-[5px] left-0 right-0">
            {LANE_LABELS.map((label, lane) => (
              <div
                key={label}
                className="absolute left-0 right-0 h-[6px] rounded-[3px] bg-white/[0.045]"
                style={{ top: lane * 12 }}
              />
            ))}
          </div>
          {boundaries.map((left, index) => (
            <span
              key={index}
              className="pointer-events-none absolute inset-y-0 w-px bg-white/[0.09]"
              style={{ left: `${left}%` }}
            />
          ))}
          {spans.map((span) => {
            const timing = timeOf(span);
            const dimmed =
              query.length > 0 &&
              !`${span.label} ${span.recordKey}`.toLowerCase().includes(query.toLowerCase());
            // 回放游标之后的片段同样淡化，保留结构但不干扰当前进度。
            const future = playhead != null && span.start > playhead;
            const left = position(timing.start);
            const width = actualDuration
              ? Math.max(position(timing.end) - left, 0.4)
              : 0.9;
            return (
              <button
                key={span.key}
                type="button"
                title={`${span.label} · +${formatMs(timing.start - (actualTime ? bounds.start : 0))} · ${formatMs(timing.end - timing.start)}`}
                onMouseDown={(event) => event.stopPropagation()}
                onClick={() => onSelect(span.recordKey)}
                className={`absolute h-[6px] rounded-[3px] transition ${span.tone} ${
                  selectedKey === span.recordKey
                    ? "opacity-100 ring-2 ring-accent/60"
                    : dimmed || future
                      ? "opacity-15"
                      : "opacity-[0.65] hover:opacity-100"
                } ${span.error ? "bg-[#ef5f5f]" : ""}`}
                style={{
                  left: `${left}%`,
                  width: `${width}%`,
                  top: span.lane * 12,
                }}
              />
            );
          })}
          {playhead != null && (
            <span
              className="pointer-events-none absolute inset-y-0 w-px bg-accent/80"
              style={{ left: `${position(playhead)}%` }}
            />
          )}
          {/* Faint dividers keep one long span from reading as a solid stripe. */}
          <div className="pointer-events-none absolute inset-0">
            {Array.from({ length: 7 }, (_, index) => (
              <span
                key={`tick-${index}`}
                className="absolute inset-y-[3px] w-px bg-black/25"
                style={{ left: `${((index + 1) / 8) * 100}%` }}
              />
            ))}
          </div>
          {selectionLeft !== null && (
            <span
              className="pointer-events-none absolute inset-y-0 border-x border-accent/70 bg-accent/10"
              style={{ left: `${selectionLeft}%`, width: `${selectionWidth}%` }}
            />
          )}
        </div>
      </div>
      {(range || zoom) && (
        <div className="flex items-center gap-2 px-2 pb-0.5 text-[8px] text-slate-600">
          {range && actualTime && (
            <button
              type="button"
              onClick={() => onRangeChange(null)}
              className="rounded border border-white/10 px-1 text-slate-400 hover:border-accent/40 hover:text-accent"
            >
              清除区间
            </button>
          )}
          <span>拖动框选 · 滚轮缩放 · 右键重置 · Esc 清除</span>
        </div>
      )}
    </section>
  );
}
