import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useOutletContext } from "react-router-dom";
import {
  getSystemCapabilities,
  getUsage,
  hasPermission,
  listApprovals,
  listKnowledgeBases,
  listTasks,
  listWorkflowRuns,
} from "../api/client";
import type { LayoutContext } from "../components/Layout";
import type {
  KnowledgeBase,
  SystemCapabilities,
  TaskSummary,
  UsageResponse,
  WorkflowRunState,
} from "../types";
import {
  Button,
  Card,
  EmptyState,
  formatBytes,
  PageHeader,
  ProgressBar,
  StatePill,
} from "../components/ui";

function StatCard({ label, value, accent }: { label: string; value: number | string; accent: string }) {
  return (
    <div className="panel p-5">
      <p className="text-[10px] uppercase tracking-wider text-slate-500">{label}</p>
      <p className={`mt-2 text-3xl font-semibold ${accent}`}>{value}</p>
    </div>
  );
}

function QuotaCard({
  label,
  used,
  quota,
  percent,
}: {
  label: string;
  used: string;
  quota: string;
  percent: number;
}) {
  return (
    <div className="panel p-5">
      <p className="text-[10px] uppercase tracking-wider text-slate-500">{label}</p>
      <p className="mt-2 text-xl font-semibold text-slate-100">{used}</p>
      <p className="mt-0.5 text-[10px] text-slate-500">配额 {quota}</p>
      <div className="mt-2">
        <ProgressBar value={percent} />
      </div>
    </div>
  );
}

const CAPABILITY_LABELS: Record<string, string> = {
  parser: "文档解析",
  vector_index: "向量索引",
  llm_chat: "对话模型",
  state_store: "状态存储",
  queue: "消息队列",
  sandbox: "代码沙箱",
  guardrail: "内容门禁",
};

function quotaPercent(used: number, total: number): number {
  if (total <= 0) return 0; // unlimited: nothing to fill
  return Math.min(100, (used / total) * 100);
}

function formatQuota(total: number, formatter?: (n: number) => string): string {
  if (total <= 0) return "不限";
  return formatter ? formatter(total) : String(total);
}

