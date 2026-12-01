package gateway

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/nexusflow/nexusflow/backend/internal/tenant"
	"github.com/nexusflow/nexusflow/backend/internal/webhook"
	pb "github.com/nexusflow/nexusflow/backend/pb/vectorization/v1"
)

const maxWorkflowBodyBytes = 4 << 20 // 4 MiB

// workflowProxy relays DAG validate/run calls to the Go workflow engine. The
// gateway owns authentication and RBAC; the engine trusts only the shared
// service token attached here.
type workflowProxy struct {
	baseURL      string
	serviceToken string
	client       *http.Client
	// longClient covers workflow-driven parse/index runs that may take minutes.
	longClient *http.Client
}

func newWorkflowProxy(raw, serviceToken string) *workflowProxy {
	raw = strings.TrimRight(strings.TrimSpace(raw), "/")
	if raw == "" {
		return nil
	}
	return &workflowProxy{
		baseURL:      raw,
		serviceToken: serviceToken,
		client:       &http.Client{Timeout: 120 * time.Second},
		longClient:   &http.Client{Timeout: 30 * time.Minute},
	}
}

func (p *workflowProxy) do(
	c *gin.Context,
	method, path string,
	body []byte,
) (*http.Response, error) {
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(
		c.Request.Context(), method, p.baseURL+path, reader,
	)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if p.serviceToken != "" {
		req.Header.Set("x-service-token", p.serviceToken)
	}
	principal, _ := tenant.From(c.Request.Context())
	for header, value := range map[string]string{
		"x-tenant-id":  principal.TenantID,
		"x-user-id":    principal.UserID,
		"x-trace-id":   c.GetHeader("x-trace-id"),
		"x-request-id": c.GetHeader("x-request-id"),
	} {
		if value != "" {
			req.Header.Set(header, value)
		}
	}
	return p.client.Do(req)
}

func (g *Gateway) requireWorkflow(c *gin.Context) bool {
	if g.workflow == nil {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "workflow engine not configured (set WORKFLOW_TARGET)"})
		return false
	}
	return true
}

func (g *Gateway) workflowValidate(c *gin.Context) {
	g.proxyWorkflow(c, http.MethodPost, "/v1/workflows/validate")
}

func (g *Gateway) workflowRun(c *gin.Context) {
	g.proxyWorkflow(c, http.MethodPost, "/v1/workflows/run")
}

func (g *Gateway) workflowRuns(c *gin.Context) {
	path := "/v1/workflows/runs"
	if query := c.Request.URL.Query().Encode(); query != "" {
		path += "?" + query
	}
	g.proxyWorkflow(c, http.MethodGet, path)
}

// Saved workflow definitions share the same tenant headers as runs so the
// engine can scope each tenant's library.

func (g *Gateway) workflowDefinitions(c *gin.Context) {
	g.proxyWorkflow(c, http.MethodGet, "/v1/workflows/definitions")
}

func (g *Gateway) workflowDefinitionCreate(c *gin.Context) {
	g.proxyWorkflow(c, http.MethodPost, "/v1/workflows/definitions")
}

func (g *Gateway) workflowDefinitionDetail(c *gin.Context) {
	g.proxyWorkflow(
		c, http.MethodGet, "/v1/workflows/definitions/"+url.PathEscape(c.Param("id")),
	)
}

func (g *Gateway) workflowDefinitionUpdate(c *gin.Context) {
	g.proxyWorkflow(
		c, http.MethodPut, "/v1/workflows/definitions/"+url.PathEscape(c.Param("id")),
	)
}

