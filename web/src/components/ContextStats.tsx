import { useMemo, type ReactNode } from "react";

import type { ChatMessage, SubAgentRun } from "../types";
import { formatMs, reconstructedTrace, type RunTrace } from "./trajectory";

interface Segment {
  key: string;
  label: string;
  value: number;
  tone: string;
}

export interface ContextStatsProps {
  messages: ChatMessage[];
  traces: Record<string, RunTrace>;
  subagents?: SubAgentRun[];
}

/** 1e3/1e6 compact numbers so the dashboard stays readable. */
function compact(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

/** Rough char→token ratio used only for the content composition estimate. */
function estimateTokens(chars: number): number {
  return Math.round(chars / 4);
}

function conicGradient(segments: Segment[]): string {
  const total = segments.reduce((sum, item) => sum + item.value, 0);
  if (total <= 0) return "rgba(255,255,255,0.08)";
  let cursor = 0;
  const parts = segments.map((item) => {
    const from = (cursor / total) * 100;
    cursor += item.value;
    const to = (cursor / total) * 100;
    return `${item.tone} ${from}% ${to}%`;
  });
  return `conic-gradient(${parts.join(",")})`;
}

function Donut({
  segments,
  center,
  caption,
}: {
  segments: Segment[];
  center: string;
  caption: string;
}) {
  return (
    <div className="relative mx-auto h-[92px] w-[92px] shrink-0 rounded-full" style={{ background: conicGradient(segments) }}>
      <div className="absolute inset-[10px] flex flex-col items-center justify-center rounded-full bg-[#0b1220]">
        <span className="font-mono text-[12px] leading-none text-slate-100">{center}</span>
        <span className="mt-1 text-[9px] text-slate-500">{caption}</span>
      </div>
    </div>
  );
}

function Legend({ segments }: { segments: Segment[] }) {
  const total = segments.reduce((sum, item) => sum + item.value, 0);
  if (segments.length === 0) {
    return <p className="text-[10px] text-slate-500">暂无数据</p>;
  }
  return (
    <div className="space-y-1">
      {segments.map((item) => {
        const pct = total > 0 ? (item.value / total) * 100 : 0;
        return (
          <div key={item.key} className="flex items-center gap-1.5 text-[10px]">
            <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: item.tone }} />
            <span className="min-w-0 flex-1 truncate text-slate-400">{item.label}</span>
            <span className="shrink-0 font-mono text-[9px] text-slate-500">
              {compact(item.value)}
            </span>
            <span className="w-9 shrink-0 text-right font-mono text-[9px] text-slate-500">
              {pct.toFixed(1)}%
            </span>
          </div>
        );
      })}
    </div>
  );
}

function StackBar({ segments }: { segments: Segment[] }) {
  const total = segments.reduce((sum, item) => sum + item.value, 0);
  if (total <= 0) {
    return <div className="h-2 w-full rounded-full bg-white/[0.06]" aria-hidden="true" />;
  }
  return (
    <div className="flex h-2 w-full overflow-hidden rounded-full bg-white/[0.06]">
      {segments.map((item) => (
        <span
          key={item.key}
          className="h-full"
          style={{ width: `${(item.value / total) * 100}%`, background: item.tone }}
          title={`${item.label} ${((item.value / total) * 100).toFixed(1)}%`}
        />
      ))}
    </div>
  );
}

function Kpi({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg border border-white/[0.06] bg-white/[0.03] px-2.5 py-2">
      <p className="text-[10px] text-slate-500">{label}</p>
      <p className="mt-0.5 font-mono text-[16px] leading-tight text-slate-100">{value}</p>
      {hint && <p className="mt-0.5 truncate text-[9px] text-slate-500">{hint}</p>}
    </div>
  );
}

