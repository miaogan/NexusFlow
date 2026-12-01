package workflow

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/nexusflow/nexusflow/backend/internal/webhook"
)

func TestHTTPNodeInterpolatesAndReturnsJSON(t *testing.T) {
	var gotMethod, gotToken string
	var gotBody map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod = r.Method
		gotToken = r.Header.Get("X-Token")
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &gotBody)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"echo":"` + r.URL.Query().Get("q") + `"}`))
	}))
	defer server.Close()

	ec := NewExecutionContext(map[string]any{
		"query.text": "hello",
		"token":      "tk-1",
	})
	node := NewHTTPNode(2*time.Second, webhook.TargetPolicy{AllowPrivate: true})
	out, err := node.Run(context.Background(), ec, map[string]any{
		"method":  "POST",
		"url":     server.URL + "/hook?q=${query.text}",
		"headers": map[string]any{"X-Token": "${token}"},
		"body": map[string]any{
			"message": "${query.text}",
			"count":   2,
		},
	})
	if err != nil {
		t.Fatalf("run failed: %v", err)
	}
	if gotMethod != http.MethodPost || gotToken != "tk-1" {
		t.Fatalf("unexpected request: method=%s token=%s", gotMethod, gotToken)
	}
	if gotBody["message"] != "hello" || gotBody["count"] != float64(2) {
		t.Fatalf("body interpolation failed: %v", gotBody)
	}
	if out["status"] != http.StatusOK {
		t.Fatalf("unexpected status: %v", out["status"])
	}
	decoded, _ := out["json"].(map[string]any)
	if decoded["ok"] != true || decoded["echo"] != "hello" {
		t.Fatalf("unexpected json output: %v", decoded)
	}
}

func TestHTTPNodeSurfacesHTTPErrors(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "boom", http.StatusInternalServerError)
	}))
	defer server.Close()

	node := NewHTTPNode(time.Second, webhook.TargetPolicy{AllowPrivate: true})
	_, err := node.Run(context.Background(), NewExecutionContext(nil), map[string]any{
		"url": server.URL,
	})
	if err == nil || !strings.Contains(err.Error(), "returned 500") {
		t.Fatalf("expected 500 error, got %v", err)
	}
}

func TestHTTPNodeRejectsNonHTTPURLs(t *testing.T) {
	node := NewHTTPNode(time.Second, webhook.TargetPolicy{AllowPrivate: true})
	_, err := node.Run(context.Background(), NewExecutionContext(nil), map[string]any{
		"url": "file:///etc/passwd",
	})
	if err == nil || !strings.Contains(err.Error(), "http or https") {
		t.Fatalf("expected scheme guard, got %v", err)
	}
}

func TestHTTPNodeBlocksPrivateTargetsByDefault(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer server.Close()

	node := NewHTTPNode(time.Second, webhook.TargetPolicy{})
	_, err := node.Run(context.Background(), NewExecutionContext(nil), map[string]any{
		"url": server.URL,
	})
	if err == nil || !strings.Contains(err.Error(), "private") {
		t.Fatalf("expected SSRF guard, got %v", err)
	}
}

func TestHTTPNodeHonoursHostAllowlist(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer server.Close()

	node := NewHTTPNode(time.Second, webhook.TargetPolicy{
		AllowPrivate:  true,
		HostAllowlist: []string{"hooks.example.com"},
	})
	_, err := node.Run(context.Background(), NewExecutionContext(nil), map[string]any{
		"url": server.URL,
	})
	if err == nil || !strings.Contains(err.Error(), "allowlist") {
		t.Fatalf("expected host allowlist guard, got %v", err)
	}
}

func TestHTTPNodeRequiresURL(t *testing.T) {
	node := NewHTTPNode(time.Second, webhook.TargetPolicy{AllowPrivate: true})
	if _, err := node.Run(context.Background(), NewExecutionContext(nil), map[string]any{
		"method": "GET",
	}); err == nil {
		t.Fatal("expected a configuration error")
	}
}
