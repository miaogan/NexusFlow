package main

import (
	"context"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/nexusflow/nexusflow/backend/internal/config"
	"github.com/nexusflow/nexusflow/backend/internal/connector"
	"github.com/nexusflow/nexusflow/backend/internal/indexing"
	"github.com/nexusflow/nexusflow/backend/internal/ingestion"
	"github.com/nexusflow/nexusflow/backend/internal/mineru"
	"github.com/nexusflow/nexusflow/backend/internal/platform/broker"
	"github.com/nexusflow/nexusflow/backend/internal/platform/grpcserver"
	"github.com/nexusflow/nexusflow/backend/internal/platform/httpserver"
	"github.com/nexusflow/nexusflow/backend/internal/platform/log"
	"github.com/nexusflow/nexusflow/backend/internal/platform/metrics"
	"github.com/nexusflow/nexusflow/backend/internal/processing"
	"github.com/nexusflow/nexusflow/backend/internal/state"
	"github.com/nexusflow/nexusflow/backend/internal/store"
	"github.com/nexusflow/nexusflow/backend/internal/webhook"
	pb "github.com/nexusflow/nexusflow/backend/pb/vectorization/v1"
	"google.golang.org/grpc"
)

const mockMarkdown = `# 示例文档

## 1. 概述

NexusFlow 采用 Go 负责编排调度、Python LlamaIndex 负责切块与索引。

## 2. 检索

查询链路使用向量召回、BM25 与 LightRAG 三路召回，经 RRF 融合后做 Cross-Encoder 重排。
`

func main() {
	cfg := config.Load()
	logger := log.New("processing-worker")

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	st, err := state.NewStore(cfg.StateDriver, cfg.RedisAddr)
	if err != nil {
		logger.Error("init state store", "error", err)
		os.Exit(1)
	}

	b, err := broker.New(cfg.QueueDriver, cfg.QueueURL, logger)
	if err != nil {
		logger.Error("init broker", "error", err)
		os.Exit(1)
	}
	defer b.Close()

	var client mineru.Client
	if cfg.MinerUTarget == "" {
		logger.Warn("MINERU_TARGET is empty, using mock parser")
		client = &mineru.MockClient{Markdown: mockMarkdown}
	} else {
		httpClient := mineru.NewHTTPClient(cfg.MinerUTarget, cfg.ParsePollInterval, 60)
		httpClient.APIKey = cfg.MinerUAPIKey
		httpClient.Tier = cfg.MinerUTier
		httpClient.ObjectDir = cfg.ObjectStoreDir
		httpClient.ObjectBase = cfg.ObjectStoreBase
		client = httpClient
	}

	objects, objErr := store.NewLocalObjectStore(cfg.ObjectStoreDir, cfg.ObjectStoreBase)
	if objErr != nil {
		logger.Warn("object store unavailable, parsed markdown will not be persisted", "error", objErr)
	}
	// Connector sync jobs arrive on connector.sync. The worker owns the pull so
	// the ingestion HTTP API can return immediately; RegisterContent reuses the
	// normal ingestion task pipeline.
	if objErr == nil {
		connStore := connector.NewStore(ctx, cfg.ConnectorDriver,
			cfg.ConnectorDatabaseURL, connector.NewCipher(cfg.ConnectorEncryptionKey))
		if closer, ok := connStore.(interface{ Close() error }); ok {
			defer func() { _ = closer.Close() }()
		}
		registrar := ingestion.NewService(objects, st, b, logger,
			cfg.ObjectStoreBase, cfg.QueueTopicUploaded)
		connSvc := connector.NewService(connStore, registrar, logger,
			connector.WebSource{}, connector.S3Source{}, connector.DBSource{})
		b.Subscribe(cfg.QueueTopicConnectorSync,
			connector.SyncHandler(connSvc, cfg.ConnectorSyncTimeout, logger))
		logger.Info("connector sync consumer started", "topic", cfg.QueueTopicConnectorSync)
	} else {
		logger.Warn("connector sync consumer disabled: object store unavailable")
	}
	workerOpts := []processing.WorkerOption{}
	if objErr == nil {
		workerOpts = append(workerOpts, processing.WithObjectStore(objects))
	}
	publisher := webhook.NewHTTPPublisher(cfg.GatewayURL, cfg.WebhookEventsToken, logger)
	if publisher != nil {
		workerOpts = append(workerOpts, processing.WithEventPublisher(publisher))
	}
	worker := processing.NewWorker(
		client, st, b, logger,
		cfg.ParsePollInterval, 60, cfg.ParseMaxAttempts,
		cfg.QueueTopicParsed, cfg.QueueTopicDLQ, "processing-worker",
		workerOpts...,
	)
	b.Subscribe(cfg.QueueTopicUploaded, worker.Handle)

	// Production indexing: parsed Markdown is written to the real vector store
	// through the LlamaIndex service (chunk + embed + Qdrant upsert).
	var idxr *indexing.Indexer
	if cfg.LlamaIndexURL != "" {
		idxOpts := []indexing.Option{}
		if publisher != nil {
			idxOpts = append(idxOpts, indexing.WithEventPublisher(publisher))
		}

		idxr = indexing.New(indexing.NewLlamaIndexIndexer(cfg.LlamaIndexURL, 0), st, logger, idxOpts...)
		b.Subscribe(cfg.QueueTopicParsed, idxr.Handle)
		logger.Info("llamaindex indexing enabled", "url", cfg.LlamaIndexURL)
	} else {
		logger.Warn("LLAMAINDEX_URL is empty, parsed documents will not be indexed")
	}

	// Workflow-driven uploads call these endpoints instead of the queue.
	if cfg.ProcessingHTTPAddr != "" {
		pipeline := processing.NewPipelineAPI(worker, idxr, st, objects, cfg.WorkflowServiceToken)
		srv := &http.Server{
			Addr:              cfg.ProcessingHTTPAddr,
			Handler:           pipeline.Handler(),
			ReadHeaderTimeout: 5 * time.Second,
		}
		go func() {
			if err := httpserver.Serve(ctx, srv, logger); err != nil {
				logger.Warn("pipeline http server stopped", "error", err)
			}
		}()
	}

	parseSvc := processing.NewParseService(client, st, logger)

	go func() {
		if err := metrics.Serve(ctx, cfg.MetricsAddr, logger); err != nil {
			logger.Warn("metrics server stopped", "error", err)
		}
	}()

	err = grpcserver.Serve(ctx, cfg.ProcessingGRPCAddr, func(s *grpc.Server) {
		pb.RegisterProcessingServiceServer(s, parseSvc)
	}, logger)
	if err != nil {
		logger.Error("processing worker stopped", "error", err)
		os.Exit(1)
	}
}
