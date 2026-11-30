import type { Edge, Node } from "reactflow";

export type Stage =
  | "ingest"
  | "parse"
  | "index"
  | "sandbox"
  | "query"
  | "control"
  | "agent"
  | "human"
  | "data";

export interface PipelineNodeData {
  label: string;
  caption: string;
  stage: Stage;
  type: string;
  config?: Record<string, unknown>;
}

export type PipelineNode = Node<PipelineNodeData>;

export interface DagNode {
  id: string;
  type: string;
  config?: Record<string, unknown>;
}

export interface DagEdge {
  from: string;
  to: string;
}

export interface Dag {
  name: string;
  nodes: DagNode[];
  edges: DagEdge[];
}

export interface PaletteItem {
  stage: Stage;
  type: string;
  label: string;
  caption: string;
  description: string;
}

export interface SearchChunk {
  chunk_id: string;
  content: string;
  score: number;
  meta?: Record<string, string>;
}

export interface SearchResponse {
  chunks: SearchChunk[];
  trace_id: string;
  recall_count: number;
  rerank_applied: boolean;
}

export interface ValidationResult {
  valid: boolean;
  order: string[];
}

export interface TaskSummary {
  task_id: string;
  status: string;
  progress: number;
  file_name: string;
  file_type: string;
  file_size: number;
  content_hash?: string;
  error_msg?: string;
  kb_id?: string;
  /** Upload workflow that processed this task; empty means the default pipeline. */
  workflow_id?: string;
  created_at?: string;
  updated_at?: string;
}

export interface TaskListResponse {
  tasks: TaskSummary[];
  total: number;
}

export interface TaskDetail {
  task_id: string;
  status: string;
  progress: number;
  error_msg?: string;
  content_hash?: string;
  metadata?: Record<string, string>;
  file_name?: string;
  file_type?: string;
  file_size?: number;
  kb_id?: string;
  created_at?: string;
  updated_at?: string;
}

export interface UploadResult {
  task_id: string;
  status: string;
  message: string;
  content_hash?: string;
  object_key?: string;
}

export interface SandboxExecuteRequest {
  code: string;
  runtime?: "python" | "node";
  packages?: string[];
  env_vars?: Record<string, string>;
  input_json?: string;
  timeout_seconds?: number;
}

export interface SandboxResult {
  success: boolean;
  output_json?: string;
  stdout?: string;
  stderr?: string;
  sandbox_id?: string;
  error_msg?: string;
}

export interface MeInfo {
  tenant_id: string;
  user_id: string;
  roles: string[];
  departments?: string[];
  username?: string;
  email?: string;
  status?: string;
}

// ---------- Observability / tracing ----------

export interface TraceSpan {
  trace_id: string;
  span_id: string;
  parent_id?: string;
  name: string;
  start_time: string;
  end_time: string;
  status: string;
  status_msg?: string;
  input?: unknown;
  output?: unknown;
  attributes?: Record<string, unknown>;
}

export interface TraceScore {
  trace_id: string;
  name: string;
  value: number;
  comment?: string;
  ts: string;
}

export interface Trace {
  id: string;
  root: TraceSpan | null;
  spans: TraceSpan[];
  scores: TraceScore[];
}

export interface TraceListResponse {
  traces: Trace[];
  enabled: boolean;
}

export interface FeedbackRequest {
  trace_id: string;
  value: number;
  comment?: string;
  name?: string;
}

// ---------- RAG chat ----------

export interface Citation {
  chunk_id: string;
  content: string;
  score: number;
  meta?: Record<string, string>;
}

export interface IntentInfo {
  intent: "knowledge_qa" | "chitchat" | "clarify" | string;
  confidence: number;
  need_retrieval: boolean;
  reason?: string;
  source?: string;
}

export interface ChatUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface ChatResponse {
  conversation_id: string;
  message_id: string;
  answer: string;
  citations: Citation[];
  trace_id?: string;
  created_at: string;
  usage?: ChatUsage;
  /** True when the turn was refused by the content guardrail. */
  blocked?: boolean;
}

export interface ConversationSummary {
  id: string;
  kb_id?: string;
  workflow_id?: string;
  title: string;
  message_count: number;
  created_at: string;
  updated_at: string;
}

export interface ConversationListResponse {
  conversations: ConversationSummary[];
  total: number;
  limit: number;
  offset: number;
}

