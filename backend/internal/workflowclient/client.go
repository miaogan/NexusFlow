// Package workflowclient calls the workflow engine's runtime binding hook.
// It is used by background services (indexing) that do not sit behind the
// gateway but still need tenant-scoped workflow execution.
package workflowclient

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

// Client calls POST /v1/workflows/bindings/run on the engine.
type Client struct {
	baseURL      string
	serviceToken string
	http         *http.Client
}

// New returns nil when no engine URL is configured, disabling the hook.
func New(baseURL, serviceToken string) *Client {
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if baseURL == "" {
		return nil
	}
	return &Client{
		baseURL:      baseURL,
		serviceToken: serviceToken,
		http:         &http.Client{Timeout: 30 * time.Second},
	}
}

// RunBound executes the workflow bound to (kbID, purpose). It returns
// bound=false when the knowledge base has no binding (HTTP 204).
func (c *Client) RunBound(
	ctx context.Context,
	tenantID, userID, kbID, purpose string,
	input map[string]any,
) (runID string, bound bool, err error) {
	if c == nil {
		return "", false, nil
	}
	payload, err := json.Marshal(map[string]any{
		"kb_id": kbID, "purpose": purpose, "input": input,
	})
	if err != nil {
		return "", false, err
	}
	req, err := http.NewRequestWithContext(
		ctx, http.MethodPost, c.baseURL+"/v1/workflows/bindings/run",
		bytes.NewReader(payload),
	)
	if err != nil {
		return "", false, err
	}
	req.Header.Set("Content-Type", "application/json")
	if c.serviceToken != "" {
		req.Header.Set("x-service-token", c.serviceToken)
	}
	if tenantID != "" {
		req.Header.Set("x-tenant-id", tenantID)
	}
	if userID != "" {
		req.Header.Set("x-user-id", userID)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return "", false, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNoContent {
		return "", false, nil
	}
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", false, fmt.Errorf("bindings/run returned %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	var out struct {
		Run struct {
			RunID string `json:"run_id"`
		} `json:"run"`
	}
	_ = json.Unmarshal(raw, &out)
	return out.Run.RunID, true, nil
}
