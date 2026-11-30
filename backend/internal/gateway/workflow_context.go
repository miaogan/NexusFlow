package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/nexusflow/nexusflow/backend/internal/tenant"
)

// workflowChatTimeout bounds how long a selected chat workflow may delay a turn.
const workflowChatTimeout = 8 * time.Second

// workflowContextBudget caps the injected context so the RAG request stays
// inside the hub's system_prompt limit.
const workflowContextBudget = 3000

// workflowRunResponse is the subset of the engine's definition-run response the
// gateway needs to build prompt context.
type workflowRunResponse struct {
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

// augmentChatWithWorkflow injects context computed by the workflow selected
// for this conversation. It fails open on engine errors; a selected workflow
// that is not a published chat workflow is rejected with 400/409.
func (g *Gateway) augmentChatWithWorkflow(c *gin.Context, body []byte) ([]byte, bool) {
	if g.workflow == nil {
		return body, true
	}
	var req struct {
		Message        string `json:"message"`
		KBID           string `json:"kb_id"`
		ConversationID string `json:"conversation_id"`
		WorkflowID     string `json:"workflow_id"`
	}
	if err := json.Unmarshal(body, &req); err != nil || strings.TrimSpace(req.Message) == "" {
		return body, true
	}
	kbID := strings.TrimSpace(req.KBID)
	if kbID == "" {
		kbID = "default"
	}
	workflowID := strings.TrimSpace(req.WorkflowID)
	if workflowID == "" && strings.TrimSpace(req.ConversationID) == "" {
		// 新建会话且未选择工作流时，继承知识库默认问答工作流。
		if inherited := g.defaultChatWorkflowID(c, kbID); inherited != "" {
			workflowID = inherited
			var payload map[string]any
			if err := json.Unmarshal(body, &payload); err == nil {
				payload["workflow_id"] = inherited
				if merged, err := json.Marshal(payload); err == nil {
					body = merged
				}
			}
		}
	}
	if workflowID == "" {
		return body, true
	}
	text, err := g.chatWorkflowContext(c, workflowID, kbID, req.Message)
	if err != nil {
		writeWorkflowSelectionError(c, err)
		return nil, false
	}
	if text == "" {
		return body, true
	}

	var payload map[string]any
	if err := json.Unmarshal(body, &payload); err != nil {
		return body, true
	}
	existing, _ := payload["system_prompt"].(string)
	payload["system_prompt"] = mergeSystemPrompt(existing, text)
	merged, err := json.Marshal(payload)
	if err != nil {
		return body, true
	}
	return merged, true
}

// workflowSelectionError marks a workflow that cannot serve the current usage
// layer (wrong category or not published).
type workflowSelectionError struct {
	status int
	msg    string
}

func (e *workflowSelectionError) Error() string { return e.msg }

func writeWorkflowSelectionError(c *gin.Context, err error) {
	var selection *workflowSelectionError
	if errors.As(err, &selection) {
		c.JSON(selection.status, gin.H{"error": selection.msg})
		return
	}
	c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
}

// chatWorkflowContext validates and runs the selected chat workflow. An engine
// transport failure yields an empty context so chat stays available; a wrong
// category or unpublished definition is reported to the caller.
func (g *Gateway) chatWorkflowContext(c *gin.Context, workflowID, kbID, query string) (string, error) {
	principal, _ := tenant.From(c.Request.Context())
	// Only workflows authored for chat may drive a conversation turn.
	if def, ok := g.fetchWorkflowDefinition(
		c.Request.Context(), principal.TenantID, principal.UserID, workflowID,
	); ok {
		if def.Status != "published" {
			return "", &workflowSelectionError{http.StatusConflict, "conversation workflow must be published"}
		}
		if def.Category != "chat" {
			return "", &workflowSelectionError{http.StatusBadRequest, "conversation workflow must be a chat workflow"}
		}
	}
	run, ok := g.executeWorkflowDefinition(
		c.Request.Context(), workflowID, principal.TenantID, principal.UserID,
		c.GetHeader("x-trace-id"),
		map[string]any{"query": query, "kb_id": kbID},
		workflowChatTimeout,
	)
	if !ok {
		return "", nil
	}
	// Chat must never silently wait on an approval gate.
	if run.Run.Status == "WAITING_APPROVAL" || run.Run.Status == "REJECTED" {
		return "", nil
	}
	return formatWorkflowContext(run), nil
}

// executeWorkflowDefinition calls the engine's by-id run hook. A transport or
// engine failure is reported as ok=false so callers can fail open.
func (g *Gateway) executeWorkflowDefinition(
	ctx context.Context, workflowID, tenantID, userID, traceID string,
	input map[string]any, timeout time.Duration,
) (*workflowRunResponse, bool) {
	if g.workflow == nil || strings.TrimSpace(workflowID) == "" {
		return nil, false
	}
	payload, err := json.Marshal(map[string]any{"input": input})
	if err != nil {
		return nil, false
	}
	if timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}
	path := "/v1/workflows/definitions/" + url.PathEscape(workflowID) + "/run"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, g.workflow.baseURL+path, bytes.NewReader(payload))
	if err != nil {
		return nil, false
	}
	req.Header.Set("Content-Type", "application/json")
	if g.workflow.serviceToken != "" {
		req.Header.Set("x-service-token", g.workflow.serviceToken)
	}
	if tenantID != "" {
		req.Header.Set("x-tenant-id", tenantID)
	}
	if userID != "" {
		req.Header.Set("x-user-id", userID)
	}
	if traceID != "" {
		req.Header.Set("x-trace-id", traceID)
	}

	client := g.workflow.client
	if timeout > time.Minute && g.workflow.longClient != nil {
		client = g.workflow.longClient
	}
	resp, err := client.Do(req)
	if err != nil {
		g.logger.Warn("workflow definition run failed", "workflow", workflowID, "error", err)
		return nil, false
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusAccepted {
		g.logger.Warn("workflow definition rejected", "workflow", workflowID,
			"status", resp.StatusCode, "body", string(raw))
		return nil, false
	}
	var out workflowRunResponse
	if err := json.Unmarshal(raw, &out); err != nil {
		g.logger.Warn("workflow definition response invalid", "error", err)
		return nil, false
	}
	return &out, true
}

