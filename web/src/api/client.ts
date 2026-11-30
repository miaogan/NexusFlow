import type {
  APIKey,
  APIKeyListResponse,
  AuditEvent,
  AuthUser,
  ChatResponse,
  Citation,
  Connector,
  ConnectorConfig,
  ConnectorSyncResult,
  ConnectorType,
  ConversationDetail,
  ConversationListResponse,
  CreateAPIKeyInput,
  CreateAPIKeyResponse,
  CreateWebhookInput,
  CreateWebhookResponse,
  Dag,
  FeedbackEntry,
  GuardrailEvent,
  GuardrailPolicyResponse,
  GuardrailScanResult,
  GuardrailStats,
  IntentInfo,
  JwtClaims,
  KnowledgeBase,
  KnowledgeBasePermission,
  LoginResponse,
  MeInfo,
  PermissionInfo,
  RoleInfo,
  SandboxExecuteRequest,
  SandboxResult,
  SearchResponse,
  SkillInfo,
  SubAgentCallResult,
  SubAgentInput,
  SubAgentRecord,
  SubAgentRun,
  SystemCapabilities,
  TaskDetail,
  TaskListResponse,
  ToolApproval,
  Trace,
  TraceListResponse,
  UploadResult,
  UsageResponse,
  UserListResponse,
  ValidationResult,
  WebhookDelivery,
  WebhookSubscription,
  WorkflowDefinition,
  WorkflowDefinitionInput,
  WorkflowDefinitionVersion,
  WorkflowRunState,
} from "../types";

const GATEWAY_BASE = import.meta.env.VITE_GATEWAY_URL ?? "/api";
const WORKFLOW_BASE = import.meta.env.VITE_WORKFLOW_URL ?? "/wf";
const TOKEN_KEY = "nexusflow_token";
const REFRESH_KEY = "nexusflow_refresh_token";
const USER_KEY = "nexusflow_user";
const ANON_KEY = "nexusflow_anon";
const KB_KEY = "nexusflow_kb";

/** The knowledge base currently selected in the console (defaults to "default"). */
export function getActiveKB(): string {
  return localStorage.getItem(KB_KEY) || "default";
}

export function setActiveKB(id: string) {
  if (id) localStorage.setItem(KB_KEY, id);
  else localStorage.removeItem(KB_KEY);
}

/** Query-string suffix scoping a request to a knowledge base. */
function kbQuery(kbID: string): string {
  return `?kb_id=${encodeURIComponent(kbID)}`;
}

/**
 * Fetch a parsed image with the bearer token (an <img> tag cannot send it)
 * and return a blob URL. Callers must revoke the URL when unmounting.
 */
export async function fetchMediaObjectURL(path: string): Promise<string> {
  const url = path.startsWith("http") ? path : `${GATEWAY_BASE}${path}`;
  const token = getToken();
  const res = await fetch(url, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  });
  if (!res.ok) throw new Error(`media request failed: ${res.status}`);
  return URL.createObjectURL(await res.blob());
}

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string | null) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

export function getRefreshToken(): string | null {
  return localStorage.getItem(REFRESH_KEY);
}

export function getCurrentUser(): AuthUser | null {
  const raw = localStorage.getItem(USER_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as AuthUser;
  } catch {
    return null;
  }
}

/** Persist a login/refresh result: access token, refresh token and profile. */
export function setAuth(res: LoginResponse) {
  setToken(res.access_token);
  localStorage.setItem(REFRESH_KEY, res.refresh_token);
  localStorage.setItem(USER_KEY, JSON.stringify(res.user));
  localStorage.removeItem(ANON_KEY);
}

export function clearAuth() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(REFRESH_KEY);
  localStorage.removeItem(USER_KEY);
  localStorage.removeItem(ANON_KEY);
}

export function setAnonymous(on: boolean) {
  if (on) localStorage.setItem(ANON_KEY, "1");
  else localStorage.removeItem(ANON_KEY);
}

export function isAnonymous(): boolean {
  return localStorage.getItem(ANON_KEY) === "1";
}

/** Decode the current access token's payload (no signature check; display only). */
export function getClaims(): JwtClaims | null {
  const token = getToken();
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)) as JwtClaims;
  } catch {
    return null;
  }
}

export function hasPermission(perm: string): boolean {
  const perms = getClaims()?.permissions ?? [];
  return perms.includes("*") || perms.includes(perm);
}

function authHeaders(): HeadersInit {
  const token = getToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function parse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const detail = await response.text();
    let message = detail || `HTTP ${response.status}`;
    try {
      const parsed = JSON.parse(detail);
      if (parsed?.error) message = parsed.error;
    } catch {
      /* keep raw text */
    }
    throw new Error(message);
  }
  return (await response.json()) as T;
}

