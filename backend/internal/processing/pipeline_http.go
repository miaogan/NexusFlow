package processing

import (
	"context"
	"crypto/subtle"
	"io"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/nexusflow/nexusflow/backend/internal/indexing"
	"github.com/nexusflow/nexusflow/backend/internal/state"
	"github.com/nexusflow/nexusflow/backend/internal/store"
)

// PipelineAPI exposes the parse/index stages over HTTP so a workflow DAG can
// drive vectorization instead of the default queue pipeline.
type PipelineAPI struct {
	worker  *Worker
	indexer *indexing.Indexer
	machine state.Store
	objects store.ObjectStore
	token   string
}

func NewPipelineAPI(
	worker *Worker, indexer *indexing.Indexer, machine state.Store, objects store.ObjectStore, token string,
) *PipelineAPI {
	return &PipelineAPI{
		worker: worker, indexer: indexer, machine: machine, objects: objects, token: token,
	}
}

// Handler serves /internal/pipeline/* on the processing-worker HTTP port.
func (p *PipelineAPI) Handler() http.Handler {
	gin.SetMode(gin.ReleaseMode)
	r := gin.New()
	r.Use(gin.Recovery())
	r.GET("/healthz", func(c *gin.Context) { c.JSON(http.StatusOK, gin.H{"status": "ok"}) })

	v1 := r.Group("/internal/pipeline", p.auth())
	v1.POST("/ingest", func(c *gin.Context) {
		task, ok := p.task(c)
		if !ok {
			return
		}
		c.JSON(http.StatusOK, gin.H{
			"task_id": task.ID, "status": task.State,
			"kb_id": task.Metadata["kb_id"], "file_name": task.Metadata["file_name"],
			"file_type": task.Metadata["file_type"],
		})
	})
	v1.POST("/parse", func(c *gin.Context) {
		task, ok := p.task(c)
		if !ok {
			return
		}
		markdown, outcome, err := p.worker.ParseTask(c.Request.Context(), task.ID)
		if err != nil {
			c.JSON(http.StatusBadGateway, gin.H{"error": err.Error()})
			return
		}
		if outcome == parseFailed {
			c.JSON(http.StatusUnprocessableEntity, gin.H{"error": "parse failed"})
			return
		}
		status := string(state.Parsed)
		if outcome == parseDone {
			if _, err := p.machine.Transition(c.Request.Context(), task.ID, state.Parsed, ""); err != nil {
				c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
				return
			}
		} else if current, ok, err := p.machine.Get(c.Request.Context(), task.ID); err == nil && ok {
			status = string(current.State)
		}
		c.JSON(http.StatusOK, gin.H{"task_id": task.ID, "status": status, "markdown_bytes": len(markdown)})
	})
	v1.POST("/index", func(c *gin.Context) {
		if p.indexer == nil {
			c.JSON(http.StatusServiceUnavailable, gin.H{"error": "indexer is not configured"})
			return
		}
		task, ok := p.task(c)
		if !ok {
			return
		}
		markdown, err := p.loadMarkdown(c.Request.Context(), task)
		if err != nil {
			_, _ = p.machine.Transition(c.Request.Context(), task.ID, state.Failed, err.Error())
			c.JSON(http.StatusUnprocessableEntity, gin.H{"error": err.Error()})
			return
		}
		chunks, err := p.indexer.IndexTask(c.Request.Context(), task.ID, markdown)
		if err != nil {
			c.JSON(http.StatusUnprocessableEntity, gin.H{"error": err.Error()})
			return
		}
		c.JSON(http.StatusOK, gin.H{"task_id": task.ID, "status": string(state.Completed), "chunks": chunks})
	})
	return r
}

func (p *PipelineAPI) auth() gin.HandlerFunc {
	return func(c *gin.Context) {
		if p.token != "" {
			provided := c.GetHeader("x-service-token")
			if subtle.ConstantTimeCompare([]byte(provided), []byte(p.token)) != 1 {
				c.JSON(http.StatusUnauthorized, gin.H{"error": "invalid service token"})
				c.Abort()
				return
			}
		}
		if strings.TrimSpace(c.GetHeader("x-tenant-id")) == "" {
			c.JSON(http.StatusBadRequest, gin.H{"error": "x-tenant-id is required"})
			c.Abort()
			return
		}
		c.Next()
	}
}

func (p *PipelineAPI) task(c *gin.Context) (state.Task, bool) {
	var body struct {
		TaskID string `json:"task_id"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return state.Task{}, false
	}
	taskID := strings.TrimSpace(body.TaskID)
	if taskID == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "task_id is required"})
		return state.Task{}, false
	}
	task, ok, err := p.machine.Get(c.Request.Context(), taskID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return state.Task{}, false
	}
	if !ok {
		c.JSON(http.StatusNotFound, gin.H{"error": "task not found"})
		return state.Task{}, false
	}
	if tenantID := c.GetHeader("x-tenant-id"); tenantID != "" && task.TenantID != tenantID {
		c.JSON(http.StatusNotFound, gin.H{"error": "task not found"})
		return state.Task{}, false
	}
	return task, true
}

func (p *PipelineAPI) loadMarkdown(ctx context.Context, task state.Task) (string, error) {
	key := task.Metadata["markdown_key"]
	if key == "" || p.objects == nil {
		return "", errMarkdownMissing
	}
	reader, err := p.objects.Get(ctx, key)
	if err != nil {
		return "", err
	}
	defer reader.Close()
	raw, err := io.ReadAll(reader)
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

type pipelineError string

func (e pipelineError) Error() string { return string(e) }

const errMarkdownMissing pipelineError = "parsed markdown is not available"
