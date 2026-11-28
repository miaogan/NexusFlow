import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useOutletContext } from "react-router-dom";
import {
  createConnector,
  deleteConnector,
  hasPermission,
  listConnectors,
  syncConnector,
} from "../api/client";
import type { LayoutContext } from "../components/Layout";
import type { Connector, ConnectorConfig, ConnectorSyncResult, ConnectorType } from "../types";
import { Button, Card, EmptyState, PageHeader, Spinner, Tag } from "../components/ui";

const inputClass =
  "w-full rounded-lg border border-white/10 bg-ink-950 px-3 py-2 text-xs text-slate-200 outline-none focus:border-accent/40";

const TYPE_LABELS: Record<ConnectorType, string> = {
  web_crawler: "站点抓取",
  s3_bucket: "S3 / MinIO",
  db_query: "数据库查询",
};

const TYPE_HINTS: Record<ConnectorType, string> = {
  web_crawler: "从种子页面出发抓取同站链接，按页生成文档。",
  s3_bucket: "枚举对象存储中的文件，按对象生成文档。",
  db_query: "执行只读 SELECT，每行序列化为一个 Markdown 文档。",
};

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function statusClass(status: string): string {
  switch (status) {
    case "SYNCING":
      return "bg-sky-500/10 text-sky-300";
    case "ERROR":
      return "bg-rose-500/10 text-rose-300";
    case "DISABLED":
      return "bg-slate-500/10 text-slate-400";
    default:
      return "bg-emerald-500/10 text-emerald-300";
  }
}

function formatTime(value?: string): string {
  if (!value) return "-";
  return value.replace("T", " ").slice(0, 19);
}

/** Flatten a masked config into display rows, hiding empty values. */
function configRows(config: ConnectorConfig): [string, string][] {
  const rows: [string, string][] = [];
  for (const [key, value] of Object.entries(config)) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      rows.push([key, value.join(", ")]);
    } else if (typeof value === "boolean") {
      rows.push([key, value ? "是" : "否"]);
    } else {
      rows.push([key, String(value)]);
    }
  }
  return rows;
}

