package workflow

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestLLMNodeRendersPromptTemplate(t *testing.T) {
	var gotAuth, gotPath string
	var gotPayload map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotPath = r.URL.Path
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		gotPayload = body
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"answer text"}}],"usage":{"total_tokens":7}}`))
	}))
	defer server.Close()

	ec := NewExecutionContext(map[string]any{
		"query.text": "NexusFlow",
	})
	node := NewLLMNode(server.URL, "sk-test", "test-model", 2*time.Second)
	out, err := node.Run(context.Background(), ec, map[string]any{
		"system":     "you are helpful",
		"prompt":     "explain ${query.text}",
		"max_tokens": 32,
	})
	if err != nil {
		t.Fatalf("run failed: %v", err)
	}
	if gotPath != "/chat/completions" || gotAuth != "Bearer sk-test" {
		t.Fatalf("unexpected request: path=%s auth=%s", gotPath, gotAuth)
	}
	if gotPayload["model"] != "test-model" || gotPayload["max_tokens"] != float64(32) {
		t.Fatalf("unexpected payload: %v", gotPayload)
	}
	messages, _ := gotPayload["messages"].([]any)
	if len(messages) != 2 {
		t.Fatalf("expected system + user messages, got %v", messages)
	}
	user, _ := messages[1].(map[string]any)
	if user["content"] != "explain NexusFlow" {
		t.Fatalf("prompt interpolation failed: %v", user["content"])
	}
	if out["text"] != "answer text" || out["model"] != "test-model" {
		t.Fatalf("unexpected output: %v", out)
	}
}

func TestLLMNodeResolvesPromptFromContext(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"ok"}}]}`))
	}))
	defer server.Close()

	ec := NewExecutionContext(map[string]any{"question": "有多少订单"})
	node := NewLLMNode(server.URL, "sk-test", "m", time.Second)
	out, err := node.Run(context.Background(), ec, map[string]any{
		"prompt_from": "question",
	})
	if err != nil {
		t.Fatalf("run failed: %v", err)
	}
	if out["text"] != "ok" {
		t.Fatalf("unexpected output: %v", out)
	}
}

func TestLLMNodeRequiresConfiguration(t *testing.T) {
	node := NewLLMNode("", "", "", time.Second)
	_, err := node.Run(context.Background(), NewExecutionContext(nil), map[string]any{
		"prompt": "hi",
	})
	if err == nil || !strings.Contains(err.Error(), "WORKFLOW_LLM_") {
		t.Fatalf("expected configuration error, got %v", err)
	}
}

func TestLLMNodeRequiresPrompt(t *testing.T) {
	node := NewLLMNode("http://example.com", "sk-test", "m", time.Second)
	_, err := node.Run(context.Background(), NewExecutionContext(nil), map[string]any{})
	if err == nil || !strings.Contains(err.Error(), "config.prompt") {
		t.Fatalf("expected prompt error, got %v", err)
	}
}
