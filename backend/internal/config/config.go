package config

import (
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

// Config is the process-level configuration shared by every service.
// Each binary only reads the fields it needs, which keeps deployment simple.
type Config struct {
	Env string

	GatewayHTTPAddr   string
	IngestionGRPCAddr string
	// IngestionHTTPAddr serves the connector management/sync API.
	IngestionHTTPAddr string
	// ConnectorTarget is the ingestion connector API base URL used by the gateway.
	ConnectorTarget    string
	ProcessingGRPCAddr string
	// ProcessingHTTPAddr serves workflow-driven parse/index endpoints.
	ProcessingHTTPAddr string
	// ProcessingTarget is the processing-worker pipeline API used by the
	// workflow engine's parse/index nodes.
	ProcessingTarget string
	SandboxGRPCAddr  string
	QueryGRPCAddr    string
	AuthGRPCAddr     string
	UserGRPCAddr     string
	WorkflowHTTPAddr string
	// WorkflowTarget is the workflow engine base URL used by the gateway proxy.
	WorkflowTarget string
	// WorkflowServiceToken authenticates gateway/agent calls to the engine.
	WorkflowServiceToken string
	// WorkflowAgentNode registers the DAG -> Agent Hub node.
	WorkflowAgentNode bool
	// WorkflowHITL registers the human_approval node and run persistence.
	WorkflowHITL bool
	// WorkflowRunStoreDriver selects run persistence: memory | postgres.
	// Postgres keeps suspended runs and approval tickets across replicas.
	WorkflowRunStoreDriver string
	WorkflowRunDatabaseURL string
	// AgentHubURL/AgentHubToken point the agent node at POST /v1/call.
	AgentHubURL     string
	AgentHubToken   string
	AgentHubTimeout time.Duration

	// Downstream endpoints used by the gateway / workers.
	IngestionTarget string
	QueryTarget     string
	SandboxTarget   string
	AuthTarget      string
	UserTarget      string
	MinerUTarget    string
	MinerUAPIKey    string
	MinerUTier      string
	RerankURL       string
	RerankModel     string
	// RerankProtocol selects the wire format: generic (bge/Cohere style) or
	// dashscope (Aliyun text-rerank). RerankAPIKey is only sent for dashscope.
	RerankProtocol string
	RerankAPIKey   string
	RerankPool     int
	RerankTimeout  time.Duration
	// RAGAgentURL is the Python RAG chat service (LangGraph) base URL.
	RAGAgentURL string

	StateDriver string
	RedisAddr   string
	// SearchCacheTTL bounds how long /v1/search results are reused.
	SearchCacheTTL time.Duration
	MetricsAddr    string

	// IdentityDriver selects the user/role store: memory | redis | postgres.
	IdentityDriver string
	// IdentityDatabaseURL is the PostgreSQL DSN used when IdentityDriver is postgres.
	IdentityDatabaseURL string

	// Feedback persistence: memory | postgres. Postgres keeps user ratings
	// and implicit signals across restarts.
	FeedbackDriver      string
	FeedbackDatabaseURL string

	// External data connectors: memory | postgres for definitions and cursors.
	ConnectorDriver        string
	ConnectorDatabaseURL   string
	ConnectorEncryptionKey string
	// ConnectorSchedulerEnabled runs connectors whose schedule_cron matches.
	ConnectorSchedulerEnabled  bool
	ConnectorSchedulerInterval time.Duration
	ConnectorSyncTimeout       time.Duration

	// APIKeyDriver selects the tenant API-key store: memory | postgres.
	APIKeyDriver      string
	APIKeyDatabaseURL string

	// Webhook subscriptions: memory | postgres, HMAC secrets encrypted at rest.
	WebhookDriver        string
	WebhookDatabaseURL   string
	WebhookEncryptionKey string
	// WebhookEventsToken authenticates the internal event ingest endpoint.
	WebhookEventsToken string
	WebhookMaxAttempts int
	WebhookRetryBase   time.Duration
	// WebhookAllowPrivate permits loopback/private targets (local development).
	WebhookAllowPrivate bool
	// WebhookAllowedHosts restricts delivery targets; entries are exact hosts
	// or "*.suffix" wildcards. Empty means no host restriction.
	WebhookAllowedHosts []string
	// GatewayURL is used by workers to publish events back to the gateway.
	GatewayURL string

	ObjectStoreDir  string
	ObjectStoreBase string
	// ObjectStoreAllowedHosts restricts presigned upload URLs to trusted hosts
	// (SSRF guard). Empty means only the ObjectStoreBase host is allowed.
	ObjectStoreAllowedHosts []string

	JWTSecret      string
	AllowAnonymous bool
	// TokenBlacklistDriver selects the JWT revocation store: memory | redis.
	// Redis shares revocations between the gateway and auth-service.
	TokenBlacklistDriver string

	// Identity: authentication and RBAC.
	AccessTokenTTL    time.Duration
	RefreshTokenTTL   time.Duration
	AllowSelfRegister bool
	SeedTenantID      string
	SeedAdminUsername string
	SeedAdminPassword string

	SandboxBackend string
	// SandboxAllowLocal permits the non-isolated local backend in prod; it is
	// a development convenience, not a security boundary.
	SandboxAllowLocal bool
	SandboxWorkDir    string
	OpenSandboxURL    string
	OpenSandboxToken  string
	// OpenSandboxPythonImage / OpenSandboxNodeImage back bare "python"/"node"
	// runtimes; versioned runtimes such as "python:3.11" are used as images.
	OpenSandboxPythonImage string
	OpenSandboxNodeImage   string

	VectorStoreURL string
	EmbeddingModel string
	LlamaIndexURL  string

	QueueDriver        string
	QueueURL           string
	QueueTopicUploaded string
	QueueTopicParsed   string
	QueueTopicDLQ      string
	// QueueTopicConnectorSync carries connector sync jobs to processing-worker.
	QueueTopicConnectorSync string

	ParseMaxAttempts  int
	ParsePollInterval time.Duration

	// NL2SQL workflow node: read-only structured queries over Postgres. The DSN
	// is intentionally separate from the identity/feedback databases.
	NL2SQLDatabaseURL string
	NL2SQLMaxRows     int
	NL2SQLTimeout     time.Duration
	// NL2SQLSchema is a short table/column description injected into the
	// question -> SQL prompt.
	NL2SQLSchema     string
	NL2SQLLLMBaseURL string
	NL2SQLLLMAPIKey  string
	NL2SQLModel      string

	// Generic workflow nodes. HTTP requests use a bounded default timeout and
	// reject private/loopback targets unless allow-private is set; LLM nodes
	// reuse an OpenAI-compatible endpoint (empty -> node fails with a
	// configuration error at run time).
	WorkflowHTTPTimeout      time.Duration
	WorkflowHTTPAllowPrivate bool
	WorkflowHTTPAllowedHosts []string
	WorkflowLLMBaseURL       string
	WorkflowLLMAPIKey        string
	WorkflowLLMModel         string
	WorkflowLLMTimeout       time.Duration

	// Metering: tenant storage/query counters and their quotas.
	MeteringDriver          string
	QuotaMaxStorageBytes    int64
	QuotaMaxFiles           int64
	QuotaMaxQueriesPerMonth int64

	// LLM router: OpenAI-compatible gateway with primary/backup failover.
	LLMGatewayAddr      string
	LLMPrimaryBaseURL   string
	LLMPrimaryAPIKey    string
	LLMPrimaryModel     string
	LLMBackupBaseURL    string
	LLMBackupAPIKey     string
	LLMBackupModel      string
	LLMDailyTokenLimit  int64
	LLMQuotaDriver      string
	LLMBreakerThreshold int
	LLMBreakerCooldown  time.Duration
	LLMUpstreamTimeout  time.Duration

	// Guardrail: local rule engine at the LLM boundary.
	GuardrailMode            string
	GuardrailPolicyFile      string
	GuardrailScanURL         string
	GuardrailServiceToken    string
	GuardrailDatabaseURL     string
	GuardrailTimeout         time.Duration
	GuardrailFailMode        string
	GuardrailHoldbackChars   int
	GuardrailMaxInputChars   int
	GuardrailMaxSegmentChars int
}

func Load() Config {
	webhookKey := env("WEBHOOK_ENCRYPTION_KEY", "")
	if webhookKey == "" {
		webhookKey = env("CONNECTOR_ENCRYPTION_KEY", "")
	}
	// Local/dev runs may target loopback receivers; production defaults to
	// rejecting private addresses to mitigate SSRF.
	allowPrivate := env("APP_ENV", "dev") != "prod"
	return Config{
		Env: env("APP_ENV", "dev"),

		GatewayHTTPAddr:        env("GATEWAY_HTTP_ADDR", ":8080"),
		IngestionGRPCAddr:      env("INGESTION_GRPC_ADDR", ":9095"),
		IngestionHTTPAddr:      env("INGESTION_HTTP_ADDR", ":9098"),
		ConnectorTarget:        env("CONNECTOR_TARGET", ""),
		ProcessingGRPCAddr:     env("PROCESSING_GRPC_ADDR", ":9092"),
		ProcessingHTTPAddr:     env("PROCESSING_HTTP_ADDR", ""),
		ProcessingTarget:       env("PROCESSING_TARGET", ""),
		SandboxGRPCAddr:        env("SANDBOX_GRPC_ADDR", ":9093"),
		QueryGRPCAddr:          env("QUERY_GRPC_ADDR", ":9094"),
		AuthGRPCAddr:           env("AUTH_GRPC_ADDR", ":9096"),
		UserGRPCAddr:           env("USER_GRPC_ADDR", ":9097"),
		WorkflowHTTPAddr:       env("WORKFLOW_HTTP_ADDR", ":8081"),
		WorkflowTarget:         env("WORKFLOW_TARGET", "http://127.0.0.1:8081"),
		WorkflowServiceToken:   env("WORKFLOW_SERVICE_TOKEN", ""),
		WorkflowAgentNode:      envBool("WORKFLOW_AGENT_NODE", false),
		WorkflowHITL:           envBool("HITL_ENABLED", false),
		WorkflowRunStoreDriver: env("WORKFLOW_RUN_STORE_DRIVER", "memory"),
		WorkflowRunDatabaseURL: env("WORKFLOW_RUN_DATABASE_URL", ""),
		AgentHubURL:            env("AGENT_HUB_URL", "http://127.0.0.1:8001"),
		AgentHubToken:          env("AGENT_HUB_TOKEN", ""),
		AgentHubTimeout:        envDuration("AGENT_HUB_TIMEOUT", 30*time.Second),

		IngestionTarget: env("INGESTION_TARGET", "127.0.0.1:9095"),
		QueryTarget:     env("QUERY_TARGET", "127.0.0.1:9094"),
		SandboxTarget:   env("SANDBOX_TARGET", "127.0.0.1:9093"),
		AuthTarget:      env("AUTH_TARGET", "127.0.0.1:9096"),
		UserTarget:      env("USER_TARGET", "127.0.0.1:9097"),
		MinerUTarget:    env("MINERU_TARGET", ""),
		MinerUAPIKey:    env("MINERU_API_KEY", ""),
		MinerUTier:      env("MINERU_TIER", "standard"),
		RerankURL:       env("RERANK_URL", ""),
		RerankModel:     env("RERANK_MODEL", "bge-reranker-v2-m3"),
		RerankProtocol:  env("RERANK_PROTOCOL", "generic"),
		RerankAPIKey:    env("RERANK_API_KEY", ""),
		RerankPool:      envInt("RERANK_POOL", 0),
		RerankTimeout:   envDuration("RERANK_TIMEOUT", 8*time.Second),
		RAGAgentURL:     env("RAG_AGENT_URL", "http://127.0.0.1:8001"),

		StateDriver:         env("STATE_DRIVER", "memory"),
		RedisAddr:           env("REDIS_ADDR", "127.0.0.1:6379"),
		SearchCacheTTL:      envDuration("SEARCH_CACHE_TTL", 30*time.Second),
		MetricsAddr:         env("METRICS_ADDR", ""),
		IdentityDriver:      env("IDENTITY_DRIVER", "memory"),
		IdentityDatabaseURL: env("IDENTITY_DATABASE_URL", ""),

		FeedbackDriver:      env("FEEDBACK_DRIVER", "memory"),
		FeedbackDatabaseURL: env("FEEDBACK_DATABASE_URL", ""),

		ConnectorDriver:        env("CONNECTOR_DRIVER", "memory"),
		ConnectorDatabaseURL:   env("CONNECTOR_DATABASE_URL", ""),
		ConnectorEncryptionKey: env("CONNECTOR_ENCRYPTION_KEY", ""),

		ConnectorSchedulerEnabled:  envBool("CONNECTOR_SCHEDULER_ENABLED", true),
		ConnectorSchedulerInterval: envDuration("CONNECTOR_SCHEDULER_INTERVAL", 30*time.Second),
		ConnectorSyncTimeout:       envDuration("CONNECTOR_SYNC_TIMEOUT", 10*time.Minute),

		APIKeyDriver:      env("API_KEY_DRIVER", "memory"),
		APIKeyDatabaseURL: env("API_KEY_DATABASE_URL", ""),

		GatewayURL:           env("GATEWAY_URL", "http://127.0.0.1:8080"),
		WebhookDriver:        env("WEBHOOK_DRIVER", "memory"),
		WebhookDatabaseURL:   env("WEBHOOK_DATABASE_URL", ""),
		WebhookEncryptionKey: webhookKey,
		WebhookEventsToken:   env("WEBHOOK_EVENTS_TOKEN", ""),
		WebhookMaxAttempts:   envInt("WEBHOOK_MAX_ATTEMPTS", 5),
		WebhookRetryBase:     envDuration("WEBHOOK_RETRY_BASE", time.Second),
		WebhookAllowPrivate:  envBool("WEBHOOK_ALLOW_PRIVATE", allowPrivate),
		WebhookAllowedHosts:  csvList(env("WEBHOOK_ALLOWED_HOSTS", "")),

		ObjectStoreDir:          env("OBJECT_STORE_DIR", "/tmp/nexusflow-objects"),
		ObjectStoreBase:         env("OBJECT_STORE_BASE", "http://127.0.0.1:9000/nexusflow"),
		ObjectStoreAllowedHosts: objectStoreHosts(env("OBJECT_STORE_ALLOWED_HOSTS", ""), env("OBJECT_STORE_BASE", "http://127.0.0.1:9000/nexusflow")),

		JWTSecret:      env("JWT_SECRET", "nexusflow-dev-secret"),
		AllowAnonymous: envBool("ALLOW_ANONYMOUS", true),

		TokenBlacklistDriver: env("TOKEN_BLACKLIST_DRIVER", "memory"),

		AccessTokenTTL:    envDuration("ACCESS_TOKEN_TTL", 15*time.Minute),
		RefreshTokenTTL:   envDuration("REFRESH_TOKEN_TTL", 7*24*time.Hour),
		AllowSelfRegister: envBool("ALLOW_SELF_REGISTER", true),
		SeedTenantID:      env("SEED_TENANT_ID", "default"),
		SeedAdminUsername: env("SEED_ADMIN_USERNAME", "admin"),
		SeedAdminPassword: env("SEED_ADMIN_PASSWORD", "admin123"),

		SandboxBackend:         env("SANDBOX_BACKEND", "local"),
		SandboxAllowLocal:      envBool("SANDBOX_ALLOW_LOCAL", false),
		SandboxWorkDir:         env("SANDBOX_WORK_DIR", "/tmp/nexusflow-sandboxes"),
		OpenSandboxURL:         env("OPENSANDBOX_URL", ""),
		OpenSandboxToken:       env("OPENSANDBOX_TOKEN", ""),
		OpenSandboxPythonImage: env("OPENSANDBOX_PYTHON_IMAGE", "python:3.12"),
		OpenSandboxNodeImage:   env("OPENSANDBOX_NODE_IMAGE", "node:18"),

		VectorStoreURL: env("VECTOR_STORE_URL", "http://127.0.0.1:6333"),
		EmbeddingModel: env("EMBEDDING_MODEL", "text-embedding-3-large"),
		LlamaIndexURL:  env("LLAMAINDEX_URL", ""),

		QueueDriver:        env("QUEUE_DRIVER", "memory"),
		QueueURL:           env("QUEUE_URL", "amqp://guest:guest@127.0.0.1:5672/"),
		QueueTopicUploaded: env("QUEUE_TOPIC_UPLOADED", "file.uploaded"),
		QueueTopicParsed:   env("QUEUE_TOPIC_PARSED", "file.parsed"),
		QueueTopicDLQ:      env("QUEUE_TOPIC_DLQ", "task.dlq"),
		QueueTopicConnectorSync: env(
			"QUEUE_TOPIC_CONNECTOR_SYNC", "connector.sync",
		),

		ParseMaxAttempts:  envInt("PARSE_MAX_ATTEMPTS", 3),
		ParsePollInterval: envDuration("PARSE_POLL_INTERVAL", 2*time.Second),

		NL2SQLDatabaseURL: env("NL2SQL_DATABASE_URL", ""),
		NL2SQLMaxRows:     envInt("NL2SQL_MAX_ROWS", 200),
		NL2SQLTimeout:     envDuration("NL2SQL_TIMEOUT", 5*time.Second),
		NL2SQLSchema:      env("NL2SQL_SCHEMA", ""),
		NL2SQLLLMBaseURL:  env("NL2SQL_LLM_BASE_URL", ""),
		NL2SQLLLMAPIKey:   env("NL2SQL_LLM_API_KEY", ""),
		NL2SQLModel:       env("NL2SQL_LLM_MODEL", "gpt-4o-mini"),

		WorkflowHTTPTimeout:      envDuration("WORKFLOW_HTTP_TIMEOUT", 20*time.Second),
		WorkflowHTTPAllowPrivate: envBool("WORKFLOW_HTTP_ALLOW_PRIVATE", allowPrivate),
		WorkflowHTTPAllowedHosts: csvList(env("WORKFLOW_HTTP_ALLOWED_HOSTS", "")),
		WorkflowLLMBaseURL:       env("WORKFLOW_LLM_BASE_URL", ""),
		WorkflowLLMAPIKey:        env("WORKFLOW_LLM_API_KEY", ""),
		WorkflowLLMModel:         env("WORKFLOW_LLM_MODEL", "gpt-4o-mini"),
		WorkflowLLMTimeout:       envDuration("WORKFLOW_LLM_TIMEOUT", 60*time.Second),

		MeteringDriver:          env("METERING_DRIVER", "memory"),
		QuotaMaxStorageBytes:    envInt64("QUOTA_MAX_STORAGE_BYTES", 10<<30),
		QuotaMaxFiles:           envInt64("QUOTA_MAX_FILES", 5000),
		QuotaMaxQueriesPerMonth: envInt64("QUOTA_MAX_QUERIES", 100000),

		LLMGatewayAddr:      env("LLM_GATEWAY_ADDR", ":8082"),
		LLMPrimaryBaseURL:   env("LLM_PRIMARY_BASE_URL", ""),
		LLMPrimaryAPIKey:    env("LLM_PRIMARY_API_KEY", ""),
		LLMPrimaryModel:     env("LLM_PRIMARY_MODEL", ""),
		LLMBackupBaseURL:    env("LLM_BACKUP_BASE_URL", ""),
		LLMBackupAPIKey:     env("LLM_BACKUP_API_KEY", ""),
		LLMBackupModel:      env("LLM_BACKUP_MODEL", ""),
		LLMDailyTokenLimit:  envInt64("LLM_DAILY_TOKEN_LIMIT", 0),
		LLMQuotaDriver:      env("LLM_QUOTA_DRIVER", "memory"),
		LLMBreakerThreshold: envInt("LLM_BREAKER_THRESHOLD", 3),
		LLMBreakerCooldown:  envDuration("LLM_BREAKER_COOLDOWN", 30*time.Second),
		LLMUpstreamTimeout:  envDuration("LLM_UPSTREAM_TIMEOUT", 120*time.Second),

		GuardrailMode:            env("GUARDRAIL_MODE", "observe"),
		GuardrailPolicyFile:      env("GUARDRAIL_POLICY_FILE", ""),
		GuardrailScanURL:         env("GUARDRAIL_SCAN_URL", ""),
		GuardrailServiceToken:    env("GUARDRAIL_SERVICE_TOKEN", ""),
		GuardrailDatabaseURL:     env("GUARDRAIL_DATABASE_URL", ""),
		GuardrailTimeout:         envDuration("GUARDRAIL_TIMEOUT", 1200*time.Millisecond),
		GuardrailFailMode:        env("GUARDRAIL_FAIL_MODE", "open"),
		GuardrailHoldbackChars:   envInt("GUARDRAIL_HOLDBACK_CHARS", 64),
		GuardrailMaxInputChars:   envInt("GUARDRAIL_MAX_INPUT_CHARS", 32768),
		GuardrailMaxSegmentChars: envInt("GUARDRAIL_MAX_SEGMENT_CHARS", 512),
	}
}

func env(key, def string) string {
	if v, ok := os.LookupEnv(key); ok && strings.TrimSpace(v) != "" {
		return v
	}
	return def
}

// csvList splits a comma-separated environment value, dropping blanks.
func csvList(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	out := make([]string, 0, 4)
	for _, item := range strings.Split(raw, ",") {
		if item = strings.TrimSpace(item); item != "" {
			out = append(out, item)
		}
	}
	return out
}

// objectStoreHosts returns the allowlisted hosts for presigned upload URLs. An
// explicit comma-separated list wins; otherwise the ObjectStoreBase host is used.
func objectStoreHosts(csv, base string) []string {
	if strings.TrimSpace(csv) != "" {
		var out []string
		for _, h := range strings.Split(csv, ",") {
			if h = strings.TrimSpace(h); h != "" {
				out = append(out, h)
			}
		}
		if len(out) > 0 {
			return out
		}
	}
	if u, err := url.Parse(base); err == nil && u.Host != "" {
		return []string{u.Host}
	}
	return nil
}

func envBool(key string, def bool) bool {
	v, ok := os.LookupEnv(key)
	if !ok {
		return def
	}
	b, err := strconv.ParseBool(v)
	if err != nil {
		return def
	}
	return b
}

func envInt(key string, def int) int {
	v, ok := os.LookupEnv(key)
	if !ok {
		return def
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return def
	}
	return n
}

func envInt64(key string, def int64) int64 {
	v, ok := os.LookupEnv(key)
	if !ok {
		return def
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil {
		return def
	}
	return n
}

func envDuration(key string, def time.Duration) time.Duration {
	v, ok := os.LookupEnv(key)
	if !ok {
		return def
	}
	d, err := time.ParseDuration(v)
	if err != nil {
		return def
	}
	return d
}
