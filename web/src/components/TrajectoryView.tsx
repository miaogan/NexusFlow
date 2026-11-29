import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type WheelEvent as ReactWheelEvent,
} from "react";

import type {
  ChatMessage,
  ChatUsage,
  Citation,
  IntentInfo,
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

interface LedgerRecord {
  key: string;
  kind: RecordKind;
  label: string;
  status: RecordStatus;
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
  messageId: string;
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

interface TimelineBlock {
  key: string;
  recordKey: string;
  label: string;
  start: number;
  end: number;
  tone: string;
}

interface TimelineRow {
  key: string;
  label: string;
  blocks: TimelineBlock[];
}

const STREAMING_PREFIX = "__streaming__";

const STEP_TONES: Record<string, string> = {
  intent: "bg-amber-400/70",
  skill: "bg-teal-400/70",
  retrieve: "bg-sky-400/70",
  reasoning: "bg-violet-400/70",
  generate: "bg-accent/70",
  answer: "bg-emerald-400/70",
  approval: "bg-rose-400/70",
};

function statusOf(step: RunStep, finished: boolean): RecordStatus {
  if (step.status === "active") return finished ? "done" : "running";
  return step.status;
}

function recordStatusLabel(status: RecordStatus): string {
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

function statusClasses(status: RecordStatus): string {
  switch (status) {
    case "running":
      return "bg-accent/10 text-accent";
    case "pending":
      return "bg-white/5 text-slate-400";
    case "skipped":
      return "bg-white/5 text-slate-500";
    case "error":
      return "bg-rose-500/10 text-rose-300";
    default:
      return "bg-emerald-500/10 text-emerald-300";
  }
}

function buildTurns(
  messages: ChatMessage[],
  traces: Record<string, RunTrace>,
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
        text: message.content,
        messageId: message.id,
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
    turn.usage = effectiveTrace?.usage;
    turn.assistant = {
      key: `msg:${message.id}`,
      kind: "assistant",
      label: "助手",
      status: streaming && !effectiveTrace?.endedAt ? "running" : "done",
      startedAt: turn.startedAt,
      endedAt: turn.endedAt,
      text: message.content,
      citations: message.citations,
      usage: effectiveTrace?.usage,
      intent: effectiveTrace?.intent,
      firstTokenAt: effectiveTrace?.firstTokenAt,
      messageId: message.id,
      searchText: [
        message.content,
        ...(message.citations ?? []).map((citation) => citation.meta?.file_name ?? ""),
      ].join("\n"),
    };
    turn.steps = (effectiveTrace?.steps ?? []).map((step, index) => ({
      key: `step:${message.id}:${step.key}`,
      kind: "step",
      label: step.label,
      status: statusOf(step, finished),
      startedAt: step.startedAt,
      endedAt: step.endedAt,
      detail: step.detail,
      step,
      stepIndex: index,
      messageId: message.id,
      searchText: `${step.label}\n${step.detail ?? ""}`,
    }));
    turn.tools = (effectiveTrace?.tools ?? []).map((tool) => ({
      key: `tool:${message.id}:${tool.id}`,
      kind: "tool",
      label: tool.name,
      status:
        tool.status === "ok"
          ? "done"
          : tool.status === "error"
            ? "error"
            : "running",
      startedAt: tool.startedAt,
      endedAt: tool.endedAt,
      tool,
      messageId: message.id,
      searchText: `${tool.name}\n${previewValue(tool.args, 400)}\n${tool.result ?? ""}`,
    }));
    current = null;
  }
  return turns;
}

function TurnIcon({ kind }: { kind: RecordKind }) {
  const text =
    kind === "user" ? "U" : kind === "assistant" ? "A" : kind === "tool" ? "T" : "S";
  const tone =
    kind === "user"
      ? "border-slate-500/40 bg-slate-500/10 text-slate-300"
      : kind === "assistant"
        ? "border-accent/40 bg-accent/10 text-accent"
        : kind === "tool"
          ? "border-fuchsia-400/40 bg-fuchsia-500/10 text-fuchsia-300"
          : "border-sky-400/40 bg-sky-500/10 text-sky-300";
  return (
    <span
      className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md border text-[9px] font-semibold ${tone}`}
    >
      {text}
    </span>
  );
}

function KeyValue({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="text-[9px] uppercase tracking-wider text-slate-600">{label}</p>
      <div className="mt-0.5 break-words text-[10px] text-slate-400">{children}</div>
    </div>
  );
}

function RecordInspector({ record }: { record: LedgerRecord }) {
  if (record.kind === "user") {
    return (
      <div className="space-y-2">
        <p className="whitespace-pre-wrap text-[11px] leading-relaxed text-slate-300">
          {record.text}
        </p>
      </div>
    );
  }

  if (record.kind === "assistant") {
    const ttft =
      record.startedAt && record.firstTokenAt
        ? record.firstTokenAt - record.startedAt
        : undefined;
    const decode =
      record.firstTokenAt && record.endedAt
        ? record.endedAt - record.firstTokenAt
        : undefined;
    const images = Array.from(
      new Set(
        (record.citations ?? []).flatMap((citation) => parseImageUrls(citation.meta)),
      ),
    );
    return (
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-2">
          <KeyValue label="状态">{recordStatusLabel(record.status)}</KeyValue>
          <KeyValue label="总时长">
            {durationLabel(record.startedAt, record.endedAt) || "未记录"}
          </KeyValue>
          <KeyValue label="首 token 延迟">
            {ttft === undefined ? "未记录" : formatMs(ttft)}
          </KeyValue>
          <KeyValue label="解码">
            {decode === undefined ? "未记录" : formatMs(decode)}
          </KeyValue>
          <KeyValue label="输入 tokens">
            {record.usage?.prompt_tokens ?? "未报告"}
          </KeyValue>
          <KeyValue label="输出 tokens">
            {record.usage?.completion_tokens ?? "未报告"}
          </KeyValue>
        </div>
        {record.intent && (
          <KeyValue label="意图">
            {INTENT_LABELS[record.intent.intent] ?? record.intent.intent} · 置信度{" "}
            {record.intent.confidence.toFixed(2)}
            {record.intent.reason ? ` · ${record.intent.reason}` : ""}
          </KeyValue>
        )}
        <div>
          <p className="mb-1 text-[9px] uppercase tracking-wider text-slate-600">回答</p>
          <p className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed text-slate-300">
            {record.text || "无内容"}
          </p>
        </div>
        {(record.citations?.length ?? 0) > 0 && (
          <div>
            <p className="mb-1 text-[9px] uppercase tracking-wider text-slate-600">
              引用 · {record.citations?.length}
            </p>
            <div className="space-y-1">
              {record.citations?.map((citation, index) => (
                <div
                  key={`${citation.chunk_id}-${index}`}
                  className="flex items-center gap-2 rounded-md border border-white/5 bg-white/[0.02] px-2 py-1"
                >
                  <span className="rounded bg-accent/10 px-1 text-[8px] text-accent">
                    [{index + 1}]
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[10px] text-slate-400">
                    {citation.meta?.file_name || citation.chunk_id}
                  </span>
                  <span className="font-mono text-[8px] text-slate-500">
                    {Number.isFinite(citation.score) ? citation.score.toFixed(3) : "-"}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
        {images.length > 0 && <MediaGallery urls={images} />}
      </div>
    );
  }

  if (record.kind === "tool") {
    return (
      <div className="space-y-2">
        <div className="grid grid-cols-3 gap-2">
          <KeyValue label="状态">{recordStatusLabel(record.status)}</KeyValue>
          <KeyValue label="耗时">
            {durationLabel(record.startedAt, record.endedAt) || "未记录"}
          </KeyValue>
          <KeyValue label="工具">{record.label}</KeyValue>
        </div>
        <div>
          <p className="mb-1 text-[9px] uppercase tracking-wider text-slate-600">参数</p>
          <p className="max-h-32 overflow-y-auto break-all rounded-md border border-white/5 bg-white/[0.02] p-2 font-mono text-[9px] text-slate-400">
            {record.tool?.args && Object.keys(record.tool.args).length > 0
              ? previewValue(record.tool.args, 2000)
              : "未捕获参数"}
          </p>
        </div>
        <div>
          <p className="mb-1 text-[9px] uppercase tracking-wider text-slate-600">结果</p>
          <p className="max-h-40 overflow-y-auto break-all rounded-md border border-white/5 bg-white/[0.02] p-2 font-mono text-[9px] text-slate-400">
            {record.tool?.result || (record.status === "running" ? "执行中…" : "无输出")}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="grid grid-cols-2 gap-2">
      <KeyValue label="状态">{recordStatusLabel(record.status)}</KeyValue>
      <KeyValue label="耗时">
        {durationLabel(record.startedAt, record.endedAt) || "未记录"}
      </KeyValue>
      <KeyValue label="步骤">
        {record.stepIndex === undefined ? "-" : `第 ${record.stepIndex + 1} 步`}
      </KeyValue>
      <KeyValue label="详情">{record.detail || "无详情"}</KeyValue>
    </div>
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
        ? previewValue(record.tool?.args, 120) || "无参数"
        : record.detail || "无详情";
  return (
    <div id={`traj-${record.key}`}>
      <button
        type="button"
        onClick={onSelect}
        className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition ${
          selected ? "bg-accent/[0.06] ring-1 ring-accent/20" : "hover:bg-white/[0.04]"
        }`}
      >
        <TurnIcon kind={record.kind} />
        <span className="w-10 shrink-0 text-[9px] text-slate-500">
          {record.kind === "step" && record.stepIndex !== undefined
            ? `第 ${record.stepIndex + 1} 步`
            : record.label}
        </span>
        <span className="min-w-0 flex-1 truncate text-[11px] text-slate-300">
          {record.kind === "assistant"
            ? preview
            : record.kind === "user"
              ? preview
              : record.kind === "tool"
                ? `${record.label} ${preview}`
                : `${record.label}${record.detail ? ` · ${record.detail}` : ""}`}
        </span>
        <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[8px] ${statusClasses(record.status)}`}>
          {recordStatusLabel(record.status)}
        </span>
        {durationLabel(record.startedAt, record.endedAt) && (
          <span className="shrink-0 font-mono text-[9px] text-slate-500">
            {durationLabel(record.startedAt, record.endedAt)}
          </span>
        )}
        {record.usage && (
          <span className="shrink-0 font-mono text-[8px] text-slate-600">
            {record.usage.total_tokens} tok
          </span>
        )}
        <svg
          className={`h-3 w-3 shrink-0 text-slate-600 transition-transform ${selected ? "rotate-180" : ""}`}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>
      {selected && (
        <div className="mb-1.5 ml-7 rounded-lg border border-white/5 bg-white/[0.02] p-2.5">
          <RecordInspector record={record} />
        </div>
      )}
    </div>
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
}: {
  turns: LedgerTurn[];
  actualDuration: boolean;
  actualTime: boolean;
  selectedKey: string | null;
  onSelect: (key: string) => void;
  onRangeChange: (range: { start: number; end: number } | null) => void;
  range: { start: number; end: number } | null;
  query: string;
}) {
  const [zoom, setZoom] = useState<{ from: number; to: number } | null>(null);
  const [drag, setDrag] = useState<{ from: number; to: number } | null>(null);
  const dragRef = useRef<{ from: number; to: number; moved: boolean } | null>(null);

  const rawRows = useMemo<TimelineRow[]>(() => {
    const rows: TimelineRow[] = [];
    for (const turn of turns) {
      if (turn.assistant?.startedAt && turn.assistant.endedAt) {
        const blocks: TimelineBlock[] = [];
        const first = turn.assistant.firstTokenAt;
        if (first && first > turn.assistant.startedAt && first < turn.assistant.endedAt) {
          blocks.push({
            key: `${turn.assistant.key}-ttft`,
            recordKey: turn.assistant.key,
            label: "首 token",
            start: turn.assistant.startedAt,
            end: first,
            tone: "bg-amber-400/70",
          });
          blocks.push({
            key: `${turn.assistant.key}-decode`,
            recordKey: turn.assistant.key,
            label: "解码",
            start: first,
            end: turn.assistant.endedAt,
            tone: "bg-accent/70",
          });
        } else {
          blocks.push({
            key: turn.assistant.key,
            recordKey: turn.assistant.key,
            label: turn.assistant.label,
            start: turn.assistant.startedAt,
            end: turn.assistant.endedAt,
            tone: "bg-accent/70",
          });
        }
        rows.push({ key: `row-${turn.index}-assistant`, label: `第 ${turn.index} 轮 · 助手`, blocks });
      }
      for (const step of turn.steps) {
        if (!step.startedAt || !step.endedAt) continue;
        rows.push({
          key: `row-${step.key}`,
          label: `第 ${turn.index} 轮 · ${step.label}`,
          blocks: [
            {
              key: step.key,
              recordKey: step.key,
              label: step.label,
              start: step.startedAt,
              end: step.endedAt,
              tone: STEP_TONES[step.step?.key ?? ""] ?? "bg-sky-400/70",
            },
          ],
        });
      }
      for (const tool of turn.tools) {
        if (!tool.startedAt || !tool.endedAt) continue;
        rows.push({
          key: `row-${tool.key}`,
          label: `第 ${turn.index} 轮 · ${tool.label}`,
          blocks: [
            {
              key: tool.key,
              recordKey: tool.key,
              label: tool.label,
              start: tool.startedAt,
              end: tool.endedAt,
              tone: tool.status === "error" ? "bg-rose-400/80" : "bg-fuchsia-400/70",
            },
          ],
        });
      }
    }
    return rows;
  }, [turns]);

  const compressed = useMemo(() => {
    const map = new Map<string, { start: number; end: number }>();
    const blocks = rawRows
      .flatMap((row) => row.blocks)
      .sort((a, b) => a.start - b.start || a.end - b.end);
    let cursor = 0;
    for (const block of blocks) {
      const duration = Math.max(block.end - block.start, 1);
      map.set(block.key, { start: cursor, end: cursor + duration });
      cursor += duration;
    }
    return { map, total: cursor };
  }, [rawRows]);

  const bounds = useMemo(() => {
    const blocks = rawRows.flatMap((row) => row.blocks);
    if (blocks.length === 0) return null;
    if (actualTime) {
      const start = Math.min(...blocks.map((block) => block.start));
      const end = Math.max(...blocks.map((block) => block.end));
      return { start, end: Math.max(end, start + 1) };
    }
    return { start: 0, end: Math.max(compressed.total, 1) };
  }, [rawRows, actualTime, compressed.total]);

  const domain = useMemo(() => {
    if (!bounds) return null;
    const from = bounds.start + (bounds.end - bounds.start) * (zoom?.from ?? 0);
    const to = bounds.start + (bounds.end - bounds.start) * (zoom?.to ?? 1);
    return { start: from, end: Math.max(to, from + 1) };
  }, [bounds, zoom]);

  const timeOf = (block: TimelineBlock): { start: number; end: number } => {
    if (actualTime) return { start: block.start, end: block.end };
    return compressed.map.get(block.key) ?? { start: block.start, end: block.end };
  };

  const clearAll = () => {
    setDrag(null);
    onRangeChange(null);
    setZoom(null);
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") clearAll();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // clearAll only touches stable setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const beginSelect = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !actualTime || !actualDuration || !domain) return;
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
          start: domain.start + current.from * span,
          end: domain.start + current.to * span,
        });
      }
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  const zoomAt = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (!actualTime || !actualDuration || !bounds) return;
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
    if (from <= 0 && to >= 1) {
      setZoom(null);
      return;
    }
    setZoom({ from: Math.max(0, from), to: Math.min(1, to) });
  };

  if (!bounds || !domain || rawRows.length === 0) {
    return (
      <div className="rounded-lg border border-white/5 bg-white/[0.02] px-3 py-2 text-[10px] text-slate-500">
        无计时数据。历史会话未记录各阶段耗时，实时问答会自动绘制时间概览。
      </div>
    );
  }

  const span = Math.max(domain.end - domain.start, 1);
  const position = (value: number) =>
    Math.min(Math.max(((value - domain.start) / span) * 100, 0), 100);
  const selectedDuration = drag
    ? (drag.to - drag.from) * span
    : range
      ? range.end - range.start
      : 0;

  return (
    <div className="rounded-lg border border-white/5 bg-white/[0.02] p-2.5">
      <div className="mb-2 flex items-center justify-between text-[9px] text-slate-500">
        <span className="flex items-center gap-2">
          时间概览
          {zoom && (
            <button
              type="button"
              onClick={() => setZoom(null)}
              className="rounded border border-white/10 px-1.5 py-0.5 text-[8px] text-slate-400 hover:border-accent/40 hover:text-accent"
            >
              重置缩放
            </button>
          )}
        </span>
        <span className="font-mono">
          {durationLabel(domain.start, domain.end)}
          {selectedDuration > 0 && actualTime ? ` · 选中 ${formatMs(selectedDuration)}` : ""}
        </span>
      </div>
      <div className="max-h-44 space-y-1 overflow-y-auto pr-1">
        {rawRows.map((row) => {
          const timed = row.blocks.map(timeOf);
          return (
            <div key={row.key} className="flex items-center gap-2">
              <span className="w-[92px] shrink-0 truncate text-[9px] text-slate-500" title={row.label}>
                {row.label}
              </span>
              <div
                className="relative h-2.5 flex-1 cursor-crosshair overflow-hidden rounded-full bg-white/5"
                onMouseDown={beginSelect}
                onWheel={zoomAt}
                onContextMenu={(event) => {
                  event.preventDefault();
                  if (zoom) setZoom(null);
                  else onRangeChange(null);
                }}
              >
                {row.blocks.map((block, index) => {
                  const timing = timed[index];
                  let left = 0;
                  let width = 0;
                  if (actualDuration) {
                    left = position(timing.start);
                    width = Math.max(position(timing.end) - left, 0.8);
                  } else {
                    width = 100 / row.blocks.length;
                    left = index * width;
                  }
                  const dimmed =
                    query.length > 0 &&
                    !`${row.label} ${block.label}`.toLowerCase().includes(query.toLowerCase());
                  return (
                    <button
                      key={block.key}
                      type="button"
                      onMouseDown={(event) => event.stopPropagation()}
                      onClick={() => onSelect(block.recordKey)}
                      title={`${row.label} · ${block.label} · +${formatMs(timing.start - (actualTime ? bounds.start : 0))} · ${formatMs(timing.end - timing.start)}`}
                      className={`absolute top-0 h-2.5 rounded-full transition ${
                        block.tone
                      } ${
                        selectedKey === block.recordKey ? "ring-1 ring-white/70" : ""
                      } ${dimmed ? "opacity-25" : "hover:brightness-125"}`}
                      style={{ left: `${left}%`, width: `${width}%` }}
                    />
                  );
                })}
                {drag ? (
                  <span
                    className="pointer-events-none absolute inset-y-0 border-x border-accent/70 bg-accent/15"
                    style={{
                      left: `${drag.from * 100}%`,
                      width: `${(drag.to - drag.from) * 100}%`,
                    }}
                  />
                ) : range && actualTime ? (
                  <span
                    className="pointer-events-none absolute inset-y-0 border-x border-accent/70 bg-accent/15"
                    style={{
                      left: `${position(range.start)}%`,
                      width: `${Math.max(position(range.end) - position(range.start), 0.5)}%`,
                    }}
                  />
                ) : null}
              </div>
              <span className="w-8 shrink-0" />
            </div>
          );
        })}
      </div>
      {(range || zoom) && (
        <div className="mt-1.5 flex items-center gap-2 text-[8px] text-slate-500">
          {range && actualTime && (
            <button
              type="button"
              onClick={() => onRangeChange(null)}
              className="rounded border border-white/10 px-1.5 py-0.5 text-slate-400 hover:border-accent/40 hover:text-accent"
            >
              清除区间筛选
            </button>
          )}
          <span>滚轮缩放 · 拖动框选 · 右键重置 · Esc 清除</span>
        </div>
      )}
    </div>
  );
}

export interface TrajectoryViewProps {
  messages: ChatMessage[];
  traces: Record<string, RunTrace>;
  focusMessageId?: string | null;
  sending?: boolean;
}

/**
 * Turn-aware trajectory view modeled on the DeepSeek Harness trajectory plugin:
 * an interactive time overview, a searchable/foldable event ledger and a local
 * record inspector with timings, tokens, tool payloads and citations.
 */
export default function TrajectoryView({
  messages,
  traces,
  focusMessageId,
  sending = false,
}: TrajectoryViewProps) {
  const turns = useMemo(() => buildTurns(messages, traces), [messages, traces]);
  const [query, setQuery] = useState("");
  const [actualDuration, setActualDuration] = useState(true);
  const [actualTime, setActualTime] = useState(true);
  const [collapsedTurns, setCollapsedTurns] = useState<Set<number>>(new Set());
  const [callsCollapsed, setCallsCollapsed] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [range, setRange] = useState<{ start: number; end: number } | null>(null);
  const [follow, setFollow] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!focusMessageId) return;
    setCollapsedTurns(new Set());
    setSelectedKey(`msg:${focusMessageId}`);
    window.requestAnimationFrame(() => {
      document
        .getElementById(`traj-msg:${focusMessageId}`)
        ?.scrollIntoView({ block: "center", behavior: "smooth" });
    });
  }, [focusMessageId]);

  useEffect(() => {
    if (!follow) return;
    const element = scrollRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [messages, traces, follow]);

  const onScroll = () => {
    const element = scrollRef.current;
    if (!element) return;
    setFollow(element.scrollHeight - element.scrollTop - element.clientHeight < 48);
  };

  const totalUsage = useMemo(() => {
    return turns.reduce(
      (acc, turn) => ({
        prompt: acc.prompt + (turn.usage?.prompt_tokens ?? 0),
        completion: acc.completion + (turn.usage?.completion_tokens ?? 0),
        total: acc.total + (turn.usage?.total_tokens ?? 0),
      }),
      { prompt: 0, completion: 0, total: 0 },
    );
  }, [turns]);

  const recordCount = useMemo(
    () =>
      turns.reduce(
        (sum, turn) =>
          sum + (turn.user ? 1 : 0) + (turn.assistant ? 1 : 0) + turn.steps.length + turn.tools.length,
        0,
      ),
    [turns],
  );

  const needle = query.trim().toLowerCase();

  const recordVisible = (record: LedgerRecord): boolean => {
    if (needle && !record.searchText.toLowerCase().includes(needle)) return false;
    if (range) {
      if (!record.startedAt || !record.endedAt) return false;
      if (record.endedAt < range.start || record.startedAt > range.end) return false;
    }
    return true;
  };

  const visibleTurns = turns
    .map((turn) => {
      const user = turn.user && recordVisible(turn.user) ? turn.user : undefined;
      const assistant = turn.assistant && recordVisible(turn.assistant) ? turn.assistant : undefined;
      const steps = turn.steps.filter(recordVisible);
      const tools = turn.tools.filter(recordVisible);
      return { turn, user, assistant, steps, tools };
    })
    .filter(
      (entry) =>
        entry.user || entry.assistant || entry.steps.length > 0 || entry.tools.length > 0,
    );

  const allCollapsed =
    turns.length > 0 && turns.every((turn) => collapsedTurns.has(turn.index));

  const toggleAllTurns = () => {
    if (allCollapsed) setCollapsedTurns(new Set());
    else setCollapsedTurns(new Set(turns.map((turn) => turn.index)));
  };

  const toggleTurn = (index: number) => {
    setCollapsedTurns((previous) => {
      const next = new Set(previous);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };

  if (turns.length === 0) {
    return (
      <p className="py-16 text-center text-[11px] text-slate-500">
        暂无运行记录。先在对话中提问，这里会按轮次记录消息、检索、生成、工具调用与耗时。
      </p>
    );
  }

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
      <div className="flex flex-wrap items-center gap-2 border-b border-white/5 px-3 py-2">
        <span className="text-[11px] font-medium text-slate-200">运行轨迹</span>
        <span className="text-[9px] text-slate-500">
          {turns.length} 轮 · {recordCount} 条记录
          {totalUsage.total > 0
            ? ` · 输入 ${totalUsage.prompt} / 输出 ${totalUsage.completion} / 共 ${totalUsage.total} tokens`
            : ""}
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索轨迹"
            className="w-32 rounded-lg border border-white/10 bg-ink-950 px-2 py-1 text-[10px] text-slate-200 outline-none placeholder:text-slate-600 focus:border-accent/40"
          />
          <div className="flex rounded-lg border border-white/10 p-0.5 text-[9px]">
            <button
              type="button"
              onClick={() => setActualDuration(true)}
              className={`rounded px-1.5 py-0.5 ${actualDuration ? "bg-accent/15 text-accent" : "text-slate-500"}`}
            >
              实际时长
            </button>
            <button
              type="button"
              onClick={() => setActualDuration(false)}
              className={`rounded px-1.5 py-0.5 ${!actualDuration ? "bg-accent/15 text-accent" : "text-slate-500"}`}
            >
              等宽
            </button>
          </div>
          <button
            type="button"
            onClick={() => {
              if (actualTime) setRange(null);
              setActualTime((value) => !value);
            }}
            className={`rounded-lg border px-1.5 py-1 text-[9px] transition ${
              actualTime
                ? "border-accent/40 bg-accent/10 text-accent"
                : "border-white/10 text-slate-400 hover:bg-white/5"
            }`}
            title="实际时间保留空闲间隔；关闭后压缩空闲时间"
          >
            实际时间
          </button>
          <button
            type="button"
            onClick={toggleAllTurns}
            className="rounded-lg border border-white/10 px-1.5 py-1 text-[9px] text-slate-400 transition hover:bg-white/5"
          >
            {allCollapsed ? "展开轮次" : "收起轮次"}
          </button>
          <button
            type="button"
            onClick={() => setCallsCollapsed((value) => !value)}
            className="rounded-lg border border-white/10 px-1.5 py-1 text-[9px] text-slate-400 transition hover:bg-white/5"
          >
            {callsCollapsed ? "展开调用" : "收起调用"}
          </button>
        </div>
      </div>

      <div className="border-b border-white/5 px-3 py-2">
        <Timeline
          turns={turns}
          actualDuration={actualDuration}
          actualTime={actualTime}
          selectedKey={selectedKey}
          onSelect={(key) => {
            setSelectedKey((current) => (current === key ? null : key));
            window.requestAnimationFrame(() => {
              document.getElementById(`traj-${key}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
            });
          }}
          onRangeChange={(next) => {
            setRange(next);
            setFollow(false);
          }}
          range={range}
          query={query}
        />
      </div>

      <div ref={scrollRef} onScroll={onScroll} className="min-h-0 flex-1 overflow-auto p-3">
        {visibleTurns.length === 0 ? (
          <p className="py-12 text-center text-[10px] text-slate-500">
            没有匹配的记录。
          </p>
        ) : (
          visibleTurns.map(({ turn, user, assistant, steps, tools }) => {
            const collapsed = collapsedTurns.has(turn.index);
            const records = (user ? 1 : 0) + (assistant ? 1 : 0) + steps.length + (callsCollapsed ? 0 : tools.length);
            return (
              <section key={turn.index} className="mb-3">
                <button
                  type="button"
                  onClick={() => toggleTurn(turn.index)}
                  className="flex w-full items-center gap-2 rounded-lg border border-white/5 bg-white/[0.03] px-2 py-1.5 text-left transition hover:border-white/10"
                >
                  <svg
                    className={`h-3 w-3 shrink-0 text-slate-500 transition-transform ${collapsed ? "" : "rotate-180"}`}
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <polyline points="6 9 12 15 18 9" />
                  </svg>
                  <span className="text-[11px] text-slate-200">第 {turn.index} 轮</span>
                  {turn.request > 0 && (
                    <span className="text-[9px] text-slate-500">请求 #{turn.request}</span>
                  )}
                  {durationLabel(turn.startedAt, turn.endedAt) && (
                    <span className="font-mono text-[9px] text-slate-500">
                      {durationLabel(turn.startedAt, turn.endedAt)}
                    </span>
                  )}
                  {turn.usage && (
                    <span className="font-mono text-[9px] text-slate-600">
                      {turn.usage.total_tokens} tok
                    </span>
                  )}
                  <span className="ml-auto text-[9px] text-slate-500">{records} 条记录</span>
                </button>

                {!collapsed && (
                  <div className="mt-1 space-y-0.5">
                    {user && (
                      <RecordRow
                        record={user}
                        selected={selectedKey === user.key}
                        onSelect={() =>
                          setSelectedKey((current) => (current === user.key ? null : user.key))
                        }
                      />
                    )}
                    {assistant && (
                      <RecordRow
                        record={assistant}
                        selected={selectedKey === assistant.key}
                        onSelect={() =>
                          setSelectedKey((current) =>
                            current === assistant.key ? null : assistant.key,
                          )
                        }
                      />
                    )}
                    {(steps.length > 0 || (tools.length > 0 && !callsCollapsed)) && (
                      <div className="ml-6 space-y-0.5 border-l border-white/5 pl-2">
                        {steps.map((step) => (
                          <RecordRow
                            key={step.key}
                            record={step}
                            selected={selectedKey === step.key}
                            onSelect={() =>
                              setSelectedKey((current) => (current === step.key ? null : step.key))
                            }
                          />
                        ))}
                        {!callsCollapsed &&
                          tools.map((tool) => (
                            <RecordRow
                              key={tool.key}
                              record={tool}
                              selected={selectedKey === tool.key}
                              onSelect={() =>
                                setSelectedKey((current) =>
                                  current === tool.key ? null : tool.key,
                                )
                              }
                            />
                          ))}
                      </div>
                    )}
                  </div>
                )}
              </section>
            );
          })
        )}
        {sending && (
          <div className="flex items-center gap-2 px-2 py-2 text-[10px] text-slate-500">
            <Spinner className="h-3 w-3" /> 正在记录本次运行…
          </div>
        )}
      </div>

      {!follow && (
        <button
          type="button"
          onClick={() => {
            setFollow(true);
            const element = scrollRef.current;
            if (element) element.scrollTop = element.scrollHeight;
          }}
          className="mx-auto mb-2 rounded-full border border-white/10 bg-ink-900/95 px-3 py-1 text-[9px] text-slate-300 shadow-lg transition hover:border-accent/40 hover:text-accent"
        >
          回到最新
        </button>
      )}
    </div>
  );
}
