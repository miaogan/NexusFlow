import { useCallback, useEffect, useMemo, useState } from "react";
import {
  callSubAgent,
  createSubAgent,
  deleteSubAgent,
  hasPermission,
  listKnowledgeBases,
  listSkills,
  listSubAgents,
} from "../api/client";
import type {
  KnowledgeBase,
  SkillInfo,
  SubAgentCallResult,
  SubAgentInput,
  SubAgentRecord,
} from "../types";
import { Button, Card, EmptyState, PageHeader, Spinner, Tag } from "../components/ui";

const inputClass =
  "w-full rounded-lg border border-white/10 bg-ink-950 px-3 py-2 text-xs text-slate-200 outline-none focus:border-accent/40";

type SubAgentKind = "llm" | "sandbox" | "http";

interface KindMeta {
  kind: SubAgentKind;
  label: string;
  badge: string;
  hint: string;
}

// 新建时的三种形态；顺序即推荐顺序（领域专家零代码最轻量）。
const KINDS: KindMeta[] = [
  {
    kind: "llm",
    label: "领域专家（零代码）",
    badge: "领域专家",
    hint: "由 Agent Hub 内置大模型执行，只需配置专属 Prompt、知识库与工具白名单。",
  },
  {
    kind: "sandbox",
    label: "代码沙箱",
    badge: "代码沙箱",
    hint: "在隔离沙箱中运行 Python / Node 代码，从 stdin 读取 JSON、向 stdout 输出 JSON。",
  },
  {
    kind: "http",
    label: "远程服务",
    badge: "远程服务",
    hint: "转发到你自建的 HTTP 服务，按标准 JSON 协议同步返回结果。",
  },
];

function kindBadge(kind: string): string {
  switch (kind) {
    case "llm":
      return "领域专家";
    case "sandbox":
      return "代码沙箱";
    case "http":
      return "远程服务";
    default:
      return "内置";
  }
}

// Playground 默认入参模板：llm / sandbox 用通用 message，http 用 hello 示例。
function defaultTestInput(kind: string): string {
  return kind === "http" ? '{"message": "hello"}' : '{"message": "..."}';
}

interface FormState {
  name: string;
  kind: SubAgentKind;
  skills: string;
  endpoint: string;
  priority: string;
  timeout_ms: string;
  risk: string;
  runtime: string;
  timeout_seconds: string;
  packages: string;
  code: string;
  prompt: string;
  kb_ids: string[];
  tools: string;
}

const EMPTY_FORM: FormState = {
  name: "",
  kind: "llm",
  skills: "",
  endpoint: "",
  priority: "100",
  timeout_ms: "5000",
  risk: "read",
  runtime: "python",
  timeout_seconds: "10",
  packages: "",
  code: "",
  prompt: "",
  kb_ids: [],
  tools: "",
};