// Endpoints that must not trigger a refresh/retry loop.
const NO_REFRESH = ["/v1/auth/login", "/v1/auth/register", "/v1/auth/refresh"];

let refreshing: Promise<boolean> | null = null;

// tryRefresh exchanges the stored refresh token for a new pair. Concurrent
// callers share one in-flight refresh. On failure it clears auth and redirects.
async function tryRefresh(): Promise<boolean> {
  const rt = getRefreshToken();
  if (!rt) return false;
  if (refreshing) return refreshing;

  const p = (async () => {
    try {
      const res = await fetch(`${GATEWAY_BASE}/v1/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: rt }),
      });
      if (!res.ok) {
        clearAuth();
        if (!window.location.pathname.startsWith("/login")) window.location.assign("/login");
        return false;
      }
      setAuth((await res.json()) as LoginResponse);
      return true;
    } catch {
      return false;
    }
  })();

  refreshing = p;
  try {
    return await p;
  } finally {
    if (refreshing === p) refreshing = null;
  }
}

async function request<T>(url: string, init: RequestInit = {}): Promise<T> {
  const send = () =>
    fetch(url, {
      ...init,
      headers: new Headers({ ...authHeaders(), ...(init.headers as Record<string, string>) }),
    });

  let response = await send();
  if (response.status === 401 && !NO_REFRESH.some((p) => url.includes(p))) {
    if (await tryRefresh()) {
      response = await send();
    }
  }
  return parse<T>(response);
}

// ---------- Gateway APIs ----------

export async function uploadFile(
  file: File,
  metadata?: Record<string, string>,
  kbID = getActiveKB(),
): Promise<UploadResult> {
  const form = new FormData();
  form.append("file", file);
  form.append("kb_id", kbID);
  for (const [key, value] of Object.entries(metadata ?? {})) {
    form.append(key, value);
  }
  // Do not set Content-Type manually; the browser sets the multipart boundary.
  const headers = new Headers(authHeaders());
  const response = await fetch(`${GATEWAY_BASE}/v1/files`, {
    method: "POST",
    headers,
    body: form,
  });
  return parse<UploadResult>(response);
}

export async function listTasks(
  status?: string,
  limit = 50,
  offset = 0,
  kbID = getActiveKB(),
): Promise<TaskListResponse> {
  const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  if (status) params.set("status", status);
  params.set("kb_id", kbID);
  const res = await request<TaskListResponse>(
    `${GATEWAY_BASE}/v1/tasks?${params.toString()}`,
  );
  return { tasks: res.tasks ?? [], total: res.total ?? 0 };
}

export async function getTask(id: string, kbID = getActiveKB()): Promise<TaskDetail> {
  return request<TaskDetail>(
    `${GATEWAY_BASE}/v1/tasks/${encodeURIComponent(id)}${kbQuery(kbID)}`,
  );
}

export async function deleteTask(
  id: string,
  kbID = getActiveKB(),
): Promise<{ success: boolean }> {
  return request<{ success: boolean }>(
    `${GATEWAY_BASE}/v1/tasks/${encodeURIComponent(id)}${kbQuery(kbID)}`,
    { method: "DELETE" },
  );
}

/** Cascade file delete: object storage, vectors/graph nodes and task record. */
export async function deleteFile(
  id: string,
  kbID = getActiveKB(),
): Promise<{ success: boolean; object_deleted?: boolean; index_deleted?: number }> {
  return request(`${GATEWAY_BASE}/v1/files/${encodeURIComponent(id)}${kbQuery(kbID)}`, {
    method: "DELETE",
  });
}

/** Rebuild the retrieval index in place from the persisted parsed markdown. */
export async function reindexFile(
  id: string,
  kbID = getActiveKB(),
): Promise<{ task_id: string; status: string; message: string }> {
  return request(`${GATEWAY_BASE}/v1/files/${encodeURIComponent(id)}/reindex${kbQuery(kbID)}`, {
    method: "POST",
  });
}

export async function retryTask(
  id: string,
  kbID = getActiveKB(),
): Promise<{ task_id: string; status: string; message: string }> {
  return request(
    `${GATEWAY_BASE}/v1/tasks/${encodeURIComponent(id)}/retry${kbQuery(kbID)}`,
    { method: "POST" },
  );
}

export interface SearchOptions {
  /** Recall routes to enable; vector and bm25 default to true, graph to false. */
  vector?: boolean;
  bm25?: boolean;
  graph?: boolean;
  topK?: number;
  finalTopN?: number;
  rerankModel?: string;
}

export async function runSearch(
  query: string,
  kbID = getActiveKB(),
  options: SearchOptions = {},
): Promise<SearchResponse> {
  const topK = options.topK ?? 20;
  const routes: { type: string; top_k: number }[] = [];
  if (options.vector !== false) routes.push({ type: "vector", top_k: topK });
  if (options.bm25 !== false) routes.push({ type: "bm25", top_k: topK });
  if (options.graph === true) routes.push({ type: "graph", top_k: topK });
  return request<SearchResponse>(`${GATEWAY_BASE}/v1/search`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      query,
      kb_id: kbID,
      routes,
      final_top_n: options.finalTopN ?? 5,
      rerank_model: options.rerankModel?.trim() || undefined,
    }),
  });
}

// ---------- RAG chat APIs ----------

export async function chat(
  message: string,
  conversationId?: string,
  topK?: number,
  kbID = getActiveKB(),
): Promise<ChatResponse> {
  return request<ChatResponse>(`${GATEWAY_BASE}/v1/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message,
      conversation_id: conversationId || undefined,
      top_k: topK,
      kb_id: kbID,
    }),
  });
}

