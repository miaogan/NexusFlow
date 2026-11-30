package connector

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"time"

	"github.com/nexusflow/nexusflow/backend/internal/queue"
)

// SyncMessage is the connector.sync job payload exchanged over the queue.
type SyncMessage struct {
	TenantID    string `json:"tenant_id"`
	ConnectorID string `json:"connector_id"`
}

// EncodeSyncMessage validates and serializes a sync job.
func EncodeSyncMessage(tenantID, connectorID string) ([]byte, error) {
	if tenantID == "" || connectorID == "" {
		return nil, fmt.Errorf("connector sync: tenant_id and connector_id are required")
	}
	return json.Marshal(SyncMessage{TenantID: tenantID, ConnectorID: connectorID})
}

// DecodeSyncMessage parses a queue payload into a sync job.
func DecodeSyncMessage(payload []byte) (SyncMessage, error) {
	var msg SyncMessage
	if err := json.Unmarshal(payload, &msg); err != nil {
		return SyncMessage{}, fmt.Errorf("connector sync: decode payload: %w", err)
	}
	if msg.TenantID == "" || msg.ConnectorID == "" {
		return SyncMessage{}, fmt.Errorf("connector sync: tenant_id and connector_id are required")
	}
	return msg, nil
}

// EnqueueSync publishes a sync job so processing-worker performs the pull.
func EnqueueSync(
	ctx context.Context,
	publisher queue.Publisher,
	topic, tenantID, connectorID string,
) error {
	if publisher == nil {
		return fmt.Errorf("connector sync: queue publisher is not configured")
	}
	payload, err := EncodeSyncMessage(tenantID, connectorID)
	if err != nil {
		return err
	}
	return publisher.Publish(ctx, queue.Message{
		Topic:   topic,
		Key:     connectorID,
		Payload: payload,
		Headers: map[string]string{"tenant_id": tenantID},
	})
}

// SyncHandler consumes connector.sync jobs in processing-worker.
func SyncHandler(
	svc *Service, timeout time.Duration, logger *slog.Logger,
) queue.Handler {
	if logger == nil {
		logger = slog.Default()
	}
	return func(ctx context.Context, msg queue.Message) error {
		job, err := DecodeSyncMessage(msg.Payload)
		if err != nil {
			logger.Warn("connector sync job invalid", "error", err)
			return err
		}
		if timeout > 0 {
			var cancel context.CancelFunc
			ctx, cancel = context.WithTimeout(ctx, timeout)
			defer cancel()
		}
		result, err := svc.Sync(ctx, job.TenantID, job.ConnectorID)
		if err != nil {
			logger.Warn("connector sync job failed",
				"connector", job.ConnectorID, "error", err)
			return err
		}
		logger.Info("connector sync job finished", "connector", job.ConnectorID,
			"created", result.Created, "skipped", result.Skipped, "failed", result.Failed)
		return nil
	}
}

// HandlerOption configures the connector HTTP handler.
type HandlerOption func(*handlerOptions)

type handlerOptions struct {
	publisher queue.Publisher
	topic     string
}

// WithSyncQueue makes POST /v1/connectors/{id}/sync enqueue a job instead of
// running the pull inline, so the API returns immediately.
func WithSyncQueue(publisher queue.Publisher, topic string) HandlerOption {
	return func(opts *handlerOptions) {
		opts.publisher = publisher
		opts.topic = topic
	}
}
