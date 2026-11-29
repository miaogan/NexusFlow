import { useCallback, useEffect, useMemo, useState } from "react";
import { hasPermission, listFeedback } from "../api/client";
import type { FeedbackEntry } from "../types";
import { Button, Card, EmptyState, PageHeader, Spinner, Tag } from "../components/ui";

const PAGE_SIZE = 20;

type RatingFilter = "all" | "negative" | "positive" | "corrected";

const FILTERS: { key: RatingFilter; label: string; rating?: number; corrected?: boolean }[] = [
  { key: "all", label: "全部" },
  { key: "negative", label: "负反馈", rating: -1 },
  { key: "positive", label: "正反馈", rating: 1 },
  { key: "corrected", label: "仅看纠错", corrected: true },
];

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function ratingClass(rating: number): string {
  if (rating < 0) return "bg-rose-500/10 text-rose-300";
  if (rating > 0) return "bg-emerald-500/10 text-emerald-300";
  return "bg-slate-500/10 text-slate-400";
}

function ratingLabel(rating: number): string {
  if (rating < 0) return "负反馈";
  if (rating > 0) return "正反馈";
  return String(rating);
}

function formatTime(value?: string): string {
  if (!value) return "-";
  return new Date(value).toLocaleString();
}

export default function Feedback() {
  const canRead = hasPermission("user:read");
  const [entries, setEntries] = useState<FeedbackEntry[]>([]);
  const [filter, setFilter] = useState<RatingFilter>("negative");
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  const active = FILTERS.find((item) => item.key === filter);
  const rating = active?.rating;
  const corrected = active?.corrected;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await listFeedback({
        rating,
        corrected,
        limit: PAGE_SIZE,
        offset: page * PAGE_SIZE,
      });
      setEntries(res.feedback);
    } catch (e) {
      setError(errMsg(e));
      setEntries([]);
    } finally {
      setLoading(false);
    }
  }, [rating, corrected, page]);

  useEffect(() => {
    if (!canRead) return;
    setEntries([]);
    setExpanded(null);
    void load();
  }, [canRead, load]);

  const correctedCount = useMemo(
    () => entries.filter((entry) => entry.corrected_answer).length,
    [entries],
  );

  if (!canRead) {
    return (
      <div>
        <PageHeader title="反馈审阅" description="用户评分、隐式信号与人工纠错" />
        <Card>
          <EmptyState title="无权访问" hint="当前账号缺少 user:read 权限。" />
        </Card>
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        title="反馈审阅"
        description="汇总问答评分与人工纠错；纠错会作为相似问题的参考在检索前注入"
        actions={
          <Button variant="ghost" onClick={() => load()} disabled={loading}>
            刷新
          </Button>
        }
      />

      {error && <div className="panel mb-4 p-3 text-xs text-rose-300">{error}</div>}

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="flex gap-1">
          {FILTERS.map((item) => (
            <button
              key={item.key}
              type="button"
              onClick={() => {
                setFilter(item.key);
                setPage(0);
              }}
              className={`rounded-lg px-3 py-1.5 text-xs transition ${
                filter === item.key
                  ? "bg-accent/10 text-accent"
                  : "text-slate-400 hover:bg-white/5 hover:text-slate-200"
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
        {loading && <Spinner className="h-3 w-3" />}
        <span className="ml-auto text-[10px] text-slate-500">
          本页 {entries.length} 条 · 含纠错 {correctedCount} 条
        </span>
      </div>

      <Card title="反馈记录">
        {loading && entries.length === 0 ? (
          <p className="py-8 text-center text-xs text-slate-500">加载中…</p>
        ) : entries.length === 0 ? (
          <EmptyState
            title="暂无反馈"
            hint="在智能问答或检索测试中提交评分后，记录会出现在这里。"
          />
        ) : (
          <ul className="space-y-2">
            {entries.map((entry) => (
              <li key={entry.id} className="rounded-lg border border-white/5 bg-white/[0.02] p-3">
                <div className="flex flex-wrap items-center gap-2 text-[10px]">
                  <span className={`rounded px-1.5 py-0.5 ${ratingClass(entry.rating)}`}>
                    {ratingLabel(entry.rating)} · {entry.rating}
                  </span>
                  <span className="text-slate-300">{entry.name}</span>
                  {entry.meta?.intent && <Tag>intent {entry.meta.intent}</Tag>}
                  {entry.corrected_answer && (
                    <span className="rounded bg-sky-500/10 px-1.5 py-0.5 text-sky-300">含纠错</span>
                  )}
                  {entry.cited_chunk_ids && entry.cited_chunk_ids.length > 0 && (
                    <Tag>引用 {entry.cited_chunk_ids.length} 段</Tag>
                  )}
                  <span className="ml-auto text-slate-600">{formatTime(entry.created_at)}</span>
                </div>

                {entry.query && (
                  <div className="mt-2">
                    <p className="text-[10px] uppercase tracking-wider text-slate-500">问题</p>
                    <p className="mt-0.5 break-words text-xs text-slate-200">{entry.query}</p>
                  </div>
                )}

                {entry.answer && (
                  <div className="mt-1.5">
                    <p className="text-[10px] uppercase tracking-wider text-slate-500">回答</p>
                    <p
                      className={`mt-0.5 whitespace-pre-wrap break-words text-[11px] leading-relaxed text-slate-400 ${
                        expanded === entry.id ? "" : "line-clamp-3"
                      }`}
                    >
                      {entry.answer}
                    </p>
                  </div>
                )}

                {entry.corrected_answer && (
                  <div className="mt-2 rounded-lg border border-sky-500/20 bg-sky-500/5 p-2">
                    <p className="text-[10px] uppercase tracking-wider text-sky-300/80">人工纠错</p>
                    <p className="mt-0.5 whitespace-pre-wrap break-words text-[11px] leading-relaxed text-sky-100">
                      {entry.corrected_answer}
                    </p>
                  </div>
                )}

                {entry.comment && (
                  <p className="mt-2 break-words text-[11px] text-amber-200">备注：{entry.comment}</p>
                )}

                <div className="mt-2 flex flex-wrap items-center gap-3 text-[10px] text-slate-500">
                  <span>user {entry.user_id || "-"}</span>
                  {entry.trace_id && <span className="font-mono">trace {entry.trace_id.slice(0, 16)}</span>}
                  {entry.message_id && (
                    <span className="font-mono">msg {entry.message_id.slice(0, 16)}</span>
                  )}
                  {(entry.answer || entry.meta) && (
                    <button
                      type="button"
                      onClick={() => setExpanded(expanded === entry.id ? null : entry.id)}
                      className="text-slate-400 hover:text-slate-200"
                    >
                      {expanded === entry.id ? "收起" : "展开全文"}
                    </button>
                  )}
                </div>

                {expanded === entry.id && entry.meta && Object.keys(entry.meta).length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1">
                    {Object.entries(entry.meta).map(([key, value]) => (
                      <span key={key} className="rounded bg-white/5 px-1.5 py-0.5 text-[9px] text-slate-400">
                        {key}: {value}
                      </span>
                    ))}
                  </div>
                )}

                {expanded === entry.id && entry.cited_chunk_ids && entry.cited_chunk_ids.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1">
                    {entry.cited_chunk_ids.map((id) => (
                      <span
                        key={id}
                        className="rounded bg-white/5 px-1.5 py-0.5 font-mono text-[9px] text-slate-400"
                      >
                        {id}
                      </span>
                    ))}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <div className="mt-3 flex items-center justify-between text-[10px] text-slate-500">
        <span>第 {page + 1} 页</span>
        <div className="flex gap-2">
          <Button
            variant="ghost"
            className="px-2 py-1 text-[10px]"
            disabled={page === 0 || loading}
            onClick={() => setPage((current) => Math.max(0, current - 1))}
          >
            上一页
          </Button>
          <Button
            variant="ghost"
            className="px-2 py-1 text-[10px]"
            disabled={entries.length < PAGE_SIZE || loading}
            onClick={() => setPage((current) => current + 1)}
          >
            下一页
          </Button>
        </div>
      </div>
    </div>
  );
}
