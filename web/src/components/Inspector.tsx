import { useEffect, useState } from "react";
import { hasPermission, listSubAgents } from "../api/client";
import type {
  PipelineNode,
  SearchResponse,
  SubAgentRecord,
  ValidationResult,
  WorkflowRunState,
} from "../types";
import { Spinner, StatePill } from "./ui";

const CONFIG_SAMPLES: Record<string, Record<string, unknown>> = {
  set: { key: "name", value: "value" },
  query: { query: "NexusFlow 的检索链路如何工作？", kb_id: "default", top_k: 20, final_top_n: 5 },
  sandbox: {
    code: "import json\nprint(json.dumps({'ok': True}))",
    runtime: "python",
    timeout_seconds: 10,
    packages: [],
  },
  condition: { field: "intent", equals: "knowledge_qa", then: ["query"], else: ["noop"] },
  loop: {
    items: "items",
    max_concurrency: 2,
    sub_dag: { name: "sub", nodes: [{ id: "noop", type: "noop" }], edges: [] },
  },
  human_approval: { prompt: "请确认发布" },
  agent: { agent: "intent.agent", capability: "intent.classify", input: { message: "${query}" } },
  nl2sql: { sql: "SELECT 1" },
  http: {
    method: "POST",
    url: "https://api.example.com/hook",
    headers: { "Content-Type": "application/json" },
    body: { message: "${query.text}" },
  },
  llm: { prompt: "请总结：${query.text}", system: "你是知识库助手", max_tokens: 512 },
  noop: {},
};

const CONFIG_HINTS: Record<string, string> = {
  set: "key / value",
  query: "query / query_from、kb_id、top_k、final_top_n、rerank_model",
  sandbox: "code、runtime、timeout_seconds、packages、input",
  condition: "field、equals/contains/in、then、else",
  loop: "items、max_concurrency、sub_dag",
  human_approval: "prompt；需 HITL 开启",
  agent: "agent、capability、input；返回的 data 可被下游与问答使用",
  nl2sql: "sql 或 sql_from",
  http: "method、url、headers、body；支持 ${node.field}",
  llm: "prompt / prompt_from、system、model、max_tokens",
};

const DECLARATIVE_TYPES = new Set(["ingest", "parse", "index"]);
const REAL_TYPES = new Set(["query", "sandbox", "agent", "nl2sql", "http", "llm"]);

interface Props {
  selected: PipelineNode | null;
  search: SearchResponse | null;
  searching: boolean;
  searchError: string | null;
  onSearch: (query: string) => void;
  validation: ValidationResult | null;
  validationError: string | null;
  onValidate: () => void;
  onRun: () => void;
  busy: boolean;
  runOutput: string | null;
  runs?: WorkflowRunState[];
  runsLoading?: boolean;
  selectedRun?: WorkflowRunState | null;
  runDetailLoading?: boolean;
  onSelectRun?: (id: string) => void;
  readOnly?: boolean;
  onApplyConfig?: (nodeId: string, config: Record<string, unknown> | undefined) => void;
}

interface ControlFlowProps {
  type: string;
  configText: string;
  readOnly: boolean;
  onChange: (text: string) => void;
}

function splitIds(value: unknown): string {
  if (Array.isArray(value)) return value.map(String).join(", ");
  return value === undefined || value === null ? "" : String(value);
}