export interface ChatToolEvent {
  tool: string;
  args?: Record<string, unknown>;
  ok?: boolean;
  result?: unknown;
}

export interface ChatStreamHandlers {
  onStage?: (stage: string, status: string, count?: number, detail?: string) => void;
  onIntent?: (intent: IntentInfo) => void;
  onSources?: (citations: Citation[]) => void;
  onToken?: (text: string) => void;
  onToolCall?: (event: ChatToolEvent) => void;
  onToolResult?: (event: ChatToolEvent) => void;
  /** One SubAgent (skill) run finished; persisted for the trajectory catalog. */
  onSubagent?: (run: SubAgentRun) => void;
  onApproval?: (tool: string, approvalId: string) => void;
  onDone?: (res: ChatResponse) => void;
  onError?: (message: string) => void;
}

/**
 * Streams a chat turn over SSE (POST + ReadableStream). Events:
 * stage → sources → token* → done, or error.
 */
export async function chatStream(
  message: string,
  conversationId: string | undefined,
  handlers: ChatStreamHandlers,
  kbID = getActiveKB(),
  workflowID = "",
): Promise<void> {
  const send = () =>
    fetch(`${GATEWAY_BASE}/v1/chat/stream`, {
      method: "POST",
      headers: new Headers({ ...authHeaders(), "Content-Type": "application/json" }),
      body: JSON.stringify({
        message,
        conversation_id: conversationId || undefined,
        kb_id: kbID,
        workflow_id: workflowID || undefined,
      }),
    });

  let response = await send();
  if (response.status === 401 && (await tryRefresh())) {
    response = await send();
  }
  if (!response.ok) {
    const detail = await response.text();
    let msg = detail || `HTTP ${response.status}`;
    try {
      const parsed = JSON.parse(detail);
      if (parsed?.error) msg = parsed.error;
    } catch {
      /* keep raw text */
    }
    throw new Error(msg);
  }
  if (!response.body) throw new Error("streaming unsupported by this browser");

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let idx = buffer.indexOf("\n\n");
      while (idx >= 0) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        for (const line of block.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          let event: Record<string, unknown>;
          try {
            event = JSON.parse(payload) as Record<string, unknown>;
          } catch {
            continue;
          }
          switch (event.type) {
            case "stage":
              handlers.onStage?.(
                String(event.stage ?? ""),
                String(event.status ?? ""),
                typeof event.count === "number" ? event.count : undefined,
                typeof event.skill === "string"
                  ? event.skill
                  : typeof event.turns === "number"
                    ? `回合 ${event.turns}`
                    : undefined,
              );
              break;
            case "intent":
              handlers.onIntent?.(event as unknown as IntentInfo);
              break;
            case "sources":
              handlers.onSources?.((event.citations as Citation[]) ?? []);
              break;
            case "token":
              handlers.onToken?.(String(event.content ?? ""));
              break;
            case "tool_call":
              handlers.onToolCall?.({
                tool: String(event.tool ?? ""),
                args: (event.args as Record<string, unknown>) ?? undefined,
              });
              break;
            case "tool_result":
              handlers.onToolResult?.({
                tool: String(event.tool ?? ""),
                ok: Boolean(event.ok),
                result: event.result,
              });
              break;
            case "subagent":
              if (event.subagent) {
                handlers.onSubagent?.(event.subagent as unknown as SubAgentRun);
              }
              break;
            case "approval_required":
              handlers.onApproval?.(
                String(event.tool ?? ""),
                String(event.approval_id ?? ""),
              );
              break;
            case "done":
              handlers.onDone?.(event as unknown as ChatResponse);
              break;
            case "error": {
              const msg = String(event.error ?? "stream error");
              handlers.onError?.(msg);
              throw new Error(msg);
            }
          }
        }
        idx = buffer.indexOf("\n\n");
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export async function listConversations(
  limit = 20,
  offset = 0,
  kbID?: string,
): Promise<ConversationListResponse> {
  const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  if (kbID) params.set("kb_id", kbID);
  return request<ConversationListResponse>(
    `${GATEWAY_BASE}/v1/conversations?${params.toString()}`,
  );
}

export async function getConversation(id: string): Promise<ConversationDetail> {
  return request<ConversationDetail>(
    `${GATEWAY_BASE}/v1/conversations/${encodeURIComponent(id)}`,
  );
}

/** 回退到某条消息之前：删除该消息及其后的对话与子 Agent 产物。 */
export async function truncateConversation(
  id: string,
  messageId: string,
): Promise<ConversationDetail> {
  return request<ConversationDetail>(
    `${GATEWAY_BASE}/v1/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}`,
    { method: "DELETE" },
  );
}

/** 新建对话重问：把该消息之前的对话复制到新会话，原会话保持不变。 */
export async function forkConversation(
  id: string,
  messageId: string,
): Promise<ConversationDetail> {
  return request<ConversationDetail>(
    `${GATEWAY_BASE}/v1/conversations/${encodeURIComponent(id)}/fork`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message_id: messageId }),
    },
  );
}

