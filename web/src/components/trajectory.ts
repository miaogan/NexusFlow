import type { ChatMessage, ChatUsage, IntentInfo } from "../types";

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
};

export const STAGE_LABELS: Record<string, string> = {
  intent: "意图识别",
  skill: "SubAgent 调用",
  retrieve: "知识检索",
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