/** One persisted runtime event (intent / stage / tool call) of a turn. */
export interface TraceEvent {
  type: string;
  ts?: number;
  [key: string]: unknown;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | string;
  content: string;
  citations?: Citation[];
  trace_id?: string;
  intent?: string;
  query?: string;
  /** Real token usage of an assistant turn, persisted with the message. */
  usage?: ChatUsage;
  /** Runtime trace events persisted by the backend for history replay. */
  trace_events?: TraceEvent[];
  /** Live turns refused by the content guardrail. */
  blocked?: boolean;
  created_at: string;
}

/** One internal step a SubAgent reported for its own run (loop / tool call). */
export interface SubAgentStep {
  key: string;
  label: string;
  /** step | tool */
  kind: string;
  /** done | running | error | skipped */
  status: string;
  detail?: string;
  duration_ms?: number;
  /** 内部循环轮次（从 1 开始），同轮步骤并排展示。 */
  round?: number;
  tool?: { name: string; args: Record<string, unknown>; result: string };
}

/** One SubAgent (skill) invocation spawned while answering a message. */
export interface SubAgentRun {
  id: string;
  conversation_id: string;
  /** Assistant message this spawn belongs to; empty when not attached. */
  message_id: string;
  skill: string;
  agent: string;
  /** running | done | error | degraded */
  status: string;
  mode: string;
  depth: number;
  started_at: string;
  ended_at?: string | null;
  duration_ms: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  error: string;
  detail: string;
  /** Internal steps (tool calls etc.) the SubAgent reported. */
  steps?: SubAgentStep[];
}

export interface ConversationDetail {
  conversation: ConversationSummary;
  messages: ChatMessage[];
  subagents?: SubAgentRun[];
}

// ---------- Identity / auth ----------

export interface AuthUser {
  id: string;
  tenant_id: string;
  username: string;
  email: string;
  roles: string[];
  departments: string[];
  status: string;
  created_at: string;
  updated_at: string;
}

export interface LoginResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  user: AuthUser;
}

export interface RoleInfo {
  name: string;
  permissions: string[];
  builtin: boolean;
  description: string;
}

export interface PermissionInfo {
  key: string;
  description: string;
}

export interface UserListResponse {
  users: AuthUser[];
  total: number;
}

export interface KnowledgeBase {
  id: string;
  tenant_id: string;
  name: string;
  description: string;
  role?: "kb:admin" | "kb:editor" | "kb:viewer" | string;
  status?: string;
  created_by?: string;
  embedding_model?: string;
  /** Non-empty for reference KBs: the source KB that owns files and vectors. */
  source_kb_id?: string;
  read_only?: boolean;
  /** 未显式选择工作流时，上传自动继承的已发布 ingest 工作流。 */
  default_ingest_workflow_id?: string;
  /** 未显式选择工作流时，新会话自动绑定的已发布 chat 工作流。 */
  default_chat_workflow_id?: string;
  created_at?: string;
  updated_at?: string;
}

export interface CapabilityItem {
  driver: string;
  degraded: boolean;
  detail?: string;
  model?: string;
}

export interface SystemCapabilities {
  mode: string;
  components: Record<string, CapabilityItem>;
}

export interface GuardrailCategoryHit {
  category: string;
  score: number;
  detector: string;
}

export interface GuardrailPolicyResponse {
  tenant_id: string;
  found: boolean;
  mode: string;
  policy?: unknown;
  default_policy?: unknown;
  version?: string;
  updated_by?: string;
  updated_at?: string;
}

export interface GuardrailEvent {
  id: number;
  ts: string;
  tenant_id: string;
  trace_id: string;
  direction: string;
  surface: string;
  mode: string;
  action: string;
  categories: string[];
  max_score: number;
  detector: string;
  latency_ms: number;
  text_chars: number;
  truncated: boolean;
  degraded: boolean;
  policy_version: string;
}

export interface GuardrailStats {
  total: number;
  allow: number;
  block: number;
  review: number;
  mask: number;
  by_category: Record<string, number>;
}

export interface GuardrailScanResult {
  action: string;
  mode: string;
  categories: GuardrailCategoryHit[];
  policy_version: string;
  masked_text?: string;
  truncated?: boolean;
}