function Card({ title, aside, children }: { title: string; aside?: string; children: ReactNode }) {
  return (
    <section className="rounded-xl border border-white/[0.06] bg-white/[0.025] p-3">
      <div className="mb-2.5 flex items-center justify-between">
        <span className="text-[11px] text-slate-200">{title}</span>
        {aside && <span className="font-mono text-[10px] text-slate-500">{aside}</span>}
      </div>
      {children}
    </section>
  );
}

/**
 * 会话级上下文看板：轮次/步骤等计数、token 构成、耗时分布，以及估算的
 * 上下文窗口占用。所有 token 口径优先取 LLM 上报的 usage，缺失时按字符估算。
 */
export default function ContextStats({ messages, traces, subagents = [] }: ContextStatsProps) {
  const stats = useMemo(() => {
    const assistantMessages = messages.filter((message) => message.role === "assistant");
    const userMessages = messages.filter((message) => message.role === "user");
    const traceList = assistantMessages
      .map((message) => traces[message.id])
      .filter((trace): trace is RunTrace => Boolean(trace));

    let prompt = 0;
    let completion = 0;
    let latest: { prompt: number; completion: number; total: number } | null = null;
    for (const message of assistantMessages) {
      const usage = traces[message.id]?.usage ?? message.usage;
      if (!usage || usage.total_tokens <= 0) continue;
      prompt += usage.prompt_tokens;
      completion += usage.completion_tokens;
      latest = {
        prompt: usage.prompt_tokens,
        completion: usage.completion_tokens,
        total: usage.total_tokens,
      };
    }

    let steps = 0;
    let tools = 0;
    let toolMs = 0;
    let retrieveMs = 0;
    let waitMs = 0;
    let outputMs = 0;
    let traceSubagentMs = 0;
    let toolArgChars = 0;
    let toolResultChars = 0;
    // 历史会话没有流式 trace，用粗粒度重建保证步骤口径一致。
    for (const message of assistantMessages) {
      steps += traces[message.id]?.steps.length ?? reconstructedTrace(message).steps.length;
    }
    for (const trace of traceList) {
      tools += trace.tools.length;
      for (const tool of trace.tools) {
        if (tool.startedAt && tool.endedAt) {
          toolMs += Math.max(0, tool.endedAt - tool.startedAt);
        }
        try {
          toolArgChars += JSON.stringify(tool.args ?? {}).length;
        } catch {
          /* 忽略不可序列化的参数 */
        }
        toolResultChars += tool.result?.length ?? 0;
      }
      for (const step of trace.steps) {
        if (!step.startedAt || !step.endedAt) continue;
        const duration = Math.max(0, step.endedAt - step.startedAt);
        if (step.key === "retrieve") retrieveMs += duration;
        else if (step.key === "skill" && subagents.length === 0) traceSubagentMs += duration;
      }
    }

    // 模型耗时拆成首 token 等待与输出解码，和 dsh 的口径一致。
    for (const message of assistantMessages) {
      const trace = traces[message.id];
      if (!trace?.startedAt || !trace.endedAt) continue;
      const first = trace.firstTokenAt;
      if (first && first > trace.startedAt && first < trace.endedAt) {
        waitMs += first - trace.startedAt;
        outputMs += trace.endedAt - first;
      } else {
        outputMs += trace.endedAt - trace.startedAt;
      }
    }

    let subagentMs = traceSubagentMs;
    if (subagents.length > 0) {
      subagentMs = subagents.reduce((sum, run) => sum + Math.max(0, run.duration_ms), 0);
    }

    // 输入等待：提问时间 → 首个模型事件，忽略长时间空闲。
    let inputMs = 0;
    for (let i = 0; i < messages.length - 1; i += 1) {
      const current = messages[i];
      const next = messages[i + 1];
      if (current.role !== "user" || next.role !== "assistant") continue;
      const started = traces[next.id]?.startedAt;
      const sent = Date.parse(current.created_at);
      if (!started || !Number.isFinite(sent)) continue;
      const wait = started - sent;
      if (wait > 0 && wait < 120_000) inputMs += wait;
    }

    const starts = traceList
      .map((trace) => trace.startedAt)
      .filter((value): value is number => Boolean(value));
    const ends = traceList
      .map((trace) => trace.endedAt)
      .filter((value): value is number => Boolean(value));
    const wallMs =
      starts.length > 0 && ends.length > 0
        ? Math.max(0, Math.max(...ends) - Math.min(...starts))
        : 0;
    const measured = waitMs + outputMs + toolMs + retrieveMs + subagentMs + inputMs;
    const otherMs = wallMs > measured ? wallMs - measured : 0;

    const userChars = userMessages.reduce((sum, message) => sum + message.content.length, 0);
    const assistantChars = assistantMessages.reduce(
      (sum, message) => sum + message.content.length,
      0,
    );
    const citationChars = assistantMessages.reduce(
      (sum, message) =>
        sum +
        (message.citations ?? []).reduce(
          (inner, citation) => inner + citation.content.length,
          0,
        ),
      0,
    );

    const composition: Segment[] = [
      { key: "user", label: "用户消息", value: estimateTokens(userChars), tone: "#5686fe" },
      {
        key: "context",
        label: "检索注入",
        value: estimateTokens(citationChars),
        tone: "#89d19d",
      },
      {
        key: "toolArgs",
        label: "工具参数",
        value: estimateTokens(toolArgChars),
        tone: "#dd8629",
      },
      {
        key: "toolResult",
        label: "工具结果",
        value: estimateTokens(toolResultChars),
        tone: "#e879a6",
      },
      {
        key: "assistant",
        label: "助手消息",
        value: estimateTokens(assistantChars),
        tone: "#b48df5",
      },
    ].filter((item) => item.value > 0);

    const timing: Segment[] = [
      { key: "input", label: "输入等待", value: inputMs, tone: "#5686fe" },
      { key: "wait", label: "首 token", value: waitMs, tone: "#67547f" },
      { key: "output", label: "模型输出", value: outputMs, tone: "#9474bc" },
      { key: "tool", label: "工具执行", value: toolMs, tone: "#dd8629" },
      { key: "retrieve", label: "知识检索", value: retrieveMs, tone: "#89d19d" },
      { key: "subagent", label: "子 Agent", value: subagentMs, tone: "#4f7ff0" },
      { key: "other", label: "其他开销", value: otherMs, tone: "#4b5563" },
    ].filter((item) => item.value > 0);

    // 上下文窗口按常见 128K 估算，只用于观察占用比例。
    const CONTEXT_WINDOW = 128_000;
    const contextUsed = latest?.prompt ?? 0;
    const contextPct = Math.min(100, (contextUsed / CONTEXT_WINDOW) * 100);

    return {
      turns: userMessages.length || assistantMessages.length,
      models: assistantMessages.length,
      steps,
      tools,
      subagentCount: subagents.length,
      prompt,
      completion,
      total: prompt + completion,
      latest,
      composition,
      timing,
      wallMs,
      hasUsage: prompt + completion > 0,
      hasTiming: timing.length > 0,
      contextUsed,
      contextPct,
      contextWindow: CONTEXT_WINDOW,
    };
  }, [messages, traces, subagents]);

  const usageSegments: Segment[] = [
    { key: "prompt", label: "输入 tokens", value: stats.prompt, tone: "#5686fe" },
    { key: "completion", label: "输出 tokens", value: stats.completion, tone: "#b48df5" },
  ].filter((item) => item.value > 0);

  return (
    <div className="h-full overflow-auto p-3">
      <div className="mb-2 flex items-center justify-between text-[9px] text-slate-500">
        <span>
          {stats.turns} 轮 · {stats.models} 次模型调用
        </span>
        <span className="font-mono">累计 {compact(stats.total)} tok</span>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <Kpi label="轮次" value={String(stats.turns)} />
        <Kpi label="步骤" value={String(stats.steps)} />
        <Kpi label="模型调用" value={String(stats.models)} />
        <Kpi label="工具调用" value={String(stats.tools)} />
        <Kpi
          label="子 Agent"
          value={String(stats.subagentCount)}
          hint={stats.subagentCount > 0 ? "含回退记录" : undefined}
        />
        <Kpi
          label="最近请求"
          value={stats.latest ? `${compact(stats.latest.total)} tok` : "—"}
          hint={stats.latest ? `输入 ${compact(stats.latest.prompt)}` : undefined}
        />
      </div>

      <div className="mt-3 space-y-3">
        <Card title="Token 统计" aside={`累计 ${compact(stats.total)} tok`}>
          {stats.hasUsage ? (
            <>
              <Donut segments={usageSegments} center={compact(stats.total)} caption="tokens" />
              <div className="mt-3 grid grid-cols-2 gap-2">
                <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] px-2.5 py-1.5">
                  <p className="text-[9px] text-slate-500">输入</p>
                  <p className="font-mono text-[12px] text-slate-200">
                    {stats.prompt.toLocaleString()}
                  </p>
                </div>
                <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] px-2.5 py-1.5">
                  <p className="text-[9px] text-slate-500">输出</p>
                  <p className="font-mono text-[12px] text-slate-200">
                    {stats.completion.toLocaleString()}
                  </p>
                </div>
              </div>
            </>
          ) : (
            <p className="py-5 text-center text-[10px] text-slate-500">
              当前会话未上报模型 token 用量。历史会话需在升级后重新问答才会记录。
            </p>
          )}

          {stats.composition.length > 0 && (
            <div className="mt-4">
              <div className="mb-1.5 flex items-center justify-between">
                <span className="text-[10px] text-slate-400">内容构成（估算）</span>
                <span className="text-[9px] text-slate-500">约 4 字符 / token</span>
              </div>
              <StackBar segments={stats.composition} />
              <div className="mt-2">
                <Legend segments={stats.composition} />
              </div>
            </div>
          )}
        </Card>

        <Card title="耗时统计" aside={`总耗时 ${stats.wallMs > 0 ? formatMs(stats.wallMs) : "未记录"}`}>
          {stats.hasTiming ? (
            <>
              <Donut
                segments={stats.timing}
                center={formatMs(stats.timing.reduce((sum, item) => sum + item.value, 0))}
                caption="累计"
              />
              <div className="mt-3">
                <Legend segments={stats.timing} />
              </div>
              <p className="mt-2 text-[9px] leading-relaxed text-slate-500">
                按记录累加统计，子 Agent 与工具区间可能重叠，合计可大于总耗时。
              </p>
            </>
          ) : (
            <p className="py-5 text-center text-[10px] text-slate-500">
              历史会话未记录各阶段耗时。重新问答后这里会显示等待、输出、检索与工具分布。
            </p>
          )}
        </Card>

        <Card
          title="当前上下文"
          aside={`${compact(stats.contextUsed)} / ${compact(stats.contextWindow)} tok`}
        >
          <div className="flex items-baseline gap-2">
            <span className="font-mono text-[18px] leading-none text-slate-100">
              {stats.contextPct.toFixed(1)}%
            </span>
            <span className="text-[9px] text-slate-500">占 128K 窗口（按最近一次输入估算）</span>
          </div>
          <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-white/[0.06]">
            <div
              className="h-full rounded-full bg-accent transition-all"
              style={{ width: `${stats.contextPct}%` }}
            />
          </div>
          {stats.latest && (
            <p className="mt-2 text-[9px] text-slate-500">
              最近一轮：输入 {stats.latest.prompt.toLocaleString()} · 输出{" "}
              {stats.latest.completion.toLocaleString()} · 合计{" "}
              {stats.latest.total.toLocaleString()} tokens
            </p>
          )}
        </Card>
      </div>

      <p className="mt-3 text-[9px] leading-relaxed text-slate-500">
        模型 token 取自 LLM 上报的 usage；内容构成为按字符数的估算，仅用于观察上下文占比。
      </p>
    </div>
  );
}
