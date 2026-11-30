import { useCallback, useEffect, useMemo, useState } from "react";
import {
  deleteGuardrailPolicy,
  getGuardrailPolicy,
  getGuardrailStats,
  hasPermission,
  listGuardrailEvents,
  scanGuardrail,
  updateGuardrailPolicy,
} from "../api/client";
import type {
  GuardrailEvent,
  GuardrailPolicyResponse,
  GuardrailScanResult,
  GuardrailStats,
} from "../types";
import { Button, Card, PageHeader, Select, Spinner, Tag } from "../components/ui";

const MODE_OPTIONS = [
  { value: "observe", label: "观察（只记录）" },
  { value: "enforce", label: "强制（拦截）" },
  { value: "off", label: "关闭" },
];

const ACTION_OPTIONS = [
  { value: "", label: "全部动作" },
  { value: "block", label: "拦截" },
  { value: "review", label: "复审" },
  { value: "mask", label: "脱敏" },
  { value: "allow", label: "放行" },
];

function pretty(value: unknown): string {
  return JSON.stringify(value ?? {}, null, 2);
}

function actionTone(action: string): string {
  switch (action) {
    case "block":
      return "border-rose-500/30 bg-rose-500/10 text-rose-200";
    case "review":
      return "border-amber-500/30 bg-amber-500/10 text-amber-200";
    case "mask":
      return "border-sky-500/30 bg-sky-500/10 text-sky-200";
    default:
      return "border-white/10 bg-white/5 text-slate-300";
  }
}