// workflowDefinitionDelete removes a definition. Documents vectorized by that
// workflow are detected first: callers must opt into deleting them with
// purge_related=true, otherwise the request is rejected with their count.
func (g *Gateway) workflowDefinitionDelete(c *gin.Context) {
	id := c.Param("id")
	tasks, err := g.workflowRelatedTasks(c, id)
	if err != nil {
		c.JSON(http.StatusBadGateway, gin.H{"error": "inspect workflow usage: " + err.Error()})
		return
	}
	if len(tasks) > 0 {
		if c.Query("purge_related") != "true" {
			c.JSON(http.StatusConflict, gin.H{
				"error":                 fmt.Sprintf("workflow is used by %d processed document(s)", len(tasks)),
				"related_tasks":         len(tasks),
				"requires_confirmation": true,
			})
			return
		}
		principal, _ := tenant.From(c.Request.Context())
		if !tenant.HasPermission(principal, "task:write") {
			c.JSON(http.StatusForbidden, gin.H{"error": "forbidden: deleting related documents requires task:write"})
			return
		}
		ctx, _ := g.callerContext(c)
		failed := make([]string, 0)
		for _, task := range tasks {
			if _, derr := g.ingestion.DeleteTask(ctx, &pb.DeleteTaskRequest{
				TaskId: task.GetTaskId(), KbId: task.GetKbId(),
			}); derr != nil {
				failed = append(failed, task.GetTaskId())
			}
		}
		if len(failed) > 0 {
			c.JSON(http.StatusBadGateway, gin.H{
				"error": "failed to delete related documents", "failed_task_ids": failed,
			})
			return
		}
	}
	g.proxyWorkflow(
		c, http.MethodDelete, "/v1/workflows/definitions/"+url.PathEscape(id),
	)
}

// workflowRelatedTasks pages through the tenant's tasks and keeps those whose
// metadata records this workflow as their upload pipeline.
func (g *Gateway) workflowRelatedTasks(c *gin.Context, workflowID string) ([]*pb.TaskSummary, error) {
	if g.ingestion == nil || strings.TrimSpace(workflowID) == "" {
		return nil, nil
	}
	ctx, _ := g.callerContext(c)
	const pageSize = 200
	related := make([]*pb.TaskSummary, 0)
	for offset := 0; ; offset += pageSize {
		resp, err := g.ingestion.ListTasks(ctx, &pb.ListTasksRequest{
			Limit: pageSize, Offset: int32(offset),
		})
		if err != nil {
			return nil, err
		}
		for _, task := range resp.GetTasks() {
			if task.GetWorkflowId() == workflowID {
				related = append(related, task)
			}
		}
		if len(resp.GetTasks()) == 0 || offset+pageSize >= int(resp.GetTotal()) {
			break
		}
	}
	return related, nil
}

func (g *Gateway) workflowDefinitionPublish(c *gin.Context) {
	g.proxyWorkflow(
		c, http.MethodPost, "/v1/workflows/definitions/"+url.PathEscape(c.Param("id"))+"/publish",
	)
}

// workflowDefinitionRun exposes the engine's published-definition run endpoint
// so external callers can replay the same per-conversation / per-upload path.
func (g *Gateway) workflowDefinitionRun(c *gin.Context) {
	g.proxyWorkflow(
		c, http.MethodPost, "/v1/workflows/definitions/"+url.PathEscape(c.Param("id"))+"/run",
	)
}

func (g *Gateway) workflowDefinitionUnpublish(c *gin.Context) {
	g.proxyWorkflow(
		c, http.MethodPost, "/v1/workflows/definitions/"+url.PathEscape(c.Param("id"))+"/unpublish",
	)
}

func (g *Gateway) workflowDefinitionVersions(c *gin.Context) {
	g.proxyWorkflow(
		c, http.MethodGet, "/v1/workflows/definitions/"+url.PathEscape(c.Param("id"))+"/versions",
	)
}

func (g *Gateway) workflowDefinitionRollback(c *gin.Context) {
	g.proxyWorkflow(
		c, http.MethodPost, "/v1/workflows/definitions/"+url.PathEscape(c.Param("id"))+"/rollback",
	)
}

func (g *Gateway) workflowDefinitionDuplicate(c *gin.Context) {
	g.proxyWorkflow(
		c, http.MethodPost, "/v1/workflows/definitions/"+url.PathEscape(c.Param("id"))+"/duplicate",
	)
}

