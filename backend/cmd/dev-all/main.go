package main

import (
	"context"
	"io"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/nexusflow/nexusflow/backend/internal/apikey"
	"github.com/nexusflow/nexusflow/backend/internal/config"
	"github.com/nexusflow/nexusflow/backend/internal/connector"
	"github.com/nexusflow/nexusflow/backend/internal/feedback"
	"github.com/nexusflow/nexusflow/backend/internal/gateway"
	"github.com/nexusflow/nexusflow/backend/internal/identity"
	"github.com/nexusflow/nexusflow/backend/internal/indexing"
	"github.com/nexusflow/nexusflow/backend/internal/ingestion"
	"github.com/nexusflow/nexusflow/backend/internal/metering"
	"github.com/nexusflow/nexusflow/backend/internal/mineru"
	"github.com/nexusflow/nexusflow/backend/internal/platform/grpcserver"
	"github.com/nexusflow/nexusflow/backend/internal/platform/httpserver"
	"github.com/nexusflow/nexusflow/backend/internal/platform/log"
	"github.com/nexusflow/nexusflow/backend/internal/platform/tracing"
	"github.com/nexusflow/nexusflow/backend/internal/processing"
	"github.com/nexusflow/nexusflow/backend/internal/query"
	"github.com/nexusflow/nexusflow/backend/internal/queue"
	"github.com/nexusflow/nexusflow/backend/internal/revocation"
	"github.com/nexusflow/nexusflow/backend/internal/sandbox"
	"github.com/nexusflow/nexusflow/backend/internal/state"
	"github.com/nexusflow/nexusflow/backend/internal/store"
	"github.com/nexusflow/nexusflow/backend/internal/webhook"
	"github.com/nexusflow/nexusflow/backend/internal/workflow"
	pb "github.com/nexusflow/nexusflow/backend/pb/vectorization/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
)

const mockMarkdown = `# 示例文档

## 1. 概述

NexusFlow 采用 Go 负责编排调度、Python LlamaIndex 负责语义切块与索引构建。

## 2. 检索

查询链路使用向量召回、BM25 与 LightRAG 三路召回，经 RRF 融合后由 Cross-Encoder 精排。

## 3. 沙箱

自定义代码节点通过 OpenSandbox 执行，具备强隔离、强制 TTL、出口白名单与凭据不落盘。
`