export default function Dashboard() {
  const { kbID, kbReadOnly } = useOutletContext<LayoutContext>();
  const [recent, setRecent] = useState<TaskSummary[]>([]);
  const [stats, setStats] = useState({ total: 0, done: 0, failed: 0, running: 0 });
  const [usage, setUsage] = useState<UsageResponse | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [kbs, setKbs] = useState<KnowledgeBase[]>([]);
  const [pendingApprovals, setPendingApprovals] = useState<number | null>(null);
  const [runs, setRuns] = useState<WorkflowRunState[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [capabilities, setCapabilities] = useState<SystemCapabilities | null>(null);

  const refresh = useCallback(() => {
    setLoading(true);
    setError(null);
    setUsageError(null);
    Promise.all([
      listTasks(undefined, 6, 0, kbID),
      listTasks("COMPLETED", 1, 0, kbID),
      listTasks("FAILED", 1, 0, kbID),
    ])
      .then(([recentRes, doneRes, failedRes]) => {
        setRecent(recentRes.tasks);
        const total = recentRes.total;
        const done = doneRes.total;
        const failed = failedRes.total;
        setStats({ total, done, failed, running: Math.max(0, total - done - failed) });
      })
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));

    getUsage()
      .then(setUsage)
      .catch((e) => {
        setUsage(null);
        setUsageError(e instanceof Error ? e.message : String(e));
      });

    if (hasPermission("kb:read")) {
      listKnowledgeBases()
        .then((res) => setKbs(res.knowledge_bases))
        .catch(() => setKbs([]));
    }

    if (hasPermission("workflow:run")) {
      listApprovals("pending")
        .then((res) => setPendingApprovals((res.approvals ?? []).length))
        .catch(() => setPendingApprovals(null));
      listWorkflowRuns(6)
        .then((res) => setRuns(res.runs))
        .catch(() => setRuns([]));
    }
  }, [kbID]);

  useEffect(() => {
    setRecent([]);
    refresh();
  }, [refresh]);

  useEffect(() => {
    getSystemCapabilities()
      .then(setCapabilities)
      .catch(() => setCapabilities(null));
  }, []);

  const kbNames = useMemo(
    () => new Map(kbs.map((kb) => [kb.id, kb.name])),
    [kbs],
  );
  const perKB = usage?.usage.knowledge_bases ?? [];
  const degraded = Object.entries(capabilities?.components ?? {}).filter(
    ([, item]) => item.degraded,
  );
  const allReal = capabilities !== null && degraded.length === 0;

  return (
    <div>
      <PageHeader
        title="概览"
        description="文件向量化管道的整体运行状态"
        actions={
          <>
            {!kbReadOnly && (
              <Link to="/files">
                <Button>上传文件</Button>
              </Link>
            )}
            <Button variant="ghost" onClick={refresh}>
              刷新
            </Button>
          </>
        }
      />

      {capabilities && (
        <details
          className="panel mt-4 p-3"
          open={degraded.length > 0}
        >
          <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 text-xs">
            <span className="font-semibold text-slate-200">系统运行模式与健康自检</span>
            <span className="rounded bg-white/5 px-1.5 py-0.5 text-[10px] text-slate-400">
              {capabilities.mode}
            </span>
            {allReal ? (
              <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-300">
                生产就绪 · 全链路真实驱动
              </span>
            ) : (
              <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-300">
                {degraded.length} 项降级
              </span>
            )}
          </summary>
          <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {Object.entries(capabilities.components).map(([name, item]) => (
              <div
                key={name}
                className="rounded-lg border border-white/5 bg-ink-800/50 px-2.5 py-2"
              >
                <div className="flex items-center gap-1.5 text-[11px]">
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      item.degraded ? "bg-amber-400" : "bg-emerald-400"
                    }`}
                  />
                  <span className="text-slate-300">{CAPABILITY_LABELS[name] ?? name}</span>
                  <span
                    className={`ml-auto text-[9px] ${
                      item.degraded ? "text-amber-300" : "text-emerald-300"
                    }`}
                  >
                    {item.degraded ? "降级" : "真实"}
                  </span>
                </div>
                <p className="mt-1 truncate font-mono text-[9px] text-slate-500">
                  {item.driver}
                  {item.model ? ` · ${item.model}` : ""}
                </p>
                {item.detail && (
                  <p className="truncate text-[9px] text-slate-600">{item.detail}</p>
                )}
              </div>
            ))}
          </div>
          {degraded.length > 0 && (
            <p className="mt-2 text-[10px] leading-relaxed text-amber-300/90">
              当前
              {degraded
                .map(([name]) => CAPABILITY_LABELS[name] ?? name)
                .join("、")}
              处于演示降级模式；配置对应环境变量后可启用完整能力。
            </p>
          )}
        </details>
      )}

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatCard label="任务总数" value={stats.total} accent="text-slate-100" />
        <StatCard label="进行中" value={stats.running} accent="text-amber-300" />
        <StatCard label="已完成" value={stats.done} accent="text-emerald-300" />
        <StatCard label="失败" value={stats.failed} accent="text-rose-300" />
      </div>

      {usageError && (
        <div className="panel mt-4 p-3 text-xs text-amber-300">用量加载失败：{usageError}</div>
      )}

      {usage && (
        <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-3">
          <QuotaCard
            label="存储用量"
            used={formatBytes(usage.usage.storage_bytes)}
            quota={formatQuota(usage.quota.max_storage_bytes, formatBytes)}
            percent={quotaPercent(usage.usage.storage_bytes, usage.quota.max_storage_bytes)}
          />
          <QuotaCard
            label="文件数"
            used={String(usage.usage.file_count)}
            quota={formatQuota(usage.quota.max_files)}
            percent={quotaPercent(usage.usage.file_count, usage.quota.max_files)}
          />
          <QuotaCard
            label="问答 / 检索次数"
            used={String(usage.usage.query_count)}
            quota={formatQuota(usage.quota.max_queries)}
            percent={quotaPercent(usage.usage.query_count, usage.quota.max_queries)}
          />
        </div>
      )}

      {usage && (
        <div className="mt-4">
          <Card title="知识库用量">
            {perKB.length === 0 ? (
              <p className="text-xs text-slate-500">暂无按知识库的用量明细。</p>
            ) : (
              <ul className="divide-y divide-white/5">
                {perKB.map((kb) => (
                  <li key={kb.kb_id} className="flex items-center justify-between py-2 text-xs">
                    <span className="truncate text-slate-300">
                      {kbNames.get(kb.kb_id) ?? kb.kb_id}
                    </span>
                    <span className="text-[10px] text-slate-500">
                      {kb.file_count} 文件 · {formatBytes(kb.storage_bytes)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      )}

      <div className="mt-5 grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card title="最近任务" className="lg:col-span-2" action={<Link to="/tasks" className="text-[11px] text-accent hover:underline">查看全部</Link>}>
          {error ? (
            <p className="py-8 text-center text-xs text-rose-300">{error}</p>
          ) : loading && recent.length === 0 ? (
            <p className="py-8 text-center text-xs text-slate-500">加载中…</p>
          ) : recent.length === 0 ? (
            <EmptyState title="还没有任务" hint="去「文件管理」上传第一个文件，启动向量化管道。" />
          ) : (
            <ul className="divide-y divide-white/5">
              {recent.map((t) => (
                <li key={t.task_id} className="flex items-center justify-between py-2.5">
                  <div className="min-w-0">
                    <p className="truncate text-xs text-slate-200">{t.file_name || t.task_id}</p>
                    <p className="mt-0.5 font-mono text-[10px] text-slate-600">{t.task_id.slice(0, 8)}</p>
                  </div>
                  <div className="flex items-center gap-3">
                    <div className="w-24"><ProgressBar value={t.progress} /></div>
                    <StatePill state={t.status} />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card title="快捷入口">
          <div className="grid grid-cols-1 gap-2">
            <Link to="/files"><Button variant="subtle" className="w-full justify-start">文件上传与管理</Button></Link>
            <Link to="/tasks"><Button variant="subtle" className="w-full justify-start">任务状态跟踪</Button></Link>
            <Link to="/search"><Button variant="subtle" className="w-full justify-start">多路召回检索</Button></Link>
            <Link to="/sandbox"><Button variant="subtle" className="w-full justify-start">沙箱代码执行</Button></Link>
            <Link to="/workflow"><Button variant="subtle" className="w-full justify-start">DAG 工作流编排</Button></Link>
          </div>
        </Card>
      </div>

      {hasPermission("workflow:run") && (
        <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-3">
          <Card
            title="最近工作流运行"
            className="lg:col-span-2"
            action={<Link to="/approvals" className="text-[11px] text-accent hover:underline">查看全部</Link>}
          >
            {runs.length === 0 ? (
              <p className="py-4 text-xs text-slate-500">还没有工作流运行记录。</p>
            ) : (
              <ul className="divide-y divide-white/5">
                {runs.map((run) => (
                  <li key={run.id} className="flex items-center justify-between gap-3 py-2">
                    <div className="min-w-0">
                      <p className="truncate text-xs text-slate-200">{run.dag?.name || "未命名工作流"}</p>
                      <p className="mt-0.5 text-[10px] text-slate-500">
                        {run.created_at?.replace("T", " ").slice(0, 16)}
                        {run.pending_node ? ` · 等待 ${run.pending_node}` : ""}
                      </p>
                    </div>
                    <StatePill state={run.status} />
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card title="待审批">
            <p className="mt-1 text-3xl font-semibold text-amber-300">{pendingApprovals ?? "-"}</p>
            <p className="mt-1 text-[10px] text-slate-500">高风险工具调用与挂起的工作流运行</p>
            <Link
              to="/approvals"
              className="mt-3 inline-block text-[11px] text-accent hover:underline"
            >
              前往审批中心 →
            </Link>
          </Card>
        </div>
      )}
    </div>
  );
}