export default function Guardrail() {
  const canWrite = hasPermission("guardrail:write");
  const [tab, setTab] = useState<"policy" | "events">("policy");
  const [policy, setPolicy] = useState<GuardrailPolicyResponse | null>(null);
  const [mode, setMode] = useState("observe");
  const [policyText, setPolicyText] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dryText, setDryText] = useState("");
  const [dryResult, setDryResult] = useState<GuardrailScanResult | null>(null);
  const [dryBusy, setDryBusy] = useState(false);
  const [events, setEvents] = useState<GuardrailEvent[]>([]);
  const [actionFilter, setActionFilter] = useState("");
  const [stats, setStats] = useState<GuardrailStats | null>(null);

  const loadPolicy = useCallback(() => {
    getGuardrailPolicy()
      .then((res) => {
        setPolicy(res);
        setMode(res.found ? res.mode : "observe");
        setPolicyText(pretty(res.policy ?? res.default_policy));
        setError(null);
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
  }, []);

  const loadEvents = useCallback(() => {
    Promise.all([listGuardrailEvents(50, actionFilter), getGuardrailStats()])
      .then(([eventsRes, statsRes]) => {
        setEvents(eventsRes.events ?? []);
        setStats(statsRes);
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [actionFilter]);

  useEffect(() => {
    loadPolicy();
  }, [loadPolicy]);

  useEffect(() => {
    loadEvents();
  }, [loadEvents]);

  const categoryEntries = useMemo(
    () => Object.entries(stats?.by_category ?? {}).sort((a, b) => b[1] - a[1]),
    [stats],
  );

  const save = async () => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(policyText);
    } catch (e) {
      setError(`策略 JSON 无效：${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await updateGuardrailPolicy({ mode, policy: parsed });
      setPolicy(res);
      setPolicyText(pretty(res.policy ?? parsed));
      setNotice("策略已保存，租户缓存最多 30 秒后生效。");
      loadEvents();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const reset = async () => {
    if (!window.confirm("恢复继承全局策略？当前租户覆盖将被删除。")) return;
    setSaving(true);
    setError(null);
    try {
      await deleteGuardrailPolicy();
      setNotice("已恢复继承全局策略。");
      loadPolicy();
      loadEvents();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const dryRun = async () => {
    if (!dryText.trim()) return;
    setDryBusy(true);
    setError(null);
    try {
      setDryResult(await scanGuardrail(dryText, "input"));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setDryBusy(false);
    }
  };

  return (
    <div>
      <PageHeader
        title="内容门禁"
        description="本地规则引擎的策略、干跑与拦截事件；不依赖外部模型或厂商 API"
        actions={
          <Button variant="ghost" onClick={() => { loadPolicy(); loadEvents(); }}>
            刷新
          </Button>
        }
      />

      {error && (
        <div className="mb-3 rounded-lg border border-rose-500/20 bg-rose-500/5 p-3 text-xs text-rose-200">
          {error}
        </div>
      )}
      {notice && (
        <div className="mb-3 rounded-lg border border-emerald-500/20 bg-emerald-500/5 p-3 text-xs text-emerald-200">
          {notice}
        </div>
      )}

      <div className="mb-4 grid grid-cols-2 gap-2 md:grid-cols-4">
        {[
          { label: "近 7 天判定", value: stats?.total ?? 0 },
          { label: "拦截判定", value: stats?.block ?? 0 },
          { label: "复审", value: stats?.review ?? 0 },
          { label: "脱敏", value: stats?.mask ?? 0 },
        ].map((item) => (
          <div key={item.label} className="panel p-3">
            <p className="text-[10px] text-slate-500">{item.label}</p>
            <p className="mt-1 font-mono text-lg text-slate-200">{item.value}</p>
          </div>
        ))}
      </div>

      <div className="mb-3 flex items-center gap-1">
        {[
          { key: "policy" as const, label: "策略" },
          { key: "events" as const, label: "事件" },
        ].map((item) => (
          <button
            key={item.key}
            type="button"
            onClick={() => setTab(item.key)}
            className={`rounded-lg px-3 py-1.5 text-xs transition ${
              tab === item.key
                ? "bg-accent/10 text-accent"
                : "text-slate-400 hover:bg-white/5 hover:text-slate-200"
            }`}
          >
            {item.label}
          </button>
        ))}
        {loading && <Spinner className="ml-2 h-3 w-3" />}
      </div>

      {tab === "policy" ? (
        <Card title="租户策略">
          <div className="mb-3 flex flex-wrap items-center gap-2 text-[10px] text-slate-500">
            <span>模式</span>
            <Select value={mode} onChange={setMode} className="max-w-48" options={MODE_OPTIONS} />
            <Tag>{policy?.found ? `租户覆盖 · ${policy.version}` : "继承全局策略"}</Tag>
            {policy?.updated_by && <span>最近修改：{policy.updated_by}</span>}
          </div>

          <textarea
            value={policyText}
            onChange={(e) => setPolicyText(e.target.value)}
            spellCheck={false}
            className="h-96 w-full resize-y rounded-lg border border-white/10 bg-black/30 p-3 font-mono text-[11px] leading-relaxed text-slate-200 outline-none focus:border-accent/40"
          />

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button onClick={save} disabled={!canWrite || saving}>
              {saving ? "保存中…" : "保存策略"}
            </Button>
            {policy?.found && (
              <Button variant="ghost" onClick={reset} disabled={!canWrite || saving}>
                恢复继承
              </Button>
            )}
            {!canWrite && <span className="text-[10px] text-slate-500">需要 guardrail:write 权限</span>}
          </div>

          <div className="mt-4 border-t border-white/5 pt-3">
            <p className="mb-2 text-[10px] text-slate-500">
              干跑：使用当前保存的租户策略或内置策略，不会写入事件
            </p>
            <div className="flex gap-2">
              <input
                value={dryText}
                onChange={(e) => setDryText(e.target.value)}
                placeholder="输入一段文本，例如：这是一段测试内容"
                className="min-w-0 flex-1 rounded-lg border border-white/10 bg-black/20 px-3 py-2 text-xs text-slate-200 outline-none focus:border-accent/40"
              />
              <Button variant="ghost" onClick={dryRun} disabled={dryBusy || !dryText.trim()}>
                {dryBusy ? "检测中…" : "检测"}
              </Button>
            </div>
            {dryResult && (
              <div className="mt-2 rounded-lg border border-white/5 bg-white/[0.02] p-3 text-[11px] text-slate-300">
                <div className="flex items-center gap-2">
                  <span className={`rounded-full border px-2 py-0.5 ${actionTone(dryResult.action)}`}>
                    {dryResult.action}
                  </span>
                  <span className="text-slate-500">mode: {dryResult.mode}</span>
                  <span className="text-slate-500">policy: {dryResult.policy_version}</span>
                </div>
                {dryResult.categories.length > 0 && (
                  <p className="mt-2 text-slate-400">
                    命中：{dryResult.categories.map((hit) => hit.category).join("、")}
                  </p>
                )}
                {dryResult.masked_text && (
                  <p className="mt-2 whitespace-pre-wrap text-slate-400">{dryResult.masked_text}</p>
                )}
              </div>
            )}
          </div>
        </Card>
      ) : (
        <Card title="最近事件">
          <div className="mb-3 flex flex-wrap items-center gap-2 text-[10px] text-slate-500">
            <Select
              value={actionFilter}
              onChange={setActionFilter}
              className="max-w-40"
              options={ACTION_OPTIONS}
            />
            {categoryEntries.length > 0 && (
              <span>
                分类命中：{categoryEntries.map(([name, count]) => `${name} ${count}`).join(" · ")}
              </span>
            )}
          </div>
          {events.length === 0 ? (
            <p className="py-8 text-center text-xs text-slate-500">暂无事件。切到 enforce 或产生命中后会出现。</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[11px]">
                <thead className="text-[10px] text-slate-500">
                  <tr className="border-b border-white/5">
                    <th className="py-2 pr-3">时间</th>
                    <th className="py-2 pr-3">方向</th>
                    <th className="py-2 pr-3">动作</th>
                    <th className="py-2 pr-3">分类</th>
                    <th className="py-2 pr-3">来源</th>
                    <th className="py-2 pr-3">策略</th>
                    <th className="py-2">耗时</th>
                  </tr>
                </thead>
                <tbody>
                  {events.map((event) => (
                    <tr key={event.id} className="border-b border-white/[0.03] text-slate-300">
                      <td className="py-2 pr-3 text-slate-400">
                        {new Date(event.ts).toLocaleString()}
                      </td>
                      <td className="py-2 pr-3">{event.direction}</td>
                      <td className="py-2 pr-3">
                        <span className={`rounded-full border px-2 py-0.5 ${actionTone(event.action)}`}>
                          {event.action}
                        </span>
                      </td>
                      <td className="py-2 pr-3 text-slate-400">
                        {event.categories.length > 0 ? event.categories.join("、") : "-"}
                      </td>
                      <td className="py-2 pr-3">{event.surface}</td>
                      <td className="py-2 pr-3 font-mono text-[10px] text-slate-500">
                        {event.policy_version || "-"}
                      </td>
                      <td className="py-2 font-mono text-[10px] text-slate-500">
                        {event.latency_ms}ms
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