// workflowDefinitionSummary is the subset needed to validate an upload
// workflow before accepting the file.
type workflowDefinitionSummary struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Category string `json:"category"`
	Version  int    `json:"version"`
	Status   string `json:"status"`
	DAG      struct {
		Nodes []struct {
			ID   string `json:"id"`
			Type string `json:"type"`
		} `json:"nodes"`
		Edges []struct {
			From string `json:"from"`
			To   string `json:"to"`
		} `json:"edges"`
	} `json:"dag"`
}

// fetchWorkflowDefinition loads a tenant-scoped definition from the engine.
func (g *Gateway) fetchWorkflowDefinition(
	ctx context.Context, tenantID, userID, workflowID string,
) (*workflowDefinitionSummary, bool) {
	if g.workflow == nil || strings.TrimSpace(workflowID) == "" {
		return nil, false
	}
	path := "/v1/workflows/definitions/" + url.PathEscape(workflowID)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, g.workflow.baseURL+path, nil)
	if err != nil {
		return nil, false
	}
	if g.workflow.serviceToken != "" {
		req.Header.Set("x-service-token", g.workflow.serviceToken)
	}
	if tenantID != "" {
		req.Header.Set("x-tenant-id", tenantID)
	}
	if userID != "" {
		req.Header.Set("x-user-id", userID)
	}
	resp, err := g.workflow.client.Do(req)
	if err != nil {
		g.logger.Warn("fetch workflow definition failed", "workflow", workflowID, "error", err)
		return nil, false
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		return nil, false
	}
	var out struct {
		Definition workflowDefinitionSummary `json:"definition"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, false
	}
	return &out.Definition, true
}

// resolveIngestWorkflow rejects drafts and DAGs that cannot drive parse/index.
func (g *Gateway) resolveIngestWorkflow(
	c *gin.Context, workflowID string,
) (*workflowDefinitionSummary, bool) {
	principal, _ := tenant.From(c.Request.Context())
	def, ok := g.fetchWorkflowDefinition(
		c.Request.Context(), principal.TenantID, principal.UserID, workflowID,
	)
	if !ok {
		c.JSON(http.StatusBadRequest, gin.H{"error": "workflow not found"})
		return nil, false
	}
	if def.Status != "published" {
		c.JSON(http.StatusConflict, gin.H{"error": "workflow must be published before upload"})
		return nil, false
	}
	if def.Category != "ingest" {
		c.JSON(http.StatusBadRequest, gin.H{
			"error": "workflow used for upload must be an ingest workflow",
		})
		return nil, false
	}
	parseIDs := make([]string, 0, 1)
	indexIDs := make(map[string]bool, 1)
	for _, node := range def.DAG.Nodes {
		switch node.Type {
		case "parse":
			parseIDs = append(parseIDs, node.ID)
		case "index":
			indexIDs[node.ID] = true
		}
	}
	if len(parseIDs) == 0 || len(indexIDs) == 0 {
		c.JSON(http.StatusBadRequest, gin.H{
			"error": "workflow used for upload must contain parse and index nodes",
		})
		return nil, false
	}
	if !graphReachable(def, parseIDs, indexIDs) {
		c.JSON(http.StatusBadRequest, gin.H{
			"error": "workflow index node must run after the parse node",
		})
		return nil, false
	}
	return def, true
}

// graphReachable reports whether any index node is downstream of a parse node.
func graphReachable(def *workflowDefinitionSummary, from []string, targets map[string]bool) bool {
	adj := make(map[string][]string, len(def.DAG.Edges))
	for _, edge := range def.DAG.Edges {
		adj[edge.From] = append(adj[edge.From], edge.To)
	}
	seen := make(map[string]bool, len(def.DAG.Nodes))
	queue := append([]string(nil), from...)
	for len(queue) > 0 {
		id := queue[0]
		queue = queue[1:]
		if seen[id] {
			continue
		}
		seen[id] = true
		if targets[id] {
			return true
		}
		queue = append(queue, adj[id]...)
	}
	return false
}

// startIngestWorkflow runs the selected workflow asynchronously after upload.
// The processing pipeline marks the task FAILED if a stage fails.
func (g *Gateway) startIngestWorkflow(
	tenantID, userID, traceID, workflowID string, input map[string]any,
) {
	if g.workflow == nil || workflowID == "" {
		return
	}
	go func() {
		if _, ok := g.executeWorkflowDefinition(
			context.Background(), workflowID, tenantID, userID, traceID,
			input, 30*time.Minute,
		); !ok {
			g.logger.Warn("ingest workflow run failed", "workflow", workflowID,
				"task", input["task_id"], "tenant", tenantID)
		}
	}()
}

// formatWorkflowContext renders chunks, SubAgent data and textual node outputs
// under a small character budget. Chunk citations keep their chunk_id.
func formatWorkflowContext(run *workflowRunResponse) string {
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
		// SubAgent / agent node: keep the returned data so the model can reuse
		// results computed by the hub.
		if data, ok := result.Output["data"]; ok {
			if encoded, err := json.Marshal(data); err == nil {
				appendText("SubAgent " + stringValue(result.Output["agent"]) + " 返回：" + truncateRunes(string(encoded), 800))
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
	body += "\n以上内容由本次选择的工作流预计算，可作为回答依据；引用角标仍来自常规检索。"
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