export interface KnowledgeBasePermission {
  id: string;
  tenant_id: string;
  kb_id: string;
  subject_type: "user" | "role" | string;
  subject_id: string;
  permission: "kb:admin" | "kb:editor" | "kb:viewer" | string;
  created_at?: string;
}

export const KB_ROLE_LABELS: Record<string, string> = {
  "kb:admin": "管理员",
  "kb:editor": "编辑者",
  "kb:viewer": "只读",
};

// ---------- Usage / quota ----------

export interface KBUsage {
  kb_id: string;
  storage_bytes: number;
  file_count: number;
}

export interface TenantUsage {
  tenant_id: string;
  storage_bytes: number;
  file_count: number;
  query_count: number;
  knowledge_bases: KBUsage[];
}

export interface UsageQuota {
  max_storage_bytes: number;
  max_files: number;
  max_queries: number;
}

export interface UsageResponse {
  usage: TenantUsage;
  quota: UsageQuota;
  remaining: UsageQuota;
}

export interface JwtClaims {
  tenant_id?: string;
  user_id?: string;
  roles?: string[];
  departments?: string[];
  permissions?: string[];
  exp?: number;
}

// ---------- Custom SubAgents / skills ----------

export interface SubAgentSandboxSummary {
  runtime: string;
  timeout_seconds: number;
  packages: string[];
  code_bytes: number;
  configured: boolean;
}

export interface SubAgentRecord {
  name: string;
  tenant_id: string;
  /** `local` marks the hub's built-in read-only agents. */
  kind: "http" | "sandbox" | "llm" | "local";
  capabilities: string[];
  endpoint: string;
  priority: number;
  healthy: boolean;
  failures?: number;
  ttl_seconds: number;
  version: string;
  risk: string;
  model: string;
  tools: string[];
  skills: string[];
  /** 领域专家型 SubAgent 的专属 Prompt（仅 llm）。 */
  prompt?: string;
  /** 领域专家型 SubAgent 的知识库隔离范围（仅 llm，为空表示不检索）。 */
  kb_ids?: string[];
  sandbox?: SubAgentSandboxSummary;
  permissions?: string[];
  input_schema?: Record<string, unknown>;
  output_schema?: Record<string, unknown>;
  expires_in?: number | null;
}

export interface SubAgentSandboxInput {
  code?: string;
  runtime?: string;
  timeout_seconds?: number;
  packages?: string[];
}

export interface SubAgentInput {
  name: string;
  kind: "http" | "sandbox" | "llm";
  capabilities: string[];
  endpoint?: string;
  skills?: string[];
  priority?: number;
  timeout_ms?: number;
  risk?: string;
  sandbox?: SubAgentSandboxInput;
  /** 领域专家型必填，最长 8000 字。 */
  prompt?: string;
  /** 领域专家型可选，最多 16 个知识库 id，为空表示不检索。 */
  kb_ids?: string[];
  /** 领域专家型可选工具白名单，如 search.query / sandbox.execute / workflow.run。 */
  tools?: string[];
}

export interface SkillInfo {
  skill: string;
  agent: string;
  tenant_id: string;
  capabilities: string[];
  priority: number;
}

export interface SubAgentCallResult {
  ok: boolean;
  agent?: string;
  data?: Record<string, unknown>;
  error?: string;
  latency_ms?: number;
  attempts?: number;
}

// ---------- API Keys ----------

export interface APIKey {
  id: string;
  tenant_id: string;
  name: string;
  key_prefix: string;
  allowed_kb_ids: string[];
  scopes: string[];
  rate_limit_rpm: number;
  status: string;
  expires_at?: string | null;
  last_used_at?: string | null;
  created_by: string;
  created_at: string;
}

export interface APIKeyListResponse {
  api_keys: APIKey[];
  count: number;
}

export interface CreateAPIKeyInput {
  name: string;
  allowed_kb_ids?: string[];
  scopes?: string[];
  rate_limit_rpm?: number;
  expires_in_days?: number;
}

export interface CreateAPIKeyResponse {
  api_key: APIKey;
  key: string;
}

// ---------- Webhooks ----------

