package workflow

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// PipelineClient calls the processing-worker HTTP pipeline. It lets a DAG own
// parse/index instead of the default upload queue.
type PipelineClient struct {
	baseURL string
	token   string
	http    *http.Client
}

func NewPipelineClient(baseURL, token string, timeout time.Duration) *PipelineClient {
	if timeout <= 0 {
		timeout = 15 * time.Minute
	}
	return &PipelineClient{
		baseURL: strings.TrimRight(strings.TrimSpace(baseURL), "/"),
		token:   token,
		http:    &http.Client{Timeout: timeout},
	}
}

// run posts one pipeline stage. Missing task_id keeps the node declarative so
// manual试运行 of legacy templates still works.
func (c *PipelineClient) run(
	ctx context.Context, ec *ExecutionContext, stage string, config map[string]any,
) (map[string]any, error) {
	if c == nil || c.baseURL == "" {
		return declarativeStage(stage), nil
	}
	taskID := strings.TrimSpace(configString(config, "task_id"))
	if taskID == "" {
		taskID = strings.TrimSpace(contextString(ec, "task_id"))
	}
	if taskID == "" {
		return declarativeStage(stage), nil
	}
	body, err := json.Marshal(map[string]any{"task_id": taskID})
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(
		ctx, http.MethodPost, c.baseURL+"/internal/pipeline/"+stage, bytes.NewReader(body),
	)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if c.token != "" {
		req.Header.Set("x-service-token", c.token)
	}
	meta := ec.Meta()
	for header, value := range map[string]string{
		"x-tenant-id":  meta.TenantID,
		"x-user-id":    meta.UserID,
		"x-trace-id":   meta.TraceID,
		"x-request-id": meta.RequestID,
	} {
		if value != "" {
			req.Header.Set(header, value)
		}
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("pipeline %s: %w", stage, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("pipeline %s failed (%d): %s", stage, resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	out := map[string]any{}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("pipeline %s response: %w", stage, err)
	}
	out["stage"] = stage
	return out, nil
}

func (c *PipelineClient) Ingest(ctx context.Context, ec *ExecutionContext, config map[string]any) (map[string]any, error) {
	return c.run(ctx, ec, "ingest", config)
}

func (c *PipelineClient) Parse(ctx context.Context, ec *ExecutionContext, config map[string]any) (map[string]any, error) {
	return c.run(ctx, ec, "parse", config)
}

func (c *PipelineClient) Index(ctx context.Context, ec *ExecutionContext, config map[string]any) (map[string]any, error) {
	return c.run(ctx, ec, "index", config)
}

// PipelineNode replaces the declarative stage node when a processing target is
// configured. Without a task_id it behaves exactly like StageNode.
type PipelineNode struct {
	Stage  string
	Client *PipelineClient
}

func NewPipelineNode(stage string, client *PipelineClient) PipelineNode {
	return PipelineNode{Stage: stage, Client: client}
}

func (n PipelineNode) Type() string { return n.Stage }

func (n PipelineNode) Run(ctx context.Context, ec *ExecutionContext, config map[string]any) (map[string]any, error) {
	switch n.Stage {
	case "ingest":
		return n.Client.Ingest(ctx, ec, config)
	case "parse":
		return n.Client.Parse(ctx, ec, config)
	case "index":
		return n.Client.Index(ctx, ec, config)
	default:
		return declarativeStage(n.Stage), nil
	}
}