function parseIds(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

// condition / loop / human_approval 的结构化配置表单，避免手写 JSON 字段出错。
function ControlFlowForm({ type, configText, readOnly, onChange }: ControlFlowProps) {
  let config: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(configText || "{}") as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      config = parsed as Record<string, unknown>;
    }
  } catch {
    return (
      <p className="text-[10px] text-amber-300">
        当前 JSON 无法解析，修复后可使用表单配置。
      </p>
    );
  }

  const patch = (next: Record<string, unknown>) =>
    onChange(JSON.stringify({ ...config, ...next }, null, 2));

  if (type === "condition") {
    const operator = ["equals", "contains", "in"].find((key) => key in config) ?? "equals";
    const rawValue = config[operator];
    const valueText = Array.isArray(rawValue) ? rawValue.join(", ") : String(rawValue ?? "");
    const updateOperator = (nextOperator: string) => {
      const cleaned = { ...config };
      ["equals", "contains", "in"].forEach((key) => delete cleaned[key]);
      cleaned[nextOperator] = nextOperator === "in" ? [] : "";
      onChange(JSON.stringify(cleaned, null, 2));
    };
    return (
      <div className="space-y-1.5 rounded-lg border border-white/5 bg-ink-950/40 p-2">
        <p className="text-[10px] uppercase tracking-wider text-slate-500">条件分支</p>
        <label className="block text-[9px] text-slate-500">
          判断字段
          <input
            value={String(config.field ?? "")}
            onChange={(event) => patch({ field: event.target.value })}
            readOnly={readOnly}
            placeholder="如 intent / result.count"
            className="mt-0.5 w-full rounded border border-white/10 bg-ink-950 px-2 py-1 text-[10px] text-slate-200 outline-none"
          />
        </label>
        <div className="flex gap-1.5">
          <label className="flex-1 text-[9px] text-slate-500">
            运算符
            <select
              value={operator}
              onChange={(event) => updateOperator(event.target.value)}
              disabled={readOnly}
              className="mt-0.5 w-full rounded border border-white/10 bg-ink-950 px-2 py-1 text-[10px] text-slate-200 outline-none"
            >
              <option value="equals">equals</option>
              <option value="contains">contains</option>
              <option value="in">in</option>
            </select>
          </label>
          <label className="flex-1 text-[9px] text-slate-500">
            比较值
            <input
              value={valueText}
              onChange={(event) =>
                patch({
                  [operator]:
                    operator === "in"
                      ? parseIds(event.target.value)
                      : event.target.value,
                })
              }
              readOnly={readOnly}
              placeholder={operator === "in" ? "a, b, c" : "knowledge_qa"}
              className="mt-0.5 w-full rounded border border-white/10 bg-ink-950 px-2 py-1 text-[10px] text-slate-200 outline-none"
            />
          </label>
        </div>
        <label className="block text-[9px] text-emerald-300">
          then 分支（节点 id，逗号分隔）
          <input
            value={splitIds(config.then)}
            onChange={(event) => patch({ then: parseIds(event.target.value) })}
            readOnly={readOnly}
            placeholder="query, summarize"
            className="mt-0.5 w-full rounded border border-white/10 bg-ink-950 px-2 py-1 text-[10px] text-slate-200 outline-none"
          />
        </label>
        <label className="block text-[9px] text-rose-300">
          else 分支（节点 id，逗号分隔）
          <input
            value={splitIds(config.else)}
            onChange={(event) => patch({ else: parseIds(event.target.value) })}
            readOnly={readOnly}
            placeholder="noop"
            className="mt-0.5 w-full rounded border border-white/10 bg-ink-950 px-2 py-1 text-[10px] text-slate-200 outline-none"
          />
        </label>
        <p className="text-[9px] leading-relaxed text-slate-600">
          画布连线会按 then / else 自动标色；配置需先「应用配置」再校验。
        </p>
      </div>
    );
  }

  if (type === "loop") {
    return (
      <div className="space-y-1.5 rounded-lg border border-white/5 bg-ink-950/40 p-2">
        <p className="text-[10px] uppercase tracking-wider text-slate-500">批量循环</p>
        <label className="block text-[9px] text-slate-500">
          items（上下文变量名或数组）
          <input
            value={String(config.items ?? "")}
            onChange={(event) => patch({ items: event.target.value })}
            readOnly={readOnly}
            placeholder="items"
            className="mt-0.5 w-full rounded border border-white/10 bg-ink-950 px-2 py-1 text-[10px] text-slate-200 outline-none"
          />
        </label>
        <label className="block text-[9px] text-slate-500">
          最大并发
          <input
            type="number"
            min={1}
            value={Number(config.max_concurrency ?? 2)}
            onChange={(event) =>
              patch({ max_concurrency: Math.max(1, Number(event.target.value) || 1) })
            }
            readOnly={readOnly}
            className="mt-0.5 w-full rounded border border-white/10 bg-ink-950 px-2 py-1 text-[10px] text-slate-200 outline-none"
          />
        </label>
        <p className="text-[9px] leading-relaxed text-slate-600">
          sub_dag 仍在下方 JSON 中编辑；子运行会以 parent_run_id 关联。
        </p>
      </div>
    );
  }

  if (type === "human_approval") {
    return (
      <div className="space-y-1.5 rounded-lg border border-white/5 bg-ink-950/40 p-2">
        <p className="text-[10px] uppercase tracking-wider text-slate-500">人工审批</p>
        <label className="block text-[9px] text-slate-500">
          审批提示
          <textarea
            value={String(config.prompt ?? "")}
            onChange={(event) => patch({ prompt: event.target.value })}
            readOnly={readOnly}
            rows={3}
            placeholder="请确认发布本次变更"
            className="mt-0.5 w-full resize-y rounded border border-white/10 bg-ink-950 px-2 py-1 text-[10px] text-slate-200 outline-none"
          />
        </label>
        <label className="block text-[9px] text-slate-500">
          审批角色（可选）
          <input
            value={String(config.assignee_role ?? "")}
            onChange={(event) => patch({ assignee_role: event.target.value })}
            readOnly={readOnly}
            placeholder="admin / editor"
            className="mt-0.5 w-full rounded border border-white/10 bg-ink-950 px-2 py-1 text-[10px] text-slate-200 outline-none"
          />
        </label>
      </div>
    );
  }

  return null;
}

