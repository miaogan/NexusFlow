import type { ChatMessage, ChatUsage, IntentInfo, TraceEvent } from "../types";

export type StepStatus = "pending" | "active" | "done" | "skipped" | "error";

export interface RunStep {
  key: string;
  label: string;
  status: StepStatus;
  startedAt?: number;
  endedAt?: number;
  detail?: string;
}

export interface ToolRun {
  id: number;
  name: string;
  args?: Record<string, unknown>;
  status: "running" | "ok" | "error";
  result?: string;
  startedAt?: number;
  endedAt?: number;
}

export interface RunTrace {
  startedAt: number;
  endedAt?: number;
  firstTokenAt?: number;
  steps: RunStep[];
  tools: ToolRun[];
  intent?: IntentInfo;
  usage?: ChatUsage;
  reconstructed?: boolean;
}

export const INTENT_LABELS: Record<string, string> = {
  knowledge_qa: "知识问答",
  chitchat: "闲聊",
  clarify: "需澄清",
  nl2sql: "结构化查询",
};

export const STAGE_LABELS: Record<string, string> = {
  intent: "意图识别",
  skill: "SubAgent 调用",
  retrieve: "知识检索",
  nl2sql: "结构化查询",
  reasoning: "推理循环",
  generate: "生成回答",
  answer: "回答完成",
  approval: "等待审批",
};

/** Add or patch one step without mutating the previous trace. */
export function withStep(
  trace: RunTrace,
  key: string,
  label: string,
  patch: Partial<RunStep>,
): RunTrace {
  const steps = [...trace.steps];
  const index = steps.findIndex((step) => step.key === key);
  if (index >= 0) {
    steps[index] = { ...steps[index], ...patch };
  } else {
    steps.push({ key, label, status: patch.status ?? "pending", ...patch });
  }
  return { ...trace, steps };
}

/** Rebuilds a run trace from events persisted with a historical message. */
export function traceFromMessage(message: ChatMessage): RunTrace | null {
  const events = message.trace_events ?? [];
  if (events.length === 0) return null;
  const created = Date.parse(message.created_at);
  let trace: RunTrace = {
    startedAt: events[0]?.ts ?? (Number.isNaN(created) ? Date.now() : created),
    steps: [],
    tools: [],
    usage: message.usage,
    reconstructed: true,
  };
  let toolSeq = 0;
  const text = (value: unknown) => (typeof value === "string" ? value : "");

  for (const event of events as TraceEvent[]) {
    const at = typeof event.ts === "number" ? event.ts : trace.startedAt;
    switch (event.type) {
      case "intent": {
        const confidence =
          typeof event.confidence === "number" ? event.confidence : 0;
        const info: IntentInfo = {
          intent: text(event.intent) || "knowledge_qa",
          confidence,
          need_retrieval: event.need_retrieval !== false,
          reason: text(event.reason) || undefined,
          source: text(event.source) || undefined,
        };
        trace = { ...trace, intent: info };
        trace = withStep(trace, "intent", STAGE_LABELS.intent, {
          status: "done",
          startedAt: at,
          endedAt: at,
          detail: `${INTENT_LABELS[info.intent] ?? info.intent} · 置信度 ${confidence.toFixed(2)}`,
        });
        if (!info.need_retrieval) {
          trace = withStep(trace, "retrieve", STAGE_LABELS.retrieve, {
            status: "skipped",
            detail: "意图判断无需检索",
          });
        }
        break;
      }
      case "stage": {
        const stage = text(event.stage);
        if (!stage) break;
        const label = STAGE_LABELS[stage] ?? stage;
        const status = text(event.status);
        const existing = trace.steps.find((step) => step.key === stage);
        if (status === "start") {
          trace = withStep(trace, stage, label, {
            status: "active",
            startedAt: existing?.startedAt ?? at,
            detail: text(event.detail) || existing?.detail,
          });
        } else if (status === "done") {
          const count = typeof event.count === "number" ? event.count : undefined;
          trace = withStep(trace, stage, label, {
            status: "done",
            startedAt: existing?.startedAt ?? at,
            endedAt: at,
            detail:
              stage === "retrieve" && count !== undefined
                ? `召回 ${count} 条`
                : text(event.detail) || existing?.detail,
          });
        } else if (status === "degraded") {
          trace = withStep(trace, stage, label, {
            status: "skipped",
            startedAt: existing?.startedAt ?? at,
            endedAt: at,
            detail: "不可用，已回退",
          });
        }
        break;
      }
      case "tool_call": {
        toolSeq += 1;
        trace = {
          ...trace,
          tools: [
            ...trace.tools,
            {
              id: toolSeq,
              name: text(event.tool) || "tool",
              args:
                event.args && typeof event.args === "object"
                  ? (event.args as Record<string, unknown>)
                  : undefined,
              status: "running",
              startedAt: at,
            },
          ],
        };
        break;
      }
      case "tool_result": {
        const name = text(event.tool) || "tool";
        const tools = [...trace.tools];
        for (let index = tools.length - 1; index >= 0; index -= 1) {
          if (tools[index].name === name && tools[index].status === "running") {
            tools[index] = {
              ...tools[index],
              status: event.ok === false ? "error" : "ok",
              result: previewValue(event.result),
              endedAt: at,
            };
            break;
          }
        }
        trace = { ...trace, tools };
        break;
      }
      case "approval_required": {
        trace = withStep(trace, "approval", STAGE_LABELS.approval, {
          status: "active",
          startedAt: at,
          detail: `${text(event.tool) || "tool"}${
            event.approval_id ? ` · ${text(event.approval_id)}` : ""
          }`,
        });
        break;
      }
      case "done": {
        trace = {
          ...trace,
          endedAt: at,
          usage: message.usage ?? (event.usage as ChatUsage | undefined),
        };
        trace = withStep(trace, "answer", STAGE_LABELS.answer, {
          status: "done",
          startedAt: at,
          endedAt: at,
        });
        break;
      }
      default:
        break;
    }
    if (typeof event.ts === "number") {
      trace = { ...trace, endedAt: event.ts };
    }
  }

  const end = trace.endedAt ?? trace.startedAt;
  return {
    ...trace,
    endedAt: end,
    steps: trace.steps.map((step) =>
      step.status === "active"
        ? { ...step, status: "done", endedAt: step.endedAt ?? end }
        : step,
    ),
  };
}

export function formatMs(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

export function durationLabel(startedAt?: number, endedAt?: number): string {
  if (!startedAt || !endedAt) return "";
  return formatMs(Math.max(0, endedAt - startedAt));
}

export function previewValue(value: unknown, limit = 360): string {
  if (value === null || value === undefined) return "";
  let text = "";
  try {
    text = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/** Rebuild a coarse trace for history turns that were not streamed this session. */
export function reconstructedTrace(msg: ChatMessage): RunTrace {
  const steps: RunStep[] = [];
  if (msg.intent) {
    steps.push({
      key: "intent",
      label: STAGE_LABELS.intent,
      status: "done",
      detail: INTENT_LABELS[msg.intent] ?? msg.intent,
    });
  }
  const count = msg.citations?.length ?? 0;
  steps.push({
    key: "retrieve",
    label: STAGE_LABELS.retrieve,
    status: count > 0 ? "done" : "skipped",
    detail: count > 0 ? `召回 ${count} 条` : "本次回答未使用检索",
  });
  steps.push({ key: "generate", label: STAGE_LABELS.generate, status: "done" });
  return { startedAt: 0, steps, tools: [], reconstructed: true };
}