// dev-all runs every service in a single process with an in-memory broker,
// which makes the whole pipeline demoable with `go run ./cmd/dev-all`.
func main() {
	cfg := config.Load()
	logger := log.New("dev-all")

	tracer := tracing.NewFromEnv(logger)
	defer func() { _ = tracer.Shutdown(context.Background()) }()

	feedbackStore, err := feedback.NewStore(cfg.FeedbackDriver, cfg.FeedbackDatabaseURL)
	if err != nil {
		logger.Error("init feedback store", "error", err)
		os.Exit(1)
	}
	defer feedbackStore.Close()

	apiKeyStore, err := apikey.NewStore(cfg.APIKeyDriver, cfg.APIKeyDatabaseURL)
	if err != nil {
		logger.Error("init api key store", "error", err)
		os.Exit(1)
	}
	defer apiKeyStore.Close()

	webhookStore, err := webhook.NewStore(cfg.WebhookDriver, cfg.WebhookDatabaseURL)
	if err != nil {
		logger.Error("init webhook store", "error", err)
		os.Exit(1)
	}
	defer webhookStore.Close()
	webhooks := webhook.NewDispatcher(
		webhookStore,
		connector.NewCipher(cfg.WebhookEncryptionKey),
		logger,
		cfg.WebhookMaxAttempts,
		cfg.WebhookRetryBase,
		webhook.TargetPolicy{
			AllowPrivate:  cfg.WebhookAllowPrivate,
			HostAllowlist: cfg.WebhookAllowedHosts,
		},
	)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	st, err := state.NewStore("memory", "")
	if err != nil {
		logger.Error("init state store", "error", err)
		os.Exit(1)
	}

	objects, err := store.NewLocalObjectStore(cfg.ObjectStoreDir, cfg.ObjectStoreBase)
	if err != nil {
		logger.Error("init object store", "error", err)
		os.Exit(1)
	}

	bus := queue.NewMemoryBus()
	bus.SetErrorHandler(func(topic string, err error) {
		logger.Error("queue handler failed", "topic", topic, "error", err)
	})
	client := &mineru.MockClient{
		Markdown: mockMarkdown,
		ReadFile: func(fileURL, fileType string) (string, error) {
			// Index uploaded text-like files verbatim so demos search real content.
			key := strings.TrimPrefix(fileURL, cfg.ObjectStoreBase+"/")
			rc, err := objects.Get(context.Background(), key)
			if err != nil {
				return "", err
			}
			defer rc.Close()
			raw, err := io.ReadAll(rc)
			if err != nil {
				return "", err
			}
			switch fileType {
			case "txt", "md", "markdown", "text", "csv", "json", "log":
				return string(raw), nil
			}
			return "", nil // unsupported type → fall back to mock markdown
		},
	}

	worker := processing.NewWorker(
		client, st, bus, logger,
		cfg.ParsePollInterval, 10, cfg.ParseMaxAttempts,
		cfg.QueueTopicParsed, cfg.QueueTopicDLQ, "dev-all",
		processing.WithObjectStore(objects),
		processing.WithEventPublisher(webhooks),
	)
	bus.Subscribe(cfg.QueueTopicUploaded, worker.Handle)

	citations := []query.Chunk{
		{ID: "doc-1", Content: "NexusFlow 采用 Go 负责编排调度、Python LlamaIndex 负责语义切块与索引构建。", Meta: map[string]string{"tenant_id": "default", "kb_id": identity.DefaultKnowledgeBaseID, "source": "architecture"}},
		{ID: "doc-2", Content: "查询链路使用向量召回、BM25 与 LightRAG 三路召回，经 RRF 融合后由 Cross-Encoder 精排。", Meta: map[string]string{"tenant_id": "default", "kb_id": identity.DefaultKnowledgeBaseID, "source": "retrieval"}},
		{ID: "doc-3", Content: "自定义代码节点通过 OpenSandbox 执行，具备强隔离、强制 TTL、出口白名单与凭据不落盘。", Meta: map[string]string{"tenant_id": "default", "kb_id": identity.DefaultKnowledgeBaseID, "source": "sandbox"}},
	}
	engine := query.NewEngine(logger, nil,
		query.WithTracer(tracer),
		query.WithFeedbackPenalty(query.NewFeedbackPenalty(feedback.NewNegativeCounter(feedbackStore))),
	)
	docStore := engine.Store()
	docStore.Add("seed", citations) // demo corpus; real uploads are indexed below
	engine.Register(query.NewMemoryRetriever("vector", docStore))
	engine.Register(query.NewMemoryRetriever("bm25", docStore))

	// Indexer turns parsed markdown into searchable chunks and advances the
	// task from PARSED through CHUNKED/EMBEDDED/INDEXED to COMPLETED.
	idxr := indexing.New(engine, st, logger, indexing.WithEventPublisher(webhooks))
	bus.Subscribe(cfg.QueueTopicParsed, idxr.Handle)

	ingestOpts := []ingestion.Option{ingestion.WithParsedTopic(cfg.QueueTopicParsed)}
	if cfg.LlamaIndexURL != "" {
		ingestOpts = append(ingestOpts, ingestion.WithIndexCleaner(indexing.NewLlamaIndexIndexer(cfg.LlamaIndexURL, 0)))
	}
	ingestSvc := ingestion.NewService(objects, st, bus, logger, cfg.ObjectStoreBase, cfg.QueueTopicUploaded, ingestOpts...)
	parseSvc := processing.NewParseService(client, st, logger)
	sandboxSvc := sandbox.NewGRPCService(sandbox.NewService(sandbox.NewLocalBackend(cfg.SandboxWorkDir), logger))
	querySvc := query.NewGRPCService(engine)

	identityStore := identity.NewMemoryStore()
	if err := identityStore.Seed(identity.SeedOptions{
		TenantID:      cfg.SeedTenantID,
		AdminUsername: cfg.SeedAdminUsername,
		AdminPassword: cfg.SeedAdminPassword,
	}); err != nil {
		logger.Error("seed identity store", "error", err)
		os.Exit(1)
	}
	blacklist, err := revocation.New(cfg.TokenBlacklistDriver, cfg.RedisAddr)
	if err != nil {
		logger.Warn("token blacklist backend unavailable, falling back to memory", "error", err)
	}
	defer blacklist.Close()
	meterStore, err := metering.NewStore(cfg.MeteringDriver, cfg.RedisAddr)
	if err != nil {
		logger.Warn("metering backend unavailable, falling back to memory", "error", err)
		meterStore = metering.NewMemoryStore()
	}
	authSvc := identity.NewAuthService(identityStore, identity.AuthConfig{
		Secret:            cfg.JWTSecret,
		AccessTTL:         cfg.AccessTokenTTL,
		RefreshTTL:        cfg.RefreshTokenTTL,
		AllowSelfRegister: cfg.AllowSelfRegister,
	}, identity.WithRevocationList(blacklist))
	userSvc := identity.NewUserService(identityStore)
	knowledgeBaseSvc := identity.NewKnowledgeBaseService(identityStore)

	wfRegistry := workflow.NewRegistry()
	wfRegistry.Register(workflow.NoopNode{})
	wfRegistry.Register(workflow.SetNode{})
	// Ingest/parse/index execute through the processing pipeline when its HTTP
	// target is configured; otherwise they stay declarative.
	if cfg.ProcessingTarget != "" {
		pipeline := workflow.NewPipelineClient(cfg.ProcessingTarget, cfg.WorkflowServiceToken, 15*time.Minute)
		for _, stage := range []string{"ingest", "parse", "index"} {
			wfRegistry.Register(workflow.NewPipelineNode(stage, pipeline))
		}
	} else {
		for _, stage := range []string{"ingest", "parse", "index"} {
			wfRegistry.Register(workflow.StageNode{Name: stage})
		}
	}
	nl2sqlOpts := []workflow.NL2SQLOption{
		workflow.WithNL2SQLMaxRows(cfg.NL2SQLMaxRows),
		workflow.WithNL2SQLTimeout(cfg.NL2SQLTimeout),
	}
	if cfg.NL2SQLLLMBaseURL != "" && cfg.NL2SQLLLMAPIKey != "" {
		nl2sqlOpts = append(nl2sqlOpts, workflow.WithNL2SQLGenerator(
			workflow.NewHTTPNL2SQLGenerator(
				cfg.NL2SQLLLMBaseURL, cfg.NL2SQLLLMAPIKey, cfg.NL2SQLModel, cfg.NL2SQLSchema, 0,
			),
		))
	}
	if cfg.NL2SQLDatabaseURL != "" {
		db, dbErr := workflow.OpenNL2SQLDB(ctx, cfg.NL2SQLDatabaseURL)
		if dbErr != nil {
			logger.Warn("nl2sql database unavailable, node registered without a database", "error", dbErr)
		} else {
			go func() {
				<-ctx.Done()
				_ = db.Close()
			}()
			nl2sqlOpts = append(nl2sqlOpts, workflow.WithNL2SQLDB(db))
		}
	}
	wfRegistry.Register(workflow.NewNL2SQLNode(nl2sqlOpts...))
	// Generic integration nodes: HTTP request (with SSRF guard) and LLM prompt
	// templates.
	wfRegistry.Register(workflow.NewHTTPNode(cfg.WorkflowHTTPTimeout, webhook.TargetPolicy{
		AllowPrivate:  cfg.WorkflowHTTPAllowPrivate,
		HostAllowlist: cfg.WorkflowHTTPAllowedHosts,
	}))
	wfRegistry.Register(workflow.NewLLMNode(
		cfg.WorkflowLLMBaseURL, cfg.WorkflowLLMAPIKey, cfg.WorkflowLLMModel, cfg.WorkflowLLMTimeout,
	))
	if cfg.WorkflowAgentNode {
		wfRegistry.Register(workflow.NewAgentNode(cfg.AgentHubURL, cfg.AgentHubToken, cfg.AgentHubTimeout))
	}
	if cfg.WorkflowHITL {
		wfRegistry.Register(workflow.HumanApprovalNode{})
	}
	// Control flow: condition branches and bounded concurrent loops.
	wfRegistry.Register(workflow.ConditionNode{})
	wfRegistry.Register(workflow.NewLoopNode(wfRegistry, logger))
	wfEngine := workflow.NewEngine(wfRegistry, logger).
		WithEventPublisher(webhooks).
		WithEventSink(workflow.NewWebhookSink(webhooks))
	wfRunStore, closeRunStore := workflow.NewRunStore(
		ctx, cfg.WorkflowRunStoreDriver, cfg.WorkflowRunDatabaseURL,
	)
	defer closeRunStore()

	errCh := make(chan error, 12)
	go func() {
		errCh <- grpcserver.Serve(ctx, cfg.IngestionGRPCAddr, func(s *grpc.Server) {
			pb.RegisterIngestionServiceServer(s, ingestSvc)
		}, logger)
	}()
	go func() {
		errCh <- grpcserver.Serve(ctx, cfg.ProcessingGRPCAddr, func(s *grpc.Server) {
			pb.RegisterProcessingServiceServer(s, parseSvc)
		}, logger)
	}()
	go func() {
		errCh <- grpcserver.Serve(ctx, cfg.SandboxGRPCAddr, func(s *grpc.Server) {
			pb.RegisterSandboxExecutionServiceServer(s, sandboxSvc)
		}, logger)
	}()
	go func() {
		errCh <- grpcserver.Serve(ctx, cfg.QueryGRPCAddr, func(s *grpc.Server) {
			pb.RegisterQueryServiceServer(s, querySvc)
		}, logger)
	}()
	go func() {
		errCh <- grpcserver.Serve(ctx, cfg.AuthGRPCAddr, func(s *grpc.Server) {
			pb.RegisterAuthServiceServer(s, authSvc)
		}, logger)
	}()
	go func() {
		errCh <- grpcserver.Serve(ctx, cfg.UserGRPCAddr, func(s *grpc.Server) {
			pb.RegisterUserServiceServer(s, userSvc)
			pb.RegisterKnowledgeBaseServiceServer(s, knowledgeBaseSvc)
		}, logger)
	}()

	ingestConn, err := grpc.NewClient(cfg.IngestionTarget, grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		logger.Error("connect ingestion", "error", err)
		os.Exit(1)
	}
	defer ingestConn.Close()
	queryConn, err := grpc.NewClient(cfg.QueryTarget, grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		logger.Error("connect query", "error", err)
		os.Exit(1)
	}
	defer queryConn.Close()

	sandboxConn, err := grpc.NewClient(cfg.SandboxTarget, grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		logger.Error("connect sandbox", "error", err)
		os.Exit(1)
	}
	defer sandboxConn.Close()

	// Real DAG execution nodes reuse the same service clients as the gateway.
	wfRegistry.Register(workflow.NewQueryStageNode(pb.NewQueryServiceClient(queryConn)))
	wfRegistry.Register(workflow.NewSandboxStageNode(pb.NewSandboxExecutionServiceClient(sandboxConn)))

	authConn, err := grpc.NewClient(cfg.AuthTarget, grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		logger.Error("connect auth", "error", err)
		os.Exit(1)
	}
	defer authConn.Close()
	userConn, err := grpc.NewClient(cfg.UserTarget, grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		logger.Error("connect user", "error", err)
		os.Exit(1)
	}
	defer userConn.Close()

	gw := gateway.New(
		pb.NewIngestionServiceClient(ingestConn),
		pb.NewQueryServiceClient(queryConn),
		pb.NewSandboxExecutionServiceClient(sandboxConn),
		objects,
		logger, cfg.JWTSecret, cfg.AllowAnonymous,
		gateway.WithTracer(tracer),
		gateway.WithAllowedUploadHosts(cfg.ObjectStoreAllowedHosts),
		gateway.WithIdentity(
			pb.NewAuthServiceClient(authConn),
			pb.NewUserServiceClient(userConn),
		),
		gateway.WithKnowledgeBases(pb.NewKnowledgeBaseServiceClient(userConn)),
		gateway.WithRAGAgent(cfg.RAGAgentURL, cfg.AgentHubToken),
		gateway.WithWorkflow(cfg.WorkflowTarget, cfg.WorkflowServiceToken),
		gateway.WithConnectors(cfg.ConnectorTarget),
		gateway.WithFeedbackStore(feedbackStore),
		gateway.WithAPIKeys(apiKeyStore),
		gateway.WithWebhooks(webhooks, cfg.WebhookEventsToken),
		gateway.WithMetering(meterStore, metering.Quota{
			MaxStorageBytes: cfg.QuotaMaxStorageBytes,
			MaxFiles:        cfg.QuotaMaxFiles,
			MaxQueries:      cfg.QuotaMaxQueriesPerMonth,
		}),
		gateway.WithTokenBlacklist(blacklist),
	)
	srv := &http.Server{
		Addr:              cfg.GatewayHTTPAddr,
		Handler:           gw.Router(),
		ReadHeaderTimeout: 5 * time.Second,
	}
	go func() {
		errCh <- httpserver.Serve(ctx, srv, logger)
	}()

	wfSrv := &http.Server{
		Addr: cfg.WorkflowHTTPAddr,
		Handler: workflow.NewHTTPHandler(
			wfEngine, wfRegistry,
			workflow.WithServiceToken(cfg.WorkflowServiceToken),
			workflow.WithRunStore(wfRunStore),
			workflow.WithDefinitionStore(workflow.DefinitionStoreFor(wfRunStore)),
		),
		ReadHeaderTimeout: 5 * time.Second,
	}
	go func() {
		errCh <- httpserver.Serve(ctx, wfSrv, logger)
	}()

	connCipher := connector.NewCipher(cfg.ConnectorEncryptionKey)
	if connCipher == nil {
		logger.Warn("CONNECTOR_ENCRYPTION_KEY is empty; connector configs are stored as plaintext")
	}
	connStore := connector.NewStore(ctx, cfg.ConnectorDriver, cfg.ConnectorDatabaseURL, connCipher)
	if closer, ok := connStore.(interface{ Close() error }); ok {
		defer func() { _ = closer.Close() }()
	}
	connSvc := connector.NewService(connStore, ingestSvc, logger,
		connector.WebSource{}, connector.S3Source{}, connector.DBSource{})
	bus.Subscribe(cfg.QueueTopicConnectorSync,
		connector.SyncHandler(connSvc, cfg.ConnectorSyncTimeout, logger))
	if cfg.ConnectorSchedulerEnabled {
		scheduler := connector.NewScheduler(connSvc, logger,
			cfg.ConnectorSchedulerInterval, cfg.ConnectorSyncTimeout,
			connector.WithSchedulerQueue(bus, cfg.QueueTopicConnectorSync))
		go scheduler.Run(ctx)
		logger.Info("connector scheduler started", "interval", cfg.ConnectorSchedulerInterval,
			"topic", cfg.QueueTopicConnectorSync)
	}
	connSrv := &http.Server{
		Addr: cfg.IngestionHTTPAddr,
		Handler: connector.NewHandler(connSvc,
			connector.WithSyncQueue(bus, cfg.QueueTopicConnectorSync)),
		ReadHeaderTimeout: 5 * time.Second,
	}
	go func() {
		errCh <- httpserver.Serve(ctx, connSrv, logger)
	}()

	select {
	case err := <-errCh:
		if err != nil {
			logger.Error("service stopped", "error", err)
			stop()
		}
	case <-ctx.Done():
	}

	_ = bus.Close()
}
