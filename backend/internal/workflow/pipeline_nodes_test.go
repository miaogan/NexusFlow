package workflow

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestPipelineNodeCallsProcessingAPI(t *testing.T) {
	var gotPath, gotToken, gotTenant string
	var gotTask string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotToken = r.Header.Get("x-service-token")
		gotTenant = r.Header.Get("x-tenant-id")
		var body struct {
			TaskID string `json:"task_id"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		gotTask = body.TaskID
		_ = json.NewEncoder(w).Encode(map[string]any{"status": "PARSED"})
	}))
	defer server.Close()

	client := NewPipelineClient(server.URL, "svc", time.Second)
	node := NewPipelineNode("parse", client)
	ec := NewExecutionContext(map[string]any{"task_id": "task-1"})
	ec.SetMeta(Meta{TenantID: "t1", UserID: "u1"})

	out, err := node.Run(context.Background(), ec, map[string]any{})
	if err != nil {
		t.Fatalf("run: %v", err)
	}
	if gotPath != "/internal/pipeline/parse" || gotTask != "task-1" {
		t.Fatalf("request = %s %s", gotPath, gotTask)
	}
	if gotToken != "svc" || gotTenant != "t1" {
		t.Fatalf("headers = %s / %s", gotToken, gotTenant)
	}
	if out["status"] != "PARSED" || out["stage"] != "parse" {
		t.Fatalf("output = %+v", out)
	}
}

func TestPipelineNodeFallsBackWithoutTask(t *testing.T) {
	client := NewPipelineClient("http://127.0.0.1:1", "", time.Second)
	node := NewPipelineNode("index", client)
	out, err := node.Run(context.Background(), NewExecutionContext(nil), nil)
	if err != nil {
		t.Fatalf("run: %v", err)
	}
	if out["mode"] != "declarative" {
		t.Fatalf("expected declarative fallback, got %+v", out)
	}
}