function errMsg(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const LLM_EXAMPLE = `{
  "name": "audit.expert",
  "kind": "llm",
  "capabilities": ["agent.call"],
  "skills": ["audit.review"],
  "prompt": "你是票据审核领域专家，依据知识库给出合规结论。",
  "kb_ids": ["kb_xxx"],
  "tools": ["search.query"],
  "priority": 80,
  "timeout_ms": 8000,
  "risk": "read"
}`;

const HTTP_EXAMPLE = `{
  "name": "expense.agent",
  "kind": "http",
  "capabilities": ["agent.call"],
  "endpoint": "http://my-agent:9000/v1/call",
  "skills": ["expense.approval"],
  "priority": 100,
  "timeout_ms": 5000,
  "risk": "read"
}`;

const SANDBOX_EXAMPLE = `{
  "name": "chart.agent",
  "kind": "sandbox",
  "capabilities": ["agent.call"],
  "skills": ["chart.render"],
  "priority": 120,
  "risk": "execute",
  "sandbox": {
    "runtime": "python",
    "timeout_seconds": 10,
    "packages": ["numpy"],
    "code": "import json, sys\\ninp = json.load(sys.stdin)\\nprint(json.dumps({'echo': inp}))"
  }
}`;

const STEP_STATUS_LABELS: Record<string, string> = {
  done: "完成",
  running: "运行中",
  error: "失败",
  skipped: "跳过",
};

interface StepLike {
  label?: string;
  kind?: string;
  status?: string;
  detail?: string;
  tool?: { name?: string };
}

// 返回数据里的 steps 可能挂在顶层，也可能在 data 下。
function readSteps(result: SubAgentCallResult | null): StepLike[] {
  if (!result) return [];
  const direct = (result as unknown as { steps?: unknown }).steps;
  if (Array.isArray(direct)) return direct as StepLike[];
  const data = result.data as Record<string, unknown> | undefined;
  if (data && Array.isArray(data.steps)) return data.steps as StepLike[];
  return [];
}

function splitCSV(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function agentSummary(agent: SubAgentRecord): string {
  if (agent.kind === "llm") {
    return `知识库 ${agent.kb_ids?.length ?? 0} · 工具 ${agent.tools?.length ?? 0}`;
  }
  if (agent.kind === "sandbox") {
    return `sandbox · ${agent.sandbox?.runtime ?? "python"} · ${
      agent.sandbox?.timeout_seconds ?? 10
    }s · ${agent.sandbox?.code_bytes ?? 0}B`;
  }
  return agent.endpoint;
}

export default function SubAgents() {
  const canWrite = hasPermission("user:write");
  const [agents, setAgents] = useState<SubAgentRecord[]>([]);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [kbs, setKbs] = useState<KnowledgeBase[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [testCapability, setTestCapability] = useState("agent.call");
  const [testInput, setTestInput] = useState(defaultTestInput("llm"));
  const [testResult, setTestResult] = useState<string>("");
  const [testData, setTestData] = useState<SubAgentCallResult | null>(null);
  const [testing, setTesting] = useState(false);

  const current = useMemo(
    () => agents.find((agent) => agent.name === selected && agent.tenant_id) ?? null,
    [agents, selected],
  );
  const builtins = useMemo(
    () => agents.filter((agent) => !agent.tenant_id || agent.kind === "local"),
    [agents],
  );
  const customAgents = useMemo(
    () => agents.filter((agent) => agent.tenant_id && agent.kind !== "local"),
    [agents],
  );

  // 编辑已有 Agent 时形态固定；新建时可自由切换。
  const kindLocked = !canWrite || Boolean(selected);

  // 知识库多选项：合并接口列表与已选但不可见的 id，避免回填丢失。
  const kbOptions = useMemo(() => {
    const known = new Set(kbs.map((kb) => kb.id));
    const extras = form.kb_ids
      .filter((id) => !known.has(id))
      .map((id) => ({ id, name: id }));
    return [...kbs.map((kb) => ({ id: kb.id, name: kb.name })), ...extras];
  }, [kbs, form.kb_ids]);

  const steps = useMemo(() => readSteps(testData), [testData]);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [agentRes, skillRes] = await Promise.all([listSubAgents(), listSkills()]);
      // Empty repeated fields arrive as JSON null; normalize before rendering.
      setAgents(
        (agentRes.agents ?? []).map((agent) => ({
          ...agent,
          capabilities: agent.capabilities ?? [],
          skills: agent.skills ?? [],
          tools: agent.tools ?? [],
          kb_ids: agent.kb_ids ?? [],
        })),
      );
      setSkills(skillRes.skills ?? []);
    } catch (error_) {
      setError(errMsg(error_));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    if (!hasPermission("kb:read")) return;
    listKnowledgeBases()
      .then((res) => setKbs(res.knowledge_bases ?? []))
      .catch(() => setKbs([]));
  }, []);

  const flash = (message: string) => {
    setNotice(message);
    window.setTimeout(() => setNotice(null), 2500);
  };

  const pick = (agent: SubAgentRecord) => {
    setSelected(agent.name);
    setForm({
      name: agent.name,
      kind: agent.kind === "llm" || agent.kind === "sandbox" ? agent.kind : "http",
      skills: agent.skills.join(", "),
      endpoint: agent.endpoint,
      priority: String(agent.priority),
      timeout_ms: "5000",
      risk: agent.risk || "read",
      runtime: agent.sandbox?.runtime ?? "python",
      timeout_seconds: String(agent.sandbox?.timeout_seconds ?? 10),
      packages: (agent.sandbox?.packages ?? []).join(", "),
      code: "",
      prompt: agent.prompt ?? "",
      kb_ids: agent.kb_ids ?? [],
      tools: (agent.tools ?? []).join(", "),
    });
    setTestCapability(agent.capabilities[0] ?? "agent.call");
    setTestInput(defaultTestInput(agent.kind));
    setTestResult("");
    setTestData(null);
  };

  const reset = () => {
    setSelected(null);
    setForm(EMPTY_FORM);
    setTestInput(defaultTestInput("llm"));
    setTestResult("");
    setTestData(null);
  };

  const toggleKB = (id: string) => {
    if (form.kb_ids.includes(id)) {
      setForm({ ...form, kb_ids: form.kb_ids.filter((item) => item !== id) });
      return;
    }
    if (form.kb_ids.length >= 16) {
      setError("知识库最多选择 16 个");
      return;
    }
    setForm({ ...form, kb_ids: [...form.kb_ids, id] });
  };

  const save = async () => {
    if (!canWrite || busy) return;
    const name = form.name.trim();
    if (!name) {
      setError("名称必填");
      return;
    }
    if (form.kind === "llm" && !form.prompt.trim()) {
      setError("领域专家必须填写专属 Prompt");
      return;
    }
    // 保留已有 capabilities，并确保至少包含 agent.call。
    const capabilities = Array.from(
      new Set([...(current?.capabilities ?? []), "agent.call"]),
    );
    const input: SubAgentInput = {
      name,
      kind: form.kind,
      capabilities,
      skills: splitCSV(form.skills),
      priority: Number(form.priority) || 100,
      timeout_ms: Number(form.timeout_ms) || 5000,
      risk: form.kind === "sandbox" ? "execute" : form.risk,
    };
    if (form.kind === "llm") {
      input.prompt = form.prompt.trim();
      input.kb_ids = form.kb_ids;
      input.tools = splitCSV(form.tools);
    } else if (form.kind === "http") {
      input.endpoint = form.endpoint.trim();
    } else {
      input.sandbox = {
        runtime: form.runtime,
        timeout_seconds: Number(form.timeout_seconds) || 10,
        packages: splitCSV(form.packages),
      };
      // 留空表示沿用后端已存代码。
      if (form.code.trim()) input.sandbox.code = form.code;
    }
    setBusy(true);
    setError(null);
    try {
      await createSubAgent(input);
      flash(`已保存 ${input.name}`);
      await reload();
      setSelected(input.name);
    } catch (error_) {
      setError(errMsg(error_));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!canWrite || !current || busy) return;
    if (!window.confirm(`确定删除 SubAgent「${current.name}」吗？`)) return;
    setBusy(true);
    setError(null);
    try {
      await deleteSubAgent(current.name);
      flash(`已删除 ${current.name}`);
      reset();
      await reload();
    } catch (error_) {
      setError(errMsg(error_));
    } finally {
      setBusy(false);
    }
  };

  const runTest = async () => {
    if (!current || testing) return;
    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(testInput) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("input 必须是 JSON 对象");
      }
      payload = parsed as Record<string, unknown>;
    } catch (error_) {
      setError(errMsg(error_));
      return;
    }
    setTesting(true);
    setError(null);
    setTestResult("");
    setTestData(null);
    try {
      const result = await callSubAgent(current.name, testCapability, payload);
      setTestResult(JSON.stringify(result, null, 2));
      setTestData(result);
    } catch (error_) {
      setError(errMsg(error_));
    } finally {
      setTesting(false);
    }
  };

  return (
    <div>
      <PageHeader
        title="SubAgent 管理"
        description="内置 Agent 只读展示；按领域专家 / 代码沙箱 / 远程服务三种形态注册，供动态技能路由与在线调试"
        actions={
          <>
            <Button variant="ghost" onClick={() => void reload()} disabled={loading || busy}>
              刷新
            </Button>
            <Button variant="subtle" onClick={reset} disabled={busy}>
              新建
            </Button>
          </>
        }
      />

      {!canWrite && (
        <div className="panel mb-4 p-3 text-xs text-amber-300">
          当前账号只有查看权限；保存与删除需要 user:write。
        </div>
      )}
      {error && <div className="panel mb-4 p-3 text-xs text-rose-300">{error}</div>}
      {notice && <div className="panel mb-4 p-3 text-xs text-emerald-300">{notice}</div>}

      <div className="grid gap-4 xl:grid-cols-[1fr,1.1fr]">
        <div className="space-y-4">
          <Card title={`内置 Agent · ${builtins.length}`}>
            <p className="mb-3 text-[10px] leading-relaxed text-slate-500">
              由 agent-hub 启动时注册，供意图识别、摘要与记忆链路使用；只读，不可编辑或删除。
            </p>
            {builtins.length === 0 ? (
              <p className="text-xs text-slate-500">agent-hub 未开启内置 Agent。</p>
            ) : (
              <ul className="space-y-2">
                {builtins.map((agent) => (
                  <li
                    key={`builtin/${agent.name}`}
                    className="rounded-lg border border-white/5 bg-white/[0.02] p-3"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-medium text-slate-200">{agent.name}</span>
                      <Tag>{kindBadge(agent.kind)}</Tag>
                      <span className="rounded bg-white/5 px-1.5 py-0.5 text-[9px] text-slate-400">
                        只读
                      </span>
                      <span className="ml-auto text-[9px] text-slate-500">
                        risk {agent.risk} · priority {agent.priority}
                      </span>
                    </div>
                    <div className="mt-2 flex flex-wrap gap-1">
                      {agent.capabilities.map((capability) => (
                        <span
                          key={capability}
                          className="rounded bg-white/5 px-1.5 py-0.5 text-[9px] text-slate-400"
                        >
                          {capability}
                        </span>
                      ))}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card
            title={`自定义 SubAgent · ${customAgents.length}`}
            action={loading ? <Spinner className="h-3 w-3" /> : undefined}
          >
            {customAgents.length === 0 && !loading ? (
              <EmptyState
                title="暂无自定义 SubAgent"
                hint="点击“新建”选择领域专家、代码沙箱或远程服务形态；内置 Agent 不在此列表。"
              />
            ) : (
              <ul className="space-y-2">
                {customAgents.map((agent) => (
                  <li
                    key={`${agent.tenant_id}/${agent.name}`}
                    className={`cursor-pointer rounded-lg border p-3 transition ${
                      selected === agent.name
                        ? "border-accent/40 bg-accent/5"
                        : "border-white/5 bg-white/[0.02] hover:border-white/10"
                    }`}
                    onClick={() => pick(agent)}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-medium text-slate-200">{agent.name}</span>
                      <Tag>{kindBadge(agent.kind)}</Tag>
                      <span
                        className={`rounded px-1.5 py-0.5 text-[9px] ${
                          agent.healthy
                            ? "bg-emerald-500/10 text-emerald-300"
                            : "bg-rose-500/10 text-rose-300"
                        }`}
                      >
                        {agent.healthy ? "healthy" : "unhealthy"}
                      </span>
                      <span className="ml-auto text-[9px] text-slate-500">
                        priority {agent.priority}
                      </span>
                    </div>
                    <div className="mt-2 flex flex-wrap gap-1">
                      {agent.capabilities.map((capability) => (
                        <span
                          key={capability}
                          className="rounded bg-white/5 px-1.5 py-0.5 text-[9px] text-slate-400"
                        >
                          {capability}
                        </span>
                      ))}
                      {agent.skills.map((skill) => (
                        <span
                          key={skill}
                          className="rounded bg-accent/10 px-1.5 py-0.5 text-[9px] text-accent"
                        >
                          {skill}
                        </span>
                      ))}
                    </div>
                    <p className="mt-1.5 truncate text-[10px] text-slate-500">
                      {agentSummary(agent)}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>

        <div className="space-y-4">
          <Card
            title={selected ? `编辑 · ${selected}` : "新建 SubAgent"}
            action={
              selected && canWrite ? (
                <Button
                  variant="danger"
                  className="px-2 py-1 text-[10px]"
                  onClick={() => void remove()}
                  disabled={busy}
                >
                  删除
                </Button>
              ) : undefined
            }
          >
            <div className="space-y-3">
              <label className="block">
                <span className="mb-1 block text-[10px] text-slate-500">名称</span>
                <input
                  value={form.name}
                  onChange={(event) => setForm({ ...form, name: event.target.value })}
                  placeholder="expense.agent"
                  disabled={Boolean(selected) || !canWrite}
                  className={inputClass}
                />
              </label>

              <div>
                <span className="mb-1 block text-[10px] text-slate-500">形态</span>
                <div className="grid gap-2 sm:grid-cols-3">
                  {KINDS.map((meta) => {
                    const active = form.kind === meta.kind;
                    return (
                      <button
                        key={meta.kind}
                        type="button"
                        onClick={() => setForm({ ...form, kind: meta.kind })}
                        disabled={kindLocked}
                        className={`rounded-lg border px-3 py-2 text-left transition ${
                          active
                            ? "border-accent/50 bg-accent/10"
                            : "border-white/10 bg-white/[0.02] hover:border-accent/30"
                        } ${kindLocked ? "cursor-not-allowed opacity-60" : ""}`}
                      >
                        <span
                          className={`block text-xs font-medium ${
                            active ? "text-accent" : "text-slate-200"
                          }`}
                        >
                          {meta.label}
                        </span>
                        <span className="mt-1 block text-[10px] leading-relaxed text-slate-500">
                          {meta.hint}
                        </span>
                      </button>
                    );
                  })}
                </div>
                {selected && (
                  <p className="mt-1 text-[10px] text-slate-500">
                    编辑时形态固定；如需更换形态请新建一个 Agent。
                  </p>
                )}
              </div>

              <label className="block">
                <span className="mb-1 block text-[10px] text-slate-500">
                  skills（逗号分隔，如 expense.approval）
                </span>
                <input
                  value={form.skills}
                  onChange={(event) => setForm({ ...form, skills: event.target.value })}
                  disabled={!canWrite}
                  className={inputClass}
                />
              </label>

              {form.kind === "llm" && (
                <>
                  <label className="block">
                    <span className="mb-1 block text-[10px] text-slate-500">
                      专属 Prompt（必填，最长 8000 字）
                    </span>
                    <textarea
                      value={form.prompt}
                      onChange={(event) => setForm({ ...form, prompt: event.target.value })}
                      rows={8}
                      maxLength={8000}
                      placeholder="你是票据审核领域专家，请依据知识库内容给出合规结论，并说明引用依据。"
                      disabled={!canWrite}
                      className={inputClass}
                    />
                    <span className="mt-1 block text-right text-[10px] text-slate-600">
                      {form.prompt.length} / 8000
                    </span>
                  </label>

                  <div>
                    <span className="mb-1 block text-[10px] text-slate-500">
                      知识库隔离（多选，最多 16 个；留空表示不检索知识库）
                    </span>
                    {kbOptions.length === 0 ? (
                      <p className="rounded-lg border border-white/5 px-3 py-2 text-[10px] text-slate-500">
                        暂无可选知识库；也可以先在“知识库”页面创建。
                      </p>
                    ) : (
                      <div className="max-h-36 space-y-1 overflow-auto rounded-lg border border-white/5 p-2">
                        {kbOptions.map((kb) => (
                          <label
                            key={kb.id}
                            className="flex cursor-pointer items-center gap-2 text-xs text-slate-300"
                          >
                            <input
                              type="checkbox"
                              checked={form.kb_ids.includes(kb.id)}
                              onChange={() => toggleKB(kb.id)}
                              disabled={!canWrite}
                              className="accent-[color:var(--accent)]"
                            />
                            <span>{kb.name}</span>
                            <span className="text-[10px] text-slate-600">{kb.id}</span>
                          </label>
                        ))}
                      </div>
                    )}
                    <span className="mt-1 block text-[10px] text-slate-600">
                      已选 {form.kb_ids.length} 个
                    </span>
                  </div>

                  <label className="block">
                    <span className="mb-1 block text-[10px] text-slate-500">
                      工具白名单（逗号分隔，留空表示只用模型自身能力）
                    </span>
                    <input
                      value={form.tools}
                      onChange={(event) => setForm({ ...form, tools: event.target.value })}
                      placeholder="search.query, sandbox.execute, workflow.run"
                      disabled={!canWrite}
                      className={inputClass}
                    />
                    <span className="mt-1 block text-[10px] text-slate-600">
                      可用：search.query / sandbox.execute / workflow.run
                    </span>
                  </label>
                </>
              )}

              {form.kind === "http" && (
                <div className="grid gap-3 sm:grid-cols-[1fr,140px]">
                  <label className="block">
                    <span className="mb-1 block text-[10px] text-slate-500">Endpoint（http(s)）</span>
                    <input
                      value={form.endpoint}
                      onChange={(event) => setForm({ ...form, endpoint: event.target.value })}
                      placeholder="http://my-agent:9000/v1/call"
                      disabled={!canWrite}
                      className={inputClass}
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[10px] text-slate-500">风险等级</span>
                    <select
                      value={form.risk}
                      onChange={(event) => setForm({ ...form, risk: event.target.value })}
                      disabled={!canWrite}
                      className={inputClass}
                    >
                      <option value="read">read（只读）</option>
                      <option value="write">write（写入）</option>
                      <option value="execute">execute（执行）</option>
                      <option value="external">external（外部）</option>
                    </select>
                  </label>
                </div>
              )}

              {form.kind === "sandbox" && (
                <>
                  <div className="grid gap-3 sm:grid-cols-3">
                    <label className="block">
                      <span className="mb-1 block text-[10px] text-slate-500">运行时</span>
                      <select
                        value={form.runtime}
                        onChange={(event) => setForm({ ...form, runtime: event.target.value })}
                        disabled={!canWrite}
                        className={inputClass}
                      >
                        <option value="python">python</option>
                        <option value="node">node</option>
                      </select>
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-[10px] text-slate-500">超时（秒）</span>
                      <input
                        value={form.timeout_seconds}
                        onChange={(event) =>
                          setForm({ ...form, timeout_seconds: event.target.value })
                        }
                        disabled={!canWrite}
                        className={inputClass}
                      />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-[10px] text-slate-500">依赖包</span>
                      <input
                        value={form.packages}
                        onChange={(event) => setForm({ ...form, packages: event.target.value })}
                        placeholder="numpy, pandas"
                        disabled={!canWrite}
                        className={inputClass}
                      />
                    </label>
                  </div>
                  <label className="block">
                    <span className="mb-1 block text-[10px] text-slate-500">
                      代码{current?.sandbox?.configured ? "（留空保留现有代码）" : ""}
                    </span>
                    <textarea
                      value={form.code}
                      onChange={(event) => setForm({ ...form, code: event.target.value })}
                      rows={7}
                      placeholder="import json&#10;print(json.dumps({'ok': True}))"
                      disabled={!canWrite}
                      className={`${inputClass} font-mono`}
                    />
                  </label>
                </>
              )}

              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block">
                  <span className="mb-1 block text-[10px] text-slate-500">优先级（越小越优先）</span>
                  <input
                    value={form.priority}
                    onChange={(event) => setForm({ ...form, priority: event.target.value })}
                    disabled={!canWrite}
                    className={inputClass}
                  />
                </label>
                {form.kind !== "sandbox" && (
                  <label className="block">
                    <span className="mb-1 block text-[10px] text-slate-500">超时（毫秒）</span>
                    <input
                      value={form.timeout_ms}
                      onChange={(event) => setForm({ ...form, timeout_ms: event.target.value })}
                      disabled={!canWrite}
                      className={inputClass}
                    />
                  </label>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  onClick={() => void save()}
                  disabled={
                    !canWrite ||
                    busy ||
                    !form.name.trim() ||
                    (form.kind === "llm" && !form.prompt.trim())
                  }
                >
                  {busy ? "保存中…" : "保存"}
                </Button>
                {selected && (
                  <Button variant="ghost" onClick={reset} disabled={busy}>
                    取消选择
                  </Button>
                )}
                <span className="text-[10px] text-slate-500">
                  保存受 AGENT_HUB_DYNAMIC_REGISTRATION 控制
                </span>
              </div>
            </div>
          </Card>

          <Card title="在线调试 Playground">
            {!current ? (
              <p className="text-xs text-slate-500">在左侧选择一个 SubAgent。</p>
            ) : (
              <div className="space-y-3">
                <label className="block">
                  <span className="mb-1 block text-[10px] text-slate-500">capability</span>
                  <select
                    value={testCapability}
                    onChange={(event) => setTestCapability(event.target.value)}
                    className={inputClass}
                  >
                    {current.capabilities.map((capability) => (
                      <option key={capability} value={capability}>
                        {capability}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="mb-1 block text-[10px] text-slate-500">input（JSON）</span>
                  <textarea
                    value={testInput}
                    onChange={(event) => setTestInput(event.target.value)}
                    rows={5}
                    className={`${inputClass} font-mono`}
                  />
                  <span className="mt-1 block text-[10px] text-slate-600">
                    已按形态填入默认模板：领域专家 / 代码沙箱为 message，远程服务为 hello 示例。
                  </span>
                </label>
                <Button onClick={() => void runTest()} disabled={testing}>
                  {testing ? "调用中…" : "调用"}
                </Button>

                {steps.length > 0 && (
                  <div className="rounded-lg border border-white/5 bg-white/[0.02] p-2">
                    <p className="mb-1 text-[10px] text-slate-500">
                      内部步骤 · {steps.length}
                    </p>
                    <ul className="space-y-1">
                      {steps.map((step, index) => {
                        const isTool = step.kind === "tool" || Boolean(step.tool);
                        const title =
                          isTool && step.tool?.name
                            ? step.tool.name
                            : step.label || `步骤 ${index + 1}`;
                        return (
                          <li
                            key={`${index}-${title}`}
                            className="rounded border border-white/5 bg-ink-950/60 px-2 py-1"
                          >
                            <div className="flex items-center gap-1.5">
                              <span className="shrink-0 font-mono text-[9px] text-slate-600">
                                {String(index + 1).padStart(2, "0")}
                              </span>
                              <span
                                className={`shrink-0 rounded px-1 text-[9px] ${
                                  isTool
                                    ? "bg-amber-400/15 text-amber-300"
                                    : "bg-accent/10 text-accent"
                                }`}
                              >
                                {isTool ? "工具" : "步骤"}
                              </span>
                              <span className="min-w-0 flex-1 truncate text-[10px] text-slate-200">
                                {title}
                              </span>
                              <span className="shrink-0 text-[9px] text-slate-500">
                                {STEP_STATUS_LABELS[step.status ?? ""] ?? step.status ?? ""}
                              </span>
                            </div>
                            {step.detail && (
                              <p className="mt-0.5 break-words text-[9px] leading-relaxed text-slate-500">
                                {step.detail}
                              </p>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}

                {testResult && (
                  <pre className="max-h-64 overflow-auto rounded-lg border border-white/5 bg-ink-950 p-3 text-[10px] text-slate-300">
                    {testResult}
                  </pre>
                )}
              </div>
            )}
          </Card>

          <Card title={`技能 · ${skills.length}`}>
            {skills.length === 0 ? (
              <p className="text-xs text-slate-500">当前租户暂无技能；在 Agent 的 skills 中声明后即可被路由。</p>
            ) : (
              <ul className="space-y-1.5">
                {skills.map((skill) => (
                  <li
                    key={skill.skill}
                    className="flex items-center justify-between gap-2 rounded bg-white/[0.02] px-2 py-1 text-[10px]"
                  >
                    <span className="text-accent">{skill.skill}</span>
                    <span className="text-slate-500">
                      → {skill.agent} · priority {skill.priority}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card title="创建标准与示例">
            <ol className="list-decimal space-y-1 pl-4 text-[10px] leading-relaxed text-slate-400">
              <li>
                命名使用小写字母、数字和点（如 <code>expense.agent</code>），同租户内唯一；
                <code>local.*</code> 为内置保留前缀。
              </li>
              <li>
                <code>capabilities</code> 至少包含 <code>agent.call</code>；
                <code>skills</code> 决定动态技能路由，priority 越小越优先。
              </li>
              <li>
                领域专家：<code>kind=llm</code>，专属 <code>prompt</code> 必填（≤8000 字），
                <code>kb_ids</code> 隔离知识库（≤16 个，空表示不检索），
                <code>tools</code> 为工具白名单。
              </li>
              <li>
                远程服务：<code>endpoint</code> 必须是可访问的 POST JSON 地址，返回{" "}
                <code>{'{"ok":true,"data":{}}'}</code>，默认 5s 超时。
              </li>
              <li>
                代码沙箱：runtime 支持 python / node，超时不超过 60s，代码从 stdin 读取
                JSON、向 stdout 输出 JSON。
              </li>
              <li>
                写入受 <code>AGENT_HUB_DYNAMIC_REGISTRATION</code> 控制；内置{" "}
                <code>local.*</code> 只读，不能覆盖或删除。
              </li>
            </ol>
            <div className="mt-3 space-y-2">
              <p className="text-[10px] uppercase tracking-wider text-slate-500">领域专家示例</p>
              <pre className="max-h-56 overflow-auto rounded-lg border border-white/5 bg-ink-950 p-3 text-[10px] leading-relaxed text-slate-300">
                {LLM_EXAMPLE}
              </pre>
              <p className="text-[10px] uppercase tracking-wider text-slate-500">远程服务示例</p>
              <pre className="max-h-52 overflow-auto rounded-lg border border-white/5 bg-ink-950 p-3 text-[10px] leading-relaxed text-slate-300">
                {HTTP_EXAMPLE}
              </pre>
              <p className="text-[10px] uppercase tracking-wider text-slate-500">代码沙箱示例</p>
              <pre className="max-h-56 overflow-auto rounded-lg border border-white/5 bg-ink-950 p-3 text-[10px] leading-relaxed text-slate-300">
                {SANDBOX_EXAMPLE}
              </pre>
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