func (g *Gateway) workflowRunDetail(c *gin.Context) {
	g.proxyWorkflow(
		c, http.MethodGet, "/v1/workflows/runs/"+url.PathEscape(c.Param("id")),
	)
}

// workflowRunChildren lists the persisted loop sub-runs of a parent execution.
func (g *Gateway) workflowRunChildren(c *gin.Context) {
	path := "/v1/workflows/runs/" + url.PathEscape(c.Param("id")) + "/children"
	if query := c.Request.URL.Query().Encode(); query != "" {
		path += "?" + query
	}
	g.proxyWorkflow(c, http.MethodGet, path)
}

func (g *Gateway) workflowApprove(c *gin.Context) {
	g.proxyWorkflowDecision(
		c,
		"/v1/workflows/runs/"+url.PathEscape(c.Param("id"))+"/approve",
		"approve",
	)
}

func (g *Gateway) workflowResume(c *gin.Context) {
	g.proxyWorkflowDecision(
		c,
		"/v1/workflows/runs/"+url.PathEscape(c.Param("id"))+"/resume",
		"resume",
	)
}

func (g *Gateway) workflowCancel(c *gin.Context) {
	g.proxyWorkflow(
		c,
		http.MethodPost,
		"/v1/workflows/runs/"+url.PathEscape(c.Param("id"))+"/cancel",
	)
}

// proxyWorkflowDecision relays an approval decision and, on success, emits an
// approval.decided webhook event for the tenant.
func (g *Gateway) proxyWorkflowDecision(c *gin.Context, path, defaultDecision string) {
	if !g.requireWorkflow(c) {
		return
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, maxWorkflowBodyBytes)
	body, err := io.ReadAll(c.Request.Body)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "read body: " + err.Error()})
		return
	}
	resp, err := g.workflow.do(c, http.MethodPost, path, body)
	if err != nil {
		g.logger.Error("workflow request failed", "path", path, "error", err)
		c.JSON(http.StatusBadGateway, gin.H{"error": "workflow engine unavailable: " + err.Error()})
		return
	}
	defer resp.Body.Close()

	payload, _ := io.ReadAll(io.LimitReader(resp.Body, maxWorkflowBodyBytes))
	if trace := resp.Header.Get("x-trace-id"); trace != "" {
		c.Header("x-trace-id", trace)
	}
	if ct := resp.Header.Get("Content-Type"); ct != "" {
		c.Header("Content-Type", ct)
	}
	c.Status(resp.StatusCode)
	_, _ = c.Writer.Write(payload)

	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		decision := defaultDecision
		var req struct {
			Decision string `json:"decision"`
		}
		if json.Unmarshal(body, &req) == nil && strings.TrimSpace(req.Decision) != "" {
			decision = strings.TrimSpace(req.Decision)
		}
		g.emitEvent(c, webhook.EventApprovalDecided, map[string]any{
			"source":   "workflow",
			"run_id":   c.Param("id"),
			"decision": decision,
		})
	}
}

func (g *Gateway) proxyWorkflow(c *gin.Context, method, path string) {
	if !g.requireWorkflow(c) {
		return
	}
	var body []byte
	if method == http.MethodPost || method == http.MethodPut {
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, maxWorkflowBodyBytes)
		var err error
		body, err = io.ReadAll(c.Request.Body)
		if err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": "read body: " + err.Error()})
			return
		}
	}
	resp, err := g.workflow.do(c, method, path, body)
	if err != nil {
		g.logger.Error("workflow request failed", "path", path, "error", err)
		c.JSON(http.StatusBadGateway, gin.H{"error": "workflow engine unavailable: " + err.Error()})
		return
	}
	defer resp.Body.Close()
	if trace := resp.Header.Get("x-trace-id"); trace != "" {
		c.Header("x-trace-id", trace)
	}
	if ct := resp.Header.Get("Content-Type"); ct != "" {
		c.Header("Content-Type", ct)
	}
	c.Status(resp.StatusCode)
	_, _ = io.Copy(c.Writer, resp.Body)
}