// ---------- Observability APIs ----------

export interface FeedbackInput {
  trace_id?: string;
  message_id?: string;
  conversation_id?: string;
  value?: number;
  name?: string;
  comment?: string;
  corrected_answer?: string;
  query?: string;
  answer?: string;
  cited_chunk_ids?: string[];
  meta?: Record<string, string>;
}

export async function submitFeedback(
  input: FeedbackInput,
): Promise<{ ok: boolean; id?: string }> {
  return request<{ ok: boolean; id?: string }>(`${GATEWAY_BASE}/v1/feedback`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export async function listTraces(): Promise<TraceListResponse> {
  return request<TraceListResponse>(`${GATEWAY_BASE}/v1/traces`);
}

export async function getTrace(id: string): Promise<Trace> {
  return request<Trace>(`${GATEWAY_BASE}/v1/traces/${encodeURIComponent(id)}`);
}

export async function executeSandbox(req: SandboxExecuteRequest): Promise<SandboxResult> {
  return request<SandboxResult>(`${GATEWAY_BASE}/v1/sandbox/execute`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(req),
  });
}

export async function getMe(): Promise<MeInfo> {
  return request<MeInfo>(`${GATEWAY_BASE}/v1/me`);
}

// ---------- Identity APIs ----------

export async function login(
  tenantID: string,
  username: string,
  password: string,
): Promise<LoginResponse> {
  return request<LoginResponse>(`${GATEWAY_BASE}/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tenant_id: tenantID, username, password }),
  });
}

export async function register(
  tenantID: string,
  username: string,
  password: string,
  email?: string,
): Promise<{ user: AuthUser }> {
  return request<{ user: AuthUser }>(`${GATEWAY_BASE}/v1/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tenant_id: tenantID, username, password, email }),
  });
}

export async function refreshAuth(): Promise<LoginResponse> {
  return request<LoginResponse>(`${GATEWAY_BASE}/v1/auth/refresh`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refresh_token: getRefreshToken() }),
  });
}

export async function logout(): Promise<void> {
  await request<{ ok: boolean }>(`${GATEWAY_BASE}/v1/auth/logout`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refresh_token: getRefreshToken() }),
  }).catch(() => undefined); // stateless: always clear locally
  clearAuth();
}

export async function listUsers(query = "", limit = 50, offset = 0): Promise<UserListResponse> {
  const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  if (query) params.set("query", query);
  const res = await request<{ users: AuthUser[] | null; total?: number }>(
    `${GATEWAY_BASE}/v1/users?${params.toString()}`,
  );
  // gRPC repeated fields decode to nil, so an empty page arrives as JSON null.
  return { users: res.users ?? [], total: res.total ?? 0 };
}

export interface CreateUserInput {
  username: string;
  password: string;
  email?: string;
  roles?: string[];
  departments?: string[];
}

