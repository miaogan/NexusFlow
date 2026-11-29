package workflow

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestBindingLifecycleAndRuntimeRun(t *testing.T) {
	registry := NewRegistry()
	registry.Register(NoopNode{})
	engine := NewEngine(registry, slog.New(slog.NewTextHandler(io.Discard, nil)))
	defs := NewMemoryDefinitionStore()
	bindings := NewMemoryBindingStore()
	handler := NewHTTPHandler(
		engine, registry,
		WithDefinitionStore(defs),
		WithBindingStore(bindings),
	)

	published := &Definition{
		ID: "wf-bound", TenantID: "t1", Name: "问答增强", Status: DefinitionPublished,
		Version: 2, DAG: DAG{Name: "qa", Nodes: []NodeSpec{{ID: "a", Type: "noop"}}},
		CreatedAt: time.Now(), UpdatedAt: time.Now(),
	}
	if err := defs.Save(t.Context(), published); err != nil {
		t.Fatalf("save definition: %v", err)
	}
	draft := &Definition{
		ID: "wf-draft", TenantID: "t1", Name: "草稿", Status: DefinitionDraft,
		DAG: DAG{Name: "draft", Nodes: []NodeSpec{{ID: "a", Type: "noop"}}},
		CreatedAt: time.Now(), UpdatedAt: time.Now(),
	}
	if err := defs.Save(t.Context(), draft); err != nil {
		t.Fatalf("save draft: %v", err)
	}

	// Draft workflows cannot be bound.
	rec := doBindingJSON(t, handler, http.MethodPut, "/v1/workflows/bindings", map[string]any{
		"kb_id": "kb1", "purpose": "chat", "definition_id": "wf-draft",
	})
	if rec.Code != http.StatusConflict {
		t.Fatalf("draft binding status = %d body=%s", rec.Code, rec.Body.String())
	}

	rec = doBindingJSON(t, handler, http.MethodPut, "/v1/workflows/bindings", map[string]any{
		"kb_id": "kb1", "purpose": "chat", "definition_id": "wf-bound",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("bind status = %d body=%s", rec.Code, rec.Body.String())
	}

	// Unbound KBs short-circuit with 204 so callers fail open.
	rec = doBindingJSON(t, handler, http.MethodPost, "/v1/workflows/bindings/run", map[string]any{
		"kb_id": "other", "purpose": "chat", "input": map[string]any{"query": "q"},
	})
	if rec.Code != http.StatusNoContent {
		t.Fatalf("unbound run status = %d body=%s", rec.Code, rec.Body.String())
	}

	rec = doBindingJSON(t, handler, http.MethodPost, "/v1/workflows/bindings/run", map[string]any{
		"kb_id": "kb1", "purpose": "chat", "input": map[string]any{"query": "q"},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("bound run status = %d body=%s", rec.Code, rec.Body.String())
	}
	var runResp struct {
		Run struct {
			RunID  string `json:"run_id"`
			Status string `json:"status"`
		} `json:"run"`
		Definition struct {
			ID   string `json:"id"`
			Name string `json:"name"`
		} `json:"definition"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &runResp); err != nil {
		t.Fatalf("decode run: %v", err)
	}
	if runResp.Run.Status != string(RunSucceeded) || runResp.Run.RunID == "" {
		t.Fatalf("run response = %+v", runResp)
	}
	if runResp.Definition.ID != "wf-bound" || runResp.Definition.Name == "" {
		t.Fatalf("definition = %+v", runResp.Definition)
	}

	rec = doBindingJSON(t, handler, http.MethodGet, "/v1/workflows/bindings", nil)
	if rec.Code != http.StatusOK || !bytes.Contains(rec.Body.Bytes(), []byte(`"purpose":"chat"`)) {
		t.Fatalf("list bindings status = %d body=%s", rec.Code, rec.Body.String())
	}

	rec = doBindingJSON(t, handler, http.MethodDelete, "/v1/workflows/bindings?kb_id=kb1&purpose=chat", nil)
	if rec.Code != http.StatusOK || !bytes.Contains(rec.Body.Bytes(), []byte(`"removed":true`)) {
		t.Fatalf("unbind status = %d body=%s", rec.Code, rec.Body.String())
	}
	rec = doBindingJSON(t, handler, http.MethodPost, "/v1/workflows/bindings/run", map[string]any{
		"kb_id": "kb1", "purpose": "chat", "input": map[string]any{},
	})
	if rec.Code != http.StatusNoContent {
		t.Fatalf("post-unbind run status = %d body=%s", rec.Code, rec.Body.String())
	}
}

func doBindingJSON(t *testing.T, handler http.Handler, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var payload []byte
	if body != nil {
		var err error
		payload, err = json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
	}
	req := httptest.NewRequest(method, path, bytes.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("x-tenant-id", "t1")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec
}