function splitLines(value: string): string[] {
  return value
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function toInt(value: string): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

interface FormState {
  name: string;
  type: ConnectorType;
  schedule: string;
  // web_crawler
  urls: string;
  maxDepth: string;
  maxPages: string;
  allowPrivate: boolean;
  // s3_bucket
  endpoint: string;
  bucket: string;
  prefix: string;
  region: string;
  accessKey: string;
  secretKey: string;
  useSSL: boolean;
  maxObjects: string;
  // db_query
  dsn: string;
  sql: string;
  idColumn: string;
  batchSize: string;
  maxRows: string;
}

const EMPTY_FORM: FormState = {
  name: "",
  type: "web_crawler",
  schedule: "",
  urls: "",
  maxDepth: "1",
  maxPages: "10",
  allowPrivate: false,
  endpoint: "",
  bucket: "",
  prefix: "",
  region: "",
  accessKey: "",
  secretKey: "",
  useSSL: true,
  maxObjects: "100",
  dsn: "",
  sql: "",
  idColumn: "",
  batchSize: "200",
  maxRows: "5000",
};

function buildConfig(form: FormState): ConnectorConfig {
  if (form.type === "web_crawler") {
    return {
      urls: splitLines(form.urls),
      max_depth: toInt(form.maxDepth),
      max_pages: toInt(form.maxPages),
      allow_private: form.allowPrivate,
    };
  }
  if (form.type === "s3_bucket") {
    return {
      endpoint: form.endpoint.trim(),
      bucket: form.bucket.trim(),
      prefix: form.prefix.trim() || undefined,
      region: form.region.trim() || undefined,
      access_key: form.accessKey.trim() || undefined,
      secret_key: form.secretKey.trim() || undefined,
      use_ssl: form.useSSL,
      max_objects: toInt(form.maxObjects),
    };
  }
  return {
    dsn: form.dsn.trim(),
    sql: form.sql.trim(),
    id_column: form.idColumn.trim() || undefined,
    batch_size: toInt(form.batchSize),
    max_rows: toInt(form.maxRows),
  };
}

function validate(form: FormState): string | null {
  if (!form.name.trim()) return "请填写连接器名称";
  if (form.type === "web_crawler" && splitLines(form.urls).length === 0) {
    return "站点抓取至少需要一个种子 URL";
  }
  if (form.type === "s3_bucket" && (!form.endpoint.trim() || !form.bucket.trim())) {
    return "S3 连接器需要 endpoint 与 bucket";
  }
  if (form.type === "db_query") {
    if (!form.dsn.trim() || !form.sql.trim()) return "数据库连接器需要 DSN 与 SQL";
    if (!/^\s*select\b/i.test(form.sql)) return "SQL 仅允许 SELECT 只读查询";
  }
  return null;
}

export default function Connectors() {
  const { kbID, kbReadOnly } = useOutletContext<LayoutContext>();
  const canWrite = hasPermission("kb:write") && !kbReadOnly;

  const [connectors, setConnectors] = useState<Connector[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [busy, setBusy] = useState(false);
  const [syncBusy, setSyncBusy] = useState<string | null>(null);
  const [syncResult, setSyncResult] = useState<{ id: string; result: ConnectorSyncResult } | null>(null);

  const flash = (message: string) => {
    setNotice(message);
    window.setTimeout(() => setNotice(null), 2600);
  };

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await listConnectors(kbID);
      setConnectors(res.connectors);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setLoading(false);
    }
  }, [kbID]);

  useEffect(() => {
    setConnectors([]);
    setSyncResult(null);
    setForm(EMPTY_FORM);
    void reload();
  }, [reload]);

  const submit = async () => {
    if (!canWrite || busy) return;
    const invalid = validate(form);
    if (invalid) {
      setError(invalid);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await createConnector({
        name: form.name.trim(),
        kb_id: kbID,
        type: form.type,
        config: buildConfig(form),
        schedule_cron: form.schedule.trim() || undefined,
      });
      setForm(EMPTY_FORM);
      flash("连接器已创建");
      await reload();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const handleSync = async (connector: Connector) => {
    setSyncBusy(connector.id);
    setError(null);
    setSyncResult(null);
    try {
      const result = await syncConnector(connector.id);
      setSyncResult({ id: connector.id, result });
      flash(`同步完成：新增 ${result.created}，跳过 ${result.skipped}，失败 ${result.failed}`);
      await reload();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setSyncBusy(null);
    }
  };

  const remove = async (connector: Connector) => {
    if (!window.confirm(`确定删除连接器「${connector.name}」？已同步的文件与任务会保留。`)) return;
    setBusy(true);
    setError(null);
    try {
      await deleteConnector(connector.id);
      flash("连接器已删除");
      await reload();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((current) => ({ ...current, [key]: value }));

  const rowsById = useMemo(() => {
    const map = new Map<string, [string, string][]>();
    for (const connector of connectors) map.set(connector.id, configRows(connector.config));
    return map;
  }, [connectors]);

  if (!hasPermission("kb:read")) {
    return (
      <div>
        <PageHeader title="数据连接器" description="从站点、对象存储或数据库增量同步文档" />
        <Card>
          <EmptyState title="无权访问" hint="当前账号缺少 kb:read 权限。" />
        </Card>
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        title="数据连接器"
        description="从站点、对象存储或数据库增量拉取文档，同步后与上传文件一样进入解析与索引"
        actions={
          <Button variant="ghost" onClick={() => reload()} disabled={loading}>
            刷新
          </Button>
        }
      />

      {!canWrite && (
        <div className="panel mb-4 p-3 text-xs text-amber-300">
          {kbReadOnly
            ? "当前为引用型知识库，无法创建连接器；请切换到源知识库。"
            : "当前账号缺少 kb:write 权限，只能查看连接器。"}
        </div>
      )}
      {error && <div className="panel mb-4 p-3 text-xs text-rose-300">{error}</div>}
      {notice && <div className="panel mb-4 p-3 text-xs text-emerald-300">{notice}</div>}

      <div className="grid gap-4 xl:grid-cols-[1fr,420px]">
        <Card title={`连接器 · ${connectors.length}`}>
          {loading && connectors.length === 0 ? (
            <div className="flex items-center gap-2 py-6 text-xs text-slate-500">
              <Spinner /> 加载中…
            </div>
          ) : connectors.length === 0 ? (
            <EmptyState
              title="暂无连接器"
              hint="在右侧创建连接器，手动同步后每个文档会生成一条解析任务。"
            />
          ) : (
            <ul className="space-y-2">
              {connectors.map((connector) => (
                <li key={connector.id} className="rounded-lg border border-white/5 bg-white/[0.02] p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-medium text-slate-200">{connector.name}</span>
                    <Tag>{TYPE_LABELS[connector.type] ?? connector.type}</Tag>
                    <span className={`rounded px-1.5 py-0.5 text-[9px] ${statusClass(connector.status)}`}>
                      {connector.status}
                    </span>
                    {connector.schedule_cron && <Tag>cron {connector.schedule_cron}</Tag>}
                    <div className="ml-auto flex gap-1.5">
                      {canWrite && (
                        <>
                          <Button
                            variant="subtle"
                            className="px-2 py-1 text-[10px]"
                            disabled={busy || syncBusy === connector.id}
                            onClick={() => void handleSync(connector)}
                          >
                            {syncBusy === connector.id ? "同步中…" : "立即同步"}
                          </Button>
                          <Button
                            variant="danger"
                            className="px-2 py-1 text-[10px]"
                            disabled={busy}
                            onClick={() => void remove(connector)}
                          >
                            删除
                          </Button>
                        </>
                      )}
                    </div>
                  </div>

                  <p className="mt-1 text-[10px] text-slate-500">
                    KB {connector.kb_id} · 最近同步 {formatTime(connector.last_sync_at)}
                  </p>

                  {(rowsById.get(connector.id) ?? []).length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1">
                      {(rowsById.get(connector.id) ?? []).map(([key, value]) => (
                        <span
                          key={key}
                          title={`${key}: ${value}`}
                          className="max-w-full truncate rounded bg-white/5 px-1.5 py-0.5 text-[9px] text-slate-400"
                        >
                          {key}: <span className="text-slate-300">{value}</span>
                        </span>
                      ))}
                    </div>
                  )}

                  {connector.last_error && (
                    <p className="mt-1.5 break-words text-[10px] text-rose-300">错误：{connector.last_error}</p>
                  )}

                  {syncResult?.id === connector.id && (
                    <div className="mt-2 rounded-lg border border-emerald-500/20 bg-emerald-500/5 p-2 text-[10px] text-emerald-200">
                      本次同步：新增 {syncResult.result.created} · 跳过 {syncResult.result.skipped} · 失败{" "}
                      {syncResult.result.failed}
                      {syncResult.result.errors && syncResult.result.errors.length > 0 && (
                        <p className="mt-1 break-words text-amber-200">
                          {syncResult.result.errors.slice(0, 3).join("；")}
                        </p>
                      )}
                      {(syncResult.result.task_ids?.length ?? 0) > 0 && (
                        <Link to="/tasks" className="ml-2 text-accent hover:underline">
                          查看任务 →
                        </Link>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card title="新建连接器">
          {!canWrite ? (
            <p className="text-xs text-slate-500">当前账号没有创建连接器的权限。</p>
          ) : (
            <div className="space-y-3">
              <label className="block">
                <span className="mb-1 block text-[10px] text-slate-500">名称</span>
                <input
                  value={form.name}
                  onChange={(e) => set("name", e.target.value)}
                  placeholder="如：官网文档"
                  className={inputClass}
                />
              </label>

              <div>
                <p className="mb-1.5 text-[10px] uppercase tracking-wider text-slate-500">类型</p>
                <div className="grid grid-cols-3 gap-1.5">
                  {(Object.keys(TYPE_LABELS) as ConnectorType[]).map((type) => (
                    <button
                      key={type}
                      type="button"
                      onClick={() => set("type", type)}
                      className={`rounded-md border px-2 py-1.5 text-[10px] transition ${
                        form.type === type
                          ? "border-accent/40 bg-accent/10 text-accent"
                          : "border-white/10 text-slate-400 hover:text-slate-200"
                      }`}
                    >
                      {TYPE_LABELS[type]}
                    </button>
                  ))}
                </div>
                <p className="mt-1 text-[10px] text-slate-600">{TYPE_HINTS[form.type]}</p>
              </div>

              {form.type === "web_crawler" && (
                <>
                  <label className="block">
                    <span className="mb-1 block text-[10px] text-slate-500">种子 URL（每行一个）</span>
                    <textarea
                      value={form.urls}
                      onChange={(e) => set("urls", e.target.value)}
                      rows={3}
                      placeholder="https://example.com/docs"
                      className={`${inputClass} font-mono`}
                    />
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <label className="block">
                      <span className="mb-1 block text-[10px] text-slate-500">max_depth</span>
                      <input
                        type="number"
                        min={0}
                        value={form.maxDepth}
                        onChange={(e) => set("maxDepth", e.target.value)}
                        className={inputClass}
                      />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-[10px] text-slate-500">max_pages</span>
                      <input
                        type="number"
                        min={1}
                        value={form.maxPages}
                        onChange={(e) => set("maxPages", e.target.value)}
                        className={inputClass}
                      />
                    </label>
                  </div>
                  <label className="flex cursor-pointer items-center gap-2 text-[11px] text-slate-300">
                    <input
                      type="checkbox"
                      checked={form.allowPrivate}
                      onChange={(e) => set("allowPrivate", e.target.checked)}
                      className="accent-[color:var(--accent)]"
                    />
                    允许抓取内网 / 回环地址
                  </label>
                </>
              )}

              {form.type === "s3_bucket" && (
                <>
                  <div className="grid grid-cols-2 gap-2">
                    <label className="block">
                      <span className="mb-1 block text-[10px] text-slate-500">endpoint</span>
                      <input
                        value={form.endpoint}
                        onChange={(e) => set("endpoint", e.target.value)}
                        placeholder="https://s3.example.com"
                        className={inputClass}
                      />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-[10px] text-slate-500">bucket</span>
                      <input
                        value={form.bucket}
                        onChange={(e) => set("bucket", e.target.value)}
                        placeholder="docs-bucket"
                        className={inputClass}
                      />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-[10px] text-slate-500">prefix</span>
                      <input
                        value={form.prefix}
                        onChange={(e) => set("prefix", e.target.value)}
                        placeholder="docs/"
                        className={inputClass}
                      />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-[10px] text-slate-500">region</span>
                      <input
                        value={form.region}
                        onChange={(e) => set("region", e.target.value)}
                        placeholder="us-east-1"
                        className={inputClass}
                      />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-[10px] text-slate-500">access_key</span>
                      <input
                        value={form.accessKey}
                        onChange={(e) => set("accessKey", e.target.value)}
                        className={inputClass}
                      />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-[10px] text-slate-500">secret_key</span>
                      <input
                        type="password"
                        value={form.secretKey}
                        onChange={(e) => set("secretKey", e.target.value)}
                        className={inputClass}
                      />
                    </label>
                  </div>
                  <div className="flex items-center gap-4">
                    <label className="flex cursor-pointer items-center gap-2 text-[11px] text-slate-300">
                      <input
                        type="checkbox"
                        checked={form.useSSL}
                        onChange={(e) => set("useSSL", e.target.checked)}
                        className="accent-[color:var(--accent)]"
                      />
                      使用 TLS
                    </label>
                    <label className="flex items-center gap-2 text-[11px] text-slate-400">
                      max_objects
                      <input
                        type="number"
                        min={1}
                        value={form.maxObjects}
                        onChange={(e) => set("maxObjects", e.target.value)}
                        className="w-20 rounded border border-white/10 bg-ink-950 px-2 py-1 text-[11px] text-slate-200 outline-none focus:border-accent/40"
                      />
                    </label>
                  </div>
                  <p className="text-[10px] text-slate-600">密钥在服务端加密存储，列表接口仅返回掩码。</p>
                </>
              )}

              {form.type === "db_query" && (
                <>
                  <label className="block">
                    <span className="mb-1 block text-[10px] text-slate-500">DSN</span>
                    <input
                      type="password"
                      value={form.dsn}
                      onChange={(e) => set("dsn", e.target.value)}
                      placeholder="postgres://user:pass@host:5432/db"
                      className={inputClass}
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[10px] text-slate-500">只读 SQL（仅 SELECT）</span>
                    <textarea
                      value={form.sql}
                      onChange={(e) => set("sql", e.target.value)}
                      rows={4}
                      placeholder="SELECT id, title, body FROM articles"
                      className={`${inputClass} font-mono`}
                    />
                  </label>
                  <div className="grid grid-cols-3 gap-2">
                    <label className="block">
                      <span className="mb-1 block text-[10px] text-slate-500">id_column</span>
                      <input
                        value={form.idColumn}
                        onChange={(e) => set("idColumn", e.target.value)}
                        placeholder="id"
                        className={inputClass}
                      />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-[10px] text-slate-500">batch_size</span>
                      <input
                        type="number"
                        min={1}
                        value={form.batchSize}
                        onChange={(e) => set("batchSize", e.target.value)}
                        className={inputClass}
                      />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-[10px] text-slate-500">max_rows</span>
                      <input
                        type="number"
                        min={1}
                        value={form.maxRows}
                        onChange={(e) => set("maxRows", e.target.value)}
                        className={inputClass}
                      />
                    </label>
                  </div>
                </>
              )}

              <label className="block">
                <span className="mb-1 block text-[10px] text-slate-500">定时同步（可选 cron）</span>
                <input
                  value={form.schedule}
                  onChange={(e) => set("schedule", e.target.value)}
                  placeholder="0 */6 * * *（留空仅手动同步）"
                  className={inputClass}
                />
              </label>

              <Button onClick={() => void submit()} disabled={busy || !form.name.trim()} className="w-full">
                {busy ? "创建中…" : "创建连接器"}
              </Button>
              <p className="text-[10px] leading-relaxed text-slate-600">
                同步会为每个文档创建一条上传任务，随后走与手动上传相同的解析、切块与索引流程。
              </p>
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