function formatDuration(ns: number): string {
  if (!ns) return "0 ms";
  const ms = ns / 1_000_000;
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms.toFixed(0)} ms`;
}

export default function Inspector({
  selected,
  search,
  searching,
  searchError,
  onSearch,
  validation,
  validationError,
  onValidate,
  onRun,
  busy,
  runOutput,
  runs = [],
  runsLoading = false,
  selectedRun = null,
  runDetailLoading = false,
  onSelectRun,
  readOnly = false,
  onApplyConfig,
}: Props) {
  const [query, setQuery] = useState("三路召回与重排如何工作？");
  const [configText, setConfigText] = useState("");
  const [configError, setConfigError] = useState<string | null>(null);
  const [agents, setAgents] = useState<SubAgentRecord[]>([]);
  const [agentName, setAgentName] = useState("");
  const [agentCapability, setAgentCapability] = useState("");

  useEffect(() => {
    if (!hasPermission("user:read")) return;
    let alive = true;
    listSubAgents()
      .then((res) => {
        if (alive) setAgents((res.agents ?? []).filter((agent) => agent.kind !== "local"));
      })
      .catch(() => alive && setAgents([]));
    return () => {
      alive = false;
    };
  }, []);

  const chosenAgent = agents.find((agent) => agent.name === agentName);
  const fillAgentConfig = () => {
    const payload = {
      agent: agentName,
      capability: agentCapability,
      input: { message: "${query}" },
    };
    setConfigText(JSON.stringify(payload, null, 2));
    setConfigError(null);
  };

  useEffect(() => {
    if (!selected) {
      setConfigText("");
      setConfigError(null);
      return;
    }
    const initial = selected.data.config ?? CONFIG_SAMPLES[selected.data.type] ?? {};
    setConfigText(JSON.stringify(initial, null, 2));
    setConfigError(null);
  }, [selected?.id]);

  const applyConfig = () => {
    if (!selected || !onApplyConfig || readOnly) return;
    const text = configText.trim();
    if (!text) {
      onApplyConfig(selected.id, undefined);
      setConfigError(null);
      return;
    }
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("配置必须是 JSON 对象");
      }
      onApplyConfig(selected.id, parsed as Record<string, unknown>);
      setConfigError(null);
    } catch (error) {
      setConfigError(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <aside className="panel flex h-full flex-col overflow-hidden">
      <div className="border-b border-white/5 px-4 py-3">
        <p className="panel-title">运行面板</p>
      </div>

      <div className="flex-1 space-y-5 overflow-y-auto p-4">
        <section>
          <p className="mb-2 text-xs font-semibold text-slate-300">检索调试</p>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (query.trim()) onSearch(query.trim());
            }}
            className="space-y-2"
          >
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="输入查询…"
              className="w-full rounded-lg border border-white/10 bg-ink-800/80 px-3 py-2 text-xs text-slate-200 outline-none transition focus:border-accent/50"
            />
            <button
              type="submit"
              disabled={searching}
              className="w-full rounded-lg bg-accent px-3 py-2 text-xs font-semibold text-ink-950 transition hover:bg-accent-dim disabled:opacity-50"
            >
              {searching ? "检索中…" : "运行检索"}
            </button>
          </form>

          {searchError && <p className="mt-2 text-[11px] text-rose-400">{searchError}</p>}

          {search && (
            <div className="mt-3 space-y-2">
              <p className="text-[10px] text-slate-500">
                召回 {search.recall_count} 条 · Rerank {search.rerank_applied ? "已启用" : "未启用"}
              </p>
              {search.chunks.map((chunk) => (
                <div key={chunk.chunk_id} className="rounded-lg border border-white/5 bg-ink-800/50 p-2.5">
                  <div className="flex items-center justify-between text-[10px] text-slate-500">
                    <span className="truncate">{chunk.chunk_id}</span>
                    <span className="text-accent">{chunk.score.toFixed(4)}</span>
                  </div>
                  <p className="mt-1 line-clamp-3 text-[11px] leading-relaxed text-slate-300">
                    {chunk.content}
                  </p>
                </div>
              ))}
            </div>
          )}
        </section>

        <section>
          <p className="mb-2 text-xs font-semibold text-slate-300">DAG 校验</p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onValidate}
              disabled={busy}
              className="flex-1 rounded-lg border border-white/10 bg-ink-800/60 px-3 py-2 text-[11px] text-slate-200 transition hover:border-accent/40 disabled:opacity-50"
            >
              校验
            </button>
            <button
              type="button"
              onClick={onRun}
              disabled={busy}
              className="flex-1 rounded-lg border border-white/10 bg-ink-800/60 px-3 py-2 text-[11px] text-slate-200 transition hover:border-accent/40 disabled:opacity-50"
            >
              试运行
            </button>
          </div>
          {validation && (
            <p className="mt-2 text-[11px] text-emerald-400">
              校验通过 · 执行顺序 {validation.order.join(" → ")}
            </p>
          )}
          {validationError && <p className="mt-2 text-[11px] text-rose-400">{validationError}</p>}
          {runOutput && (
            <pre className="mt-2 max-h-40 overflow-auto rounded-lg border border-white/5 bg-ink-950/70 p-2 text-[10px] leading-relaxed text-slate-400">
              {runOutput}
            </pre>
          )}
        </section>

        <section>
          <p className="mb-2 text-xs font-semibold text-slate-300">节点详情</p>
          {selected ? (
            <div className="space-y-2 rounded-lg border border-white/5 bg-ink-800/50 p-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-200">{selected.data.label}</span>
                <span className="rounded bg-accent/10 px-1.5 py-0.5 text-[10px] text-accent">
                  {selected.data.stage}
                </span>
              </div>
              <p className="text-[11px] text-slate-500">{selected.data.caption}</p>
              <p
                className={`text-[10px] ${
                  DECLARATIVE_TYPES.has(selected.data.type)
                    ? "text-amber-300"
                    : REAL_TYPES.has(selected.data.type)
                      ? "text-emerald-300"
                      : "text-slate-500"
                }`}
              >
                {DECLARATIVE_TYPES.has(selected.data.type)
                  ? "声明式阶段 · 不实际执行"
                  : REAL_TYPES.has(selected.data.type)
                    ? "真实执行节点"
                    : "编排节点"}
              </p>
              <dl className="space-y-1 text-[10px] text-slate-500">
                <div className="flex justify-between">
                  <dt>node id</dt>
                  <dd className="font-mono text-slate-400">{selected.id}</dd>
                </div>
                <div className="flex justify-between">
                  <dt>type</dt>
                  <dd className="font-mono text-slate-400">{selected.data.type}</dd>
                </div>
              </dl>

              {selected.data.type === "agent" && (
                <div className="space-y-1.5 rounded-lg border border-white/5 bg-ink-950/40 p-2">
                  <p className="text-[10px] uppercase tracking-wider text-slate-500">SubAgent 数据节点</p>
                  <select
                    value={agentName}
                    onChange={(event) => {
                      const name = event.target.value;
                      setAgentName(name);
                      const agent = agents.find((item) => item.name === name);
                      setAgentCapability(agent?.capabilities[0] ?? "");
                    }}
                    disabled={readOnly}
                    className="w-full rounded border border-white/10 bg-ink-950 px-2 py-1 text-[10px] text-slate-200 outline-none"
                  >
                    <option value="">选择 SubAgent…</option>
                    {agents.map((agent) => (
                      <option key={agent.name} value={agent.name}>
                        {agent.name}（{agent.kind}）
                      </option>
                    ))}
                  </select>
                  <select
                    value={agentCapability}
                    onChange={(event) => setAgentCapability(event.target.value)}
                    disabled={readOnly || !chosenAgent}
                    className="w-full rounded border border-white/10 bg-ink-950 px-2 py-1 text-[10px] text-slate-200 outline-none disabled:opacity-50"
                  >
                    <option value="">选择 capability…</option>
                    {(chosenAgent?.capabilities ?? []).map((capability) => (
                      <option key={capability} value={capability}>
                        {capability}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={fillAgentConfig}
                    disabled={readOnly || !agentName || !agentCapability}
                    className="rounded border border-accent/40 bg-accent/10 px-2 py-0.5 text-[10px] text-accent transition hover:bg-accent/15 disabled:opacity-40"
                  >
                    填入 SubAgent 配置
                  </button>
                  <p className="text-[9px] leading-relaxed text-slate-600">
                    默认以 {"${query}"} 作为输入；返回的 data 会写入运行输出，并可在问答上下文中使用。
                  </p>
                </div>
              )}

              {["condition", "loop", "human_approval"].includes(selected.data.type) && (
                <ControlFlowForm
                  type={selected.data.type}
                  configText={configText}
                  readOnly={readOnly}
                  onChange={(text) => {
                    setConfigText(text);
                    setConfigError(null);
                  }}
                />
              )}

              <div className="border-t border-white/5 pt-2">
                <div className="mb-1 flex items-center justify-between">
                  <span className="text-[10px] text-slate-500">节点配置（JSON）</span>
                  <button
                    type="button"
                    disabled={readOnly}
                    onClick={() =>
                      setConfigText(
                        JSON.stringify(CONFIG_SAMPLES[selected.data.type] ?? {}, null, 2),
                      )
                    }
                    className="text-[9px] text-slate-500 transition hover:text-slate-300 disabled:opacity-40"
                  >
                    填入示例
                  </button>
                </div>
                <textarea
                  value={configText}
                  onChange={(event) => setConfigText(event.target.value)}
                  rows={8}
                  spellCheck={false}
                  readOnly={readOnly}
                  className="w-full resize-y rounded-lg border border-white/10 bg-ink-950 p-2 font-mono text-[10px] leading-relaxed text-slate-300 outline-none focus:border-accent/40 disabled:opacity-60"
                />
                {configError && <p className="mt-1 text-[10px] text-rose-300">{configError}</p>}
                <div className="mt-1 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={applyConfig}
                    disabled={readOnly || !onApplyConfig}
                    className="rounded border border-accent/40 bg-accent/10 px-2 py-0.5 text-[10px] text-accent transition hover:bg-accent/15 disabled:opacity-40"
                  >
                    应用配置
                  </button>
                  <span className="text-[9px] text-slate-600">
                    {CONFIG_HINTS[selected.data.type] ?? ""}
                  </span>
                </div>
              </div>
            </div>
          ) : (
            <p className="text-[11px] text-slate-500">在画布中点击节点查看详情。</p>
          )}
        </section>

        <section>
          <div className="mb-2 flex items-center justify-between">
            <p className="text-xs font-semibold text-slate-300">运行历史</p>
            {runsLoading && <Spinner className="h-3 w-3" />}
          </div>
          {runs.length === 0 ? (
            <p className="text-[11px] text-slate-500">当前工作流还没有运行记录。</p>
          ) : (
            <ul className="space-y-1.5">
              {runs.slice(0, 6).map((run) => (
                <li key={run.id}>
                  <button
                    type="button"
                    onClick={() => onSelectRun?.(run.id)}
                    className={`w-full rounded-lg border px-2.5 py-2 text-left transition ${
                      selectedRun?.id === run.id
                        ? "border-accent/40 bg-accent/5"
                        : "border-white/5 bg-ink-800/50 hover:border-white/15"
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <StatePill state={run.status} />
                      <span className="ml-auto text-[9px] text-slate-600">
                        {run.created_at?.replace("T", " ").slice(5, 16)}
                      </span>
                    </div>
                    <p className="mt-1 truncate text-[9px] text-slate-500">
                      {run.order?.length ?? 0} 节点 · {run.results?.length ?? 0} 完成
                      {run.error ? ` · ${run.error}` : ""}
                    </p>
                  </button>
                </li>
              ))}
            </ul>
          )}

          {runDetailLoading && (
            <p className="mt-2 flex items-center gap-2 text-[10px] text-slate-500">
              <Spinner className="h-3 w-3" /> 加载运行详情…
            </p>
          )}

          {!runDetailLoading && selectedRun && (
            <div className="mt-2 space-y-2 rounded-lg border border-white/10 bg-ink-950/60 p-2.5">
              <div className="flex items-center gap-2">
                <StatePill state={selectedRun.status} />
                <span className="truncate font-mono text-[9px] text-slate-500">
                  {selectedRun.id.slice(0, 12)}
                </span>
                <button
                  type="button"
                  onClick={() => onSelectRun?.("")}
                  className="ml-auto text-[9px] text-slate-500 hover:text-slate-300"
                >
                  收起
                </button>
              </div>
              <p className="text-[9px] text-slate-500">
                创建 {selectedRun.created_at?.replace("T", " ").slice(0, 19)} · 更新{" "}
                {selectedRun.updated_at?.replace("T", " ").slice(0, 19)}
              </p>
              {selectedRun.pending_node && (
                <p className="text-[10px] text-amber-300">等待审批节点：{selectedRun.pending_node}</p>
              )}
              {selectedRun.approved_by && (
                <p className="text-[10px] text-emerald-300">
                  审批人 {selectedRun.approved_by}
                  {selectedRun.approval_reason ? ` · ${selectedRun.approval_reason}` : ""}
                </p>
              )}
              {selectedRun.error && (
                <p className="break-words rounded border border-rose-500/20 bg-rose-500/5 p-1.5 text-[10px] text-rose-300">
                  {selectedRun.error}
                </p>
              )}

              {(!selectedRun.results || selectedRun.results.length === 0) ? (
                <p className="text-[10px] text-slate-500">暂无节点结果。</p>
              ) : (
                <ul className="space-y-1">
                  {selectedRun.results.map((node) => (
                    <li key={node.node_id} className="rounded border border-white/5 px-2 py-1.5">
                      <div className="flex items-center gap-1.5 text-[10px]">
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${
                            node.error ? "bg-rose-400" : "bg-emerald-400"
                          }`}
                        />
                        <span className="truncate text-slate-300">{node.node_id}</span>
                        <span className={`ml-auto ${node.error ? "text-rose-300" : "text-slate-600"}`}>
                          {node.error ? "FAILED" : formatDuration(node.duration)}
                        </span>
                      </div>
                      {node.error && (
                        <p className="mt-0.5 break-words text-[9px] text-rose-300">{node.error}</p>
                      )}
                      {node.output && (
                        <details className="mt-0.5">
                          <summary className="cursor-pointer text-[9px] text-slate-500">输出</summary>
                          <pre className="mt-0.5 max-h-28 overflow-auto rounded bg-ink-950 p-1.5 text-[9px] text-slate-400">
                            {JSON.stringify(node.output, null, 2)}
                          </pre>
                        </details>
                      )}
                    </li>
                  ))}
                </ul>
              )}

              {selectedRun.skipped && selectedRun.skipped.length > 0 && (
                <p className="text-[9px] text-slate-500">
                  跳过：{selectedRun.skipped.join(", ")}
                </p>
              )}
            </div>
          )}
        </section>
      </div>
    </aside>
  );
}
