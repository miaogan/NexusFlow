package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/nexusflow/nexusflow/backend/internal/tenant"
)

// workflowChatTimeout bounds how long a bound chat workflow may delay a turn.
const workflowChatTimeout = 8 * time.Second

// workflowContextBudget caps the injected context so the RAG request stays
// inside the hub's system_prompt limit.
const workflowContextBudget = 3000

// boundWorkflowRun is the subset of the engine's bindings/run response the
// gateway needs to build prompt context.
type boundWorkflowRun struct {
	Run struct {
		RunID   string `json:"run_id"`
		Status  string `json:"status"`
		Results []struct {
			NodeID string         `json:"node_id"`
			Output map[string]any `json:"output"`
			Error  string         `json:"error"`
		} `json:"results"`
		Output map[string]any `json:"output"`
	} `json:"run"`
	Definition struct {
		ID      string `json:"id"`
		Name    string `json:"name"`
		Version int    `json:"version"`
	} `json:"definition"`
}

// augmentChatWithWorkflow injects context computed by the knowledge base's
// bound chat workflow into system_prompt. It fails open: any missing binding,
// engine error or empty output leaves the request untouched.
func (g *Gateway) augmentChatWithWorkflow(c *gin.Context, body []byte) []byte {
	if g.workflow == nil {
		return body
	}
	var req struct {
		Message string `json:"message"`
		KBID    string `json:"kb_id"`
	}
	if err := json.Unmarshal(body, &req); err != nil || strings.TrimSpace(req.Message) == "" {
		return body
	}
	kbID := strings.TrimSpace(req.KBID)
	if kbID == "" {
		kbID = "default"
	}
	text := g.chatWorkflowContext(c, kbID, req.Message)
	if text == "" {
		return body
	}

	var payload map[string]any
	if err := json.Unmarshal(body, &payload); err != nil {
		return body
	}
	existing, _ := payload["system_prompt"].(string)
	payload["system_prompt"] = mergeSystemPrompt(existing, text)
	merged, err := json.Marshal(payload)
	if err != nil {
		return body
	}
	return merged
}

// chatWorkflowContext runs the bound chat workflow and formats its output.
func (g *Gateway) chatWorkflowContext(c *gin.Context, kbID, query string) string {
	run, ok := g.runBoundWorkflow(c, "chat", kbID, map[string]any{
		"query": query,
		"kb_id": kbID,
	})
	if !ok {
		return ""
	}
	return formatWorkflowContext(run)
}

// runBoundWorkflow calls the engine's runtime binding hook. A 204 (no binding)
// and any transport/engine failure are reported as ok=false.
func (g *Gateway) runBoundWorkflow(
	c *gin.Context, purpose, kbID string, input map[string]any,
) (*boundWorkflowRun, bool) {
	if g.workflow == nil {
		return nil, false
	}
	payload, err := json.Marshal(map[string]any{
		"kb_id": kbID, "purpose": purpose, "input": input,
	})
	if err != nil {
		return nil, false
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), workflowChatTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(
		ctx, http.MethodPost, g.workflow.baseURL+"/v1/workflows/bindings/run",
		bytes.NewReader(payload),
	)
	if err != nil {
		return nil, false
	}
	req.Header.Set("Content-Type", "application/json")
	if g.workflow.serviceToken != "" {
		req.Header.Set("x-service-token", g.workflow.serviceToken)
	}
	principal, _ := tenant.From(c.Request.Context())
	if principal.TenantID != "" {
		req.Header.Set("x-tenant-id", principal.TenantID)
	}
	if principal.UserID != "" {
		req.Header.Set("x-user-id", principal.UserID)
	}
	if trace := c.GetHeader("x-trace-id"); trace != "" {
		req.Header.Set("x-trace-id", trace)
	}

	resp, err := g.workflow.client.Do(req)
	if err != nil {
		g.logger.Warn("bound workflow run failed", "purpose", purpose, "kb", kbID, "error", err)
		return nil, false
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNoContent {
		return nil, false
	}
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusAccepted {
		g.logger.Warn("bound workflow rejected", "purpose", purpose, "kb", kbID,
			"status", resp.StatusCode, "body", string(raw))
		return nil, false
	}
	var out boundWorkflowRun
	if err := json.Unmarshal(raw, &out); err != nil {
		g.logger.Warn("bound workflow response invalid", "error", err)
		return nil, false
	}
	if out.Run.Status == "WAITING_APPROVAL" || out.Run.Status == "REJECTED" {
		// Chat must never silently wait on an approval gate.
		return nil, false
	}
	return &out, true
}

// formatWorkflowContext renders chunks and textual node outputs under a small
// character budget. Chunk citations keep their chunk_id for traceability.
func formatWorkflowContext(run *boundWorkflowRun) string {
	if run == nil {
		return ""
	}
	var parts []string
	seen := make(map[string]bool)
	appendText := func(text string) {
		text = strings.TrimSpace(text)
		if text == "" || seen[text] {
			return
		}
		seen[text] = true
		parts = append(parts, text)
	}

	chunks := 0
	for _, result := range run.Run.Results {
		if result.Error != "" {
			continue
		}
		if list, ok := result.Output["chunks"].([]any); ok {
			for _, item := range list {
				if chunks >= 8 {
					break
				}
				chunk, ok := item.(map[string]any)
				if !ok {
					continue
				}
				content := strings.TrimSpace(stringValue(chunk["content"]))
				if content == "" {
					continue
				}
				id := stringValue(chunk["chunk_id"])
				label := ""
				if meta, ok := chunk["meta"].(map[string]any); ok {
					label = stringValue(meta["file_name"])
				}
				line := fmt.Sprintf("- [%s] %s", shortID(id), truncateRunes(content, 500))
				if label != "" {
					line = fmt.Sprintf("- [%s] (%s) %s", shortID(id), label, truncateRunes(content, 500))
				}
				appendText(line)
				chunks++
			}
		}
		for _, key := range []string{"context", "answer", "summary", "text"} {
			appendText(stringValue(result.Output[key]))
		}
	}
	for _, key := range []string{"context", "answer", "summary", "text"} {
		appendText(stringValue(run.Run.Output[key]))
	}
	if len(parts) == 0 {
		return ""
	}

	header := "【工作流预计算上下文】"
	if run.Definition.Name != "" {
		header = fmt.Sprintf("【工作流预计算上下文 · %s v%d】", run.Definition.Name, run.Definition.Version)
	}
	body := header + "\n" + strings.Join(parts, "\n")
	body += "\n以上内容由已绑定工作流预计算，可作为回答依据；引用角标仍来自常规检索。"
	return truncateRunes(body, workflowContextBudget)
}

// mergeSystemPrompt appends workflow context while keeping the hub's 8000
// character system_prompt limit.
func mergeSystemPrompt(existing, contextText string) string {
	contextText = strings.TrimSpace(contextText)
	if contextText == "" {
		return existing
	}
	merged := strings.TrimSpace(existing + "\n\n" + contextText)
	return truncateRunes(merged, 7000)
}

func stringValue(value any) string {
	switch typed := value.(type) {
	case string:
		return typed
	case fmt.Stringer:
		return typed.String()
	case nil:
		return ""
	default:
		return fmt.Sprint(typed)
	}
}

func shortID(id string) string {
	if len(id) <= 16 {
		return id
	}
	return id[:16]
}

func truncateRunes(text string, limit int) string {
	runes := []rune(text)
	if len(runes) <= limit {
		return text
	}
	return string(runes[:limit]) + "…"
}