export interface WebhookSubscription {
  id: string;
  tenant_id: string;
  name: string;
  target_url: string;
  events: string[];
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface WebhookDelivery {
  id: string;
  tenant_id: string;
  webhook_id: string;
  event_type: string;
  payload: unknown;
  attempt_count: number;
  http_status: number;
  response_body: string;
  status: string;
  next_retry_at?: string | null;
  created_at: string;
}

export interface CreateWebhookInput {
  name: string;
  target_url: string;
  events?: string[];
  secret?: string;
  is_active?: boolean;
}

export interface CreateWebhookResponse {
  webhook: WebhookSubscription;
  secret: string;
}

// ---------- Approvals & workflow runs ----------

export interface ToolApproval {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  risk: string;
  tenant_id: string;
  user_id: string;
  trace_id: string;
  status: "pending" | "approved" | "rejected" | string;
  reason: string;
  decided_by: string;
  created_at: number;
  decided_at: number;
  expires_at: number;
}

export interface WorkflowNodeResult {
  node_id: string;
  output?: Record<string, unknown>;
  duration: number;
  error?: string;
}

export interface WorkflowRunMeta {
  TenantID: string;
  UserID: string;
  TraceID: string;
  RequestID: string;
}

export interface WorkflowRunState {
  id: string;
  dag: Dag;
  definition_id?: string;
  input?: Record<string, unknown>;
  meta: WorkflowRunMeta;
  status: string;
  order?: string[];
  results?: WorkflowNodeResult[];
  skipped?: string[];
  output?: Record<string, unknown>;
  pending_node?: string;
  error?: string;
  approved_by?: string;
  approval_reason?: string;
  created_at: string;
  updated_at: string;
}

export interface AuditEvent {
  id: string;
  ts: number;
  action: string;
  tenant_id: string;
  user_id: string;
  trace_id: string;
  resource: string;
  risk: string;
  decision: string;
  status: string;
  detail: Record<string, unknown>;
}

export interface WorkflowLayoutPoint {
  x: number;
  y: number;
}

export interface WorkflowDefinition {
  id: string;
  tenant_id: string;
  name: string;
  description?: string;
  category?: string;
  dag: Dag;
  layout?: Record<string, WorkflowLayoutPoint>;
  status: "draft" | "published";
  version: number;
  published_at?: string | null;
  created_by?: string;
  created_at: string;
  updated_at: string;
}

export interface WorkflowDefinitionVersion {
  definition_id: string;
  tenant_id: string;
  version: number;
  name: string;
  description?: string;
  category?: string;
  dag: Dag;
  layout?: Record<string, WorkflowLayoutPoint>;
  created_by?: string;
  published_at: string;
}

export interface WorkflowDefinitionInput {
  name: string;
  description?: string;
  category?: string;
  dag: Dag;
  layout?: Record<string, WorkflowLayoutPoint>;
}

// ---------- External data connectors ----------

export type ConnectorType = "web_crawler" | "s3_bucket" | "db_query";

/** Per-type connector configuration; secrets arrive masked from the API. */
export interface ConnectorConfig {
  // web_crawler
  urls?: string[];
  max_depth?: number;
  max_pages?: number;
  allow_private?: boolean;
  // s3_bucket
  endpoint?: string;
  bucket?: string;
  prefix?: string;
  region?: string;
  access_key?: string;
  secret_key?: string;
  use_ssl?: boolean;
  max_objects?: number;
  // db_query
  dsn?: string;
  sql?: string;
  id_column?: string;
  batch_size?: number;
  max_rows?: number;
}

export interface Connector {
  id: string;
  kb_id: string;
  name: string;
  type: ConnectorType;
  config: ConnectorConfig;
  schedule_cron?: string;
  status: string;
  sync_cursor?: Record<string, string>;
  last_sync_at?: string;
  last_error?: string;
  created_at: string;
  updated_at: string;
}

export interface ConnectorSyncResult {
  connector_id: string;
  created: number;
  skipped: number;
  failed: number;
  task_ids?: string[];
  errors?: string[];
}

// ---------- Feedback review ----------

export interface FeedbackEntry {
  id: string;
  tenant_id: string;
  user_id: string;
  subject_id: string;
  trace_id?: string;
  conversation_id?: string;
  message_id?: string;
  name: string;
  rating: number;
  comment?: string;
  corrected_answer?: string;
  query?: string;
  answer?: string;
  cited_chunk_ids?: string[];
  meta?: Record<string, string>;
  created_at: string;
  updated_at: string;
}

export type { Edge };