export async function createUser(input: CreateUserInput): Promise<{ user: AuthUser }> {
  return request<{ user: AuthUser }>(`${GATEWAY_BASE}/v1/users`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export interface UpdateUserInput {
  email?: string;
  roles?: string[];
  departments?: string[];
  status?: string;
  password?: string;
}

export async function updateUser(id: string, patch: UpdateUserInput): Promise<{ user: AuthUser }> {
  return request<{ user: AuthUser }>(`${GATEWAY_BASE}/v1/users/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
}

export async function deleteUser(id: string): Promise<{ success: boolean }> {
  return request<{ success: boolean }>(`${GATEWAY_BASE}/v1/users/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export async function listRoles(): Promise<{ roles: RoleInfo[] }> {
  const res = await request<{ roles: RoleInfo[] | null }>(`${GATEWAY_BASE}/v1/roles`);
  return { roles: res.roles ?? [] };
}

export async function upsertRole(input: {
  name: string;
  permissions: string[];
  description?: string;
}): Promise<{ role: RoleInfo }> {
  return request<{ role: RoleInfo }>(`${GATEWAY_BASE}/v1/roles`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export async function deleteRole(name: string): Promise<{ success: boolean }> {
  return request<{ success: boolean }>(`${GATEWAY_BASE}/v1/roles/${encodeURIComponent(name)}`, {
    method: "DELETE",
  });
}

export async function listPermissions(): Promise<{ permissions: PermissionInfo[] }> {
  const res = await request<{ permissions: PermissionInfo[] | null }>(
    `${GATEWAY_BASE}/v1/permissions`,
  );
  return { permissions: res.permissions ?? [] };
}

// ---------- Usage & quota ----------

export async function getUsage(): Promise<UsageResponse> {
  return request<UsageResponse>(`${GATEWAY_BASE}/v1/usage`);
}

export async function getSystemCapabilities(): Promise<SystemCapabilities> {
  return request<SystemCapabilities>(`${GATEWAY_BASE}/v1/system/capabilities`);
}

// ---------- Guardrail ----------

export async function getGuardrailPolicy(): Promise<GuardrailPolicyResponse> {
  return request<GuardrailPolicyResponse>(`${GATEWAY_BASE}/v1/guardrail/policy`);
}

export async function updateGuardrailPolicy(input: {
  mode: string;
  policy: unknown;
  version?: string;
}): Promise<GuardrailPolicyResponse> {
  return request<GuardrailPolicyResponse>(`${GATEWAY_BASE}/v1/guardrail/policy`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export async function deleteGuardrailPolicy(): Promise<GuardrailPolicyResponse> {
  return request<GuardrailPolicyResponse>(`${GATEWAY_BASE}/v1/guardrail/policy`, {
    method: "DELETE",
  });
}

export async function scanGuardrail(
  text: string,
  direction: "input" | "output" = "input",
): Promise<GuardrailScanResult> {
  return request<GuardrailScanResult>(`${GATEWAY_BASE}/v1/guardrail/scan`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, direction }),
  });
}

export async function listGuardrailEvents(
  limit = 50,
  action = "",
): Promise<{ events: GuardrailEvent[] }> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (action) params.set("action", action);
  return request<{ events: GuardrailEvent[] }>(
    `${GATEWAY_BASE}/v1/guardrail/events?${params.toString()}`,
  );
}

export async function getGuardrailStats(): Promise<GuardrailStats> {
  return request<GuardrailStats>(`${GATEWAY_BASE}/v1/guardrail/stats`);
}

// ---------- Feedback review ----------

export interface FeedbackQuery {
  /** Exact rating filter, e.g. -1 for negative feedback. */
  rating?: number;
  /** Keep only entries that carry a human-corrected answer. */
  corrected?: boolean;
  limit?: number;
  offset?: number;
}

export async function listFeedback(
  query: FeedbackQuery = {},
): Promise<{ feedback: FeedbackEntry[]; count: number }> {
  const params = new URLSearchParams({
    limit: String(query.limit ?? 20),
    offset: String(query.offset ?? 0),
  });
  if (query.rating !== undefined) params.set("rating", String(query.rating));
  if (query.corrected) params.set("corrected", "true");
  const res = await request<{ feedback: FeedbackEntry[] | null; count: number }>(
    `${GATEWAY_BASE}/v1/feedback?${params.toString()}`,
  );
  return { feedback: res.feedback ?? [], count: res.count ?? 0 };
}

// ---------- External data connectors ----------

export async function listConnectors(
  kbID = getActiveKB(),
): Promise<{ connectors: Connector[] }> {
  const res = await request<{ connectors: Connector[] | null }>(
    `${GATEWAY_BASE}/v1/connectors?kb_id=${encodeURIComponent(kbID)}`,
  );
  return { connectors: res.connectors ?? [] };
}

export interface CreateConnectorInput {
  name: string;
  kb_id: string;
  type: ConnectorType;
  config: ConnectorConfig;
  schedule_cron?: string;
}

export async function createConnector(input: CreateConnectorInput): Promise<Connector> {
  return request<Connector>(`${GATEWAY_BASE}/v1/connectors`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export async function deleteConnector(id: string): Promise<{ removed: string }> {
  return request(`${GATEWAY_BASE}/v1/connectors/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export async function syncConnector(id: string): Promise<ConnectorSyncResult> {
  return request<ConnectorSyncResult>(
    `${GATEWAY_BASE}/v1/connectors/${encodeURIComponent(id)}/sync`,
    { method: "POST" },
  );
}

// ---------- Knowledge base APIs ----------
export async function listKnowledgeBases(): Promise<{ knowledge_bases: KnowledgeBase[] }> {
  const res = await request<{ knowledge_bases: KnowledgeBase[] | null }>(
    `${GATEWAY_BASE}/v1/knowledge-bases`,
  );
  return { knowledge_bases: res.knowledge_bases ?? [] };
}

export async function createKnowledgeBase(input: {
  name: string;
  description?: string;
  source_kb_id?: string;
}): Promise<{ knowledge_base: KnowledgeBase }> {
  return request<{ knowledge_base: KnowledgeBase }>(`${GATEWAY_BASE}/v1/knowledge-bases`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export async function updateKnowledgeBase(
  id: string,
  input: {
    name?: string;
    description?: string;
    default_ingest_workflow_id?: string;
    default_chat_workflow_id?: string;
  },
): Promise<{ knowledge_base: KnowledgeBase }> {
  return request<{ knowledge_base: KnowledgeBase }>(
    `${GATEWAY_BASE}/v1/knowledge-bases/${encodeURIComponent(id)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
  );
}

export async function deleteKnowledgeBase(id: string): Promise<{ success: boolean }> {
  return request<{ success: boolean }>(
    `${GATEWAY_BASE}/v1/knowledge-bases/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

// ---------- Knowledge base permissions (kb-scoped RBAC) ----------

export async function listKnowledgeBasePermissions(
  id: string,
): Promise<{ permissions: KnowledgeBasePermission[] }> {
  const res = await request<{ permissions: KnowledgeBasePermission[] | null }>(
    `${GATEWAY_BASE}/v1/knowledge-bases/${encodeURIComponent(id)}/permissions`,
  );
  // gRPC repeated fields decode to nil, so an empty list arrives as JSON null.
  return { permissions: res.permissions ?? [] };
}

export async function grantKnowledgeBasePermission(
  id: string,
  input: { subject_type: string; subject_id: string; permission: string },
): Promise<{ permission: KnowledgeBasePermission }> {
  return request<{ permission: KnowledgeBasePermission }>(
    `${GATEWAY_BASE}/v1/knowledge-bases/${encodeURIComponent(id)}/permissions`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
  );
}

export async function revokeKnowledgeBasePermission(
  id: string,
  subjectType: string,
  subjectID: string,
): Promise<{ success: boolean }> {
  const params = new URLSearchParams({ subject_type: subjectType, subject_id: subjectID });
  return request<{ success: boolean }>(
    `${GATEWAY_BASE}/v1/knowledge-bases/${encodeURIComponent(id)}/permissions?${params.toString()}`,
    { method: "DELETE" },
  );
}

// ---------- Custom SubAgent APIs ----------

export async function listSubAgents(): Promise<{ agents: SubAgentRecord[] }> {
  return request<{ agents: SubAgentRecord[] }>(`${GATEWAY_BASE}/v1/agents`);
}

export async function getSubAgent(name: string): Promise<SubAgentRecord> {
  return request<SubAgentRecord>(
    `${GATEWAY_BASE}/v1/agents/${encodeURIComponent(name)}`,
  );
}

export async function createSubAgent(
  input: SubAgentInput,
): Promise<{ registered: string; tenant_id: string; kind: string; ttl_seconds: number }> {
  return request(`${GATEWAY_BASE}/v1/agents`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export async function deleteSubAgent(name: string): Promise<{ removed: string; found: boolean }> {
  return request(`${GATEWAY_BASE}/v1/agents/${encodeURIComponent(name)}`, {
    method: "DELETE",
  });
}

export async function listSkills(): Promise<{ tenant_id: string; skills: SkillInfo[] }> {
  return request<{ tenant_id: string; skills: SkillInfo[] }>(`${GATEWAY_BASE}/v1/skills`);
}

export async function callSubAgent(
  name: string,
  capability: string,
  input: Record<string, unknown>,
): Promise<SubAgentCallResult> {
  return request<SubAgentCallResult>(
    `${GATEWAY_BASE}/v1/agents/${encodeURIComponent(name)}/call`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ capability, input }),
    },
  );
}

// ---------- Workflow Engine APIs ----------

export async function listNodeTypes(): Promise<{ nodes: string[] }> {
  return request<{ nodes: string[] }>(`${WORKFLOW_BASE}/v1/nodes`);
}

export async function validateDag(dag: Dag): Promise<ValidationResult> {
  return request<ValidationResult>(`${WORKFLOW_BASE}/v1/workflows/validate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dag }),
  });
}

export async function runDag(dag: Dag, definitionId?: string): Promise<unknown> {
  return request<unknown>(`${WORKFLOW_BASE}/v1/workflows/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      dag,
      definition_id: definitionId || undefined,
      input: { source: "web-console" },
    }),
  });
}

// Saved workflow definitions go through the gateway so the engine receives the
// caller's tenant/user headers and RBAC applies.

export async function listWorkflowDefinitions(): Promise<{
  definitions: WorkflowDefinition[];
}> {
  const res = await request<{ definitions: WorkflowDefinition[] | null }>(
    `${GATEWAY_BASE}/v1/workflows/definitions`,
  );
  return { definitions: res.definitions ?? [] };
}

export async function createWorkflowDefinition(
  input: WorkflowDefinitionInput,
): Promise<{ definition: WorkflowDefinition }> {
  return request<{ definition: WorkflowDefinition }>(
    `${GATEWAY_BASE}/v1/workflows/definitions`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
  );
}

export async function updateWorkflowDefinition(
  id: string,
  input: WorkflowDefinitionInput,
): Promise<{ definition: WorkflowDefinition }> {
  return request<{ definition: WorkflowDefinition }>(
    `${GATEWAY_BASE}/v1/workflows/definitions/${encodeURIComponent(id)}`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
  );
}

/**
 * Delete a saved workflow. When documents were vectorized by it the gateway
 * answers 409 with `related_tasks`; pass purgeRelated to delete them too.
 */
export async function deleteWorkflowDefinition(
  id: string,
  purgeRelated = false,
): Promise<{ success: boolean; found: boolean }> {
  const url = `${GATEWAY_BASE}/v1/workflows/definitions/${encodeURIComponent(id)}${
    purgeRelated ? "?purge_related=true" : ""
  }`;
  const response = await fetch(url, { method: "DELETE", headers: new Headers(authHeaders()) });
  if (response.status === 409) {
    let message = "workflow is in use";
    let relatedTasks = 0;
    try {
      const payload = await response.json();
      if (payload?.error) message = String(payload.error);
      if (typeof payload?.related_tasks === "number") relatedTasks = payload.related_tasks;
    } catch {
      /* keep defaults */
    }
    const conflict = new Error(message) as Error & {
      requiresConfirmation?: boolean;
      relatedTasks?: number;
    };
    conflict.requiresConfirmation = true;
    conflict.relatedTasks = relatedTasks;
    throw conflict;
  }
  return parse(response);
}

export async function publishWorkflowDefinition(
  id: string,
): Promise<{ definition: WorkflowDefinition; version: number }> {
  return request(`${GATEWAY_BASE}/v1/workflows/definitions/${encodeURIComponent(id)}/publish`, {
    method: "POST",
  });
}

export async function unpublishWorkflowDefinition(
  id: string,
): Promise<{ definition: WorkflowDefinition }> {
  return request(`${GATEWAY_BASE}/v1/workflows/definitions/${encodeURIComponent(id)}/unpublish`, {
    method: "POST",
  });
}

export async function listWorkflowDefinitionVersions(
  id: string,
): Promise<{ versions: WorkflowDefinitionVersion[] }> {
  const res = await request<{ versions: WorkflowDefinitionVersion[] | null }>(
    `${GATEWAY_BASE}/v1/workflows/definitions/${encodeURIComponent(id)}/versions`,
  );
  return { versions: res.versions ?? [] };
}

export async function rollbackWorkflowDefinition(
  id: string,
  version: number,
): Promise<{ definition: WorkflowDefinition; restored_version: number }> {
  return request(
    `${GATEWAY_BASE}/v1/workflows/definitions/${encodeURIComponent(id)}/rollback`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version }),
    },
  );
}

export async function duplicateWorkflowDefinition(
  id: string,
  name?: string,
): Promise<{ definition: WorkflowDefinition }> {
  return request(`${GATEWAY_BASE}/v1/workflows/definitions/${encodeURIComponent(id)}/duplicate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(name ? { name } : {}),
  });
}

// ---------- API keys ----------

export async function listAPIKeys(): Promise<APIKeyListResponse> {
  return request<APIKeyListResponse>(`${GATEWAY_BASE}/v1/api-keys`);
}

export async function createAPIKey(
  input: CreateAPIKeyInput,
): Promise<CreateAPIKeyResponse> {
  return request<CreateAPIKeyResponse>(`${GATEWAY_BASE}/v1/api-keys`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export async function revokeAPIKey(id: string): Promise<{ api_key: APIKey }> {
  return request<{ api_key: APIKey }>(
    `${GATEWAY_BASE}/v1/api-keys/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

// ---------- Webhooks ----------

export async function listWebhooks(): Promise<{
  webhooks: WebhookSubscription[];
  count: number;
}> {
  return request(`${GATEWAY_BASE}/v1/webhooks`);
}

export async function createWebhook(
  input: CreateWebhookInput,
): Promise<CreateWebhookResponse> {
  return request<CreateWebhookResponse>(`${GATEWAY_BASE}/v1/webhooks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export interface UpdateWebhookInput {
  name?: string;
  target_url?: string;
  events?: string[];
  is_active?: boolean;
}

export async function updateWebhook(
  id: string,
  patch: UpdateWebhookInput,
): Promise<{ webhook: WebhookSubscription }> {
  return request(`${GATEWAY_BASE}/v1/webhooks/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
}

export async function deleteWebhook(
  id: string,
): Promise<{ success: boolean; id: string }> {
  return request(`${GATEWAY_BASE}/v1/webhooks/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export async function listWebhookDeliveries(
  id: string,
  limit = 50,
  status?: string,
): Promise<{ deliveries: WebhookDelivery[]; count: number }> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (status) params.set("status", status);
  return request(
    `${GATEWAY_BASE}/v1/webhooks/${encodeURIComponent(id)}/deliveries?${params.toString()}`,
  );
}

export async function replayWebhookDeadLetters(
  id: string,
  limit = 50,
): Promise<{ scheduled: number }> {
  return request(
    `${GATEWAY_BASE}/v1/webhooks/${encodeURIComponent(id)}/dead-letters/replay?limit=${limit}`,
    { method: "POST" },
  );
}

export async function testWebhook(id: string): Promise<{ scheduled: boolean }> {
  return request(`${GATEWAY_BASE}/v1/webhooks/${encodeURIComponent(id)}/test`, {
    method: "POST",
  });
}

export async function rotateWebhookSecret(
  id: string,
): Promise<CreateWebhookResponse> {
  return request<CreateWebhookResponse>(
    `${GATEWAY_BASE}/v1/webhooks/${encodeURIComponent(id)}/rotate-secret`,
    { method: "POST" },
  );
}

export async function replayWebhookDelivery(
  id: string,
  deliveryId: string,
): Promise<{ scheduled: boolean }> {
  return request(
    `${GATEWAY_BASE}/v1/webhooks/${encodeURIComponent(id)}/deliveries/${encodeURIComponent(deliveryId)}/replay`,
    { method: "POST" },
  );
}

export interface AuditQuery {
  limit?: number;
  action?: string;
  decision?: string;
  since?: string;
  until?: string;
}

export async function listAudit(
  query: AuditQuery = {},
): Promise<{ events: AuditEvent[] }> {
  const params = new URLSearchParams();
  if (query.limit) params.set("limit", String(query.limit));
  if (query.action?.trim()) params.set("action", query.action.trim());
  if (query.decision?.trim()) params.set("decision", query.decision.trim());
  if (query.since?.trim()) params.set("since", query.since.trim());
  if (query.until?.trim()) params.set("until", query.until.trim());
  const suffix = params.toString() ? `?${params.toString()}` : "";
  return request<{ events: AuditEvent[] }>(`${GATEWAY_BASE}/v1/audit${suffix}`);
}

// ---------- Approvals & workflow runs ----------

export async function listApprovals(
  status = "",
): Promise<{ approvals: ToolApproval[] }> {
  const params = status ? `?status=${encodeURIComponent(status)}` : "";
  return request<{ approvals: ToolApproval[] }>(
    `${GATEWAY_BASE}/v1/approvals${params}`,
  );
}

export async function decideApproval(
  id: string,
  decision: "approve" | "reject",
  reason = "",
): Promise<ToolApproval> {
  return request<ToolApproval>(
    `${GATEWAY_BASE}/v1/approvals/${encodeURIComponent(id)}/decide`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision, reason }),
    },
  );
}

export async function listWorkflowRuns(
  limit = 50,
  definitionId?: string,
  status?: string,
): Promise<{ runs: WorkflowRunState[] }> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (definitionId) params.set("definition_id", definitionId);
  if (status) params.set("status", status);
  const res = await request<{ runs: WorkflowRunState[] | null }>(
    `${GATEWAY_BASE}/v1/workflows/runs?${params.toString()}`,
  );
  return { runs: res.runs ?? [] };
}

export async function getWorkflowRun(id: string): Promise<WorkflowRunState> {
  return request<WorkflowRunState>(
    `${GATEWAY_BASE}/v1/workflows/runs/${encodeURIComponent(id)}`,
  );
}

/** Loop sub-runs spawned by a parent workflow execution. */
export async function listWorkflowRunChildren(
  id: string,
  limit = 50,
): Promise<{ runs: WorkflowRunState[] }> {
  const res = await request<{ runs: WorkflowRunState[] | null }>(
    `${GATEWAY_BASE}/v1/workflows/runs/${encodeURIComponent(id)}/children?limit=${limit}`,
  );
  return { runs: res.runs ?? [] };
}

export async function decideWorkflowRun(
  id: string,
  decision: "approve" | "reject",
  reason = "",
): Promise<unknown> {
  return request<unknown>(
    `${GATEWAY_BASE}/v1/workflows/runs/${encodeURIComponent(id)}/approve`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision, reason }),
    },
  );
}
