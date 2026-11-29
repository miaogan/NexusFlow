package gateway

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/nexusflow/nexusflow/backend/internal/connector"
	"github.com/nexusflow/nexusflow/backend/internal/tenant"
	"github.com/nexusflow/nexusflow/backend/internal/webhook"
)

func TestWebhookManagementAndDelivery(t *testing.T) {
	gin.SetMode(gin.TestMode)

	var (
		mu        sync.Mutex
		gotBody   []byte
		gotSig    string
		gotEvents int
	)
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		gotEvents++
		gotSig = r.Header.Get("X-NexusFlow-Signature")
		gotBody, _ = io.ReadAll(r.Body)
		w.WriteHeader(http.StatusOK)
	}))
	defer target.Close()

	store := webhook.NewMemoryStore()
	dispatcher := webhook.NewDispatcher(store, connector.NewCipher("webhook-test-key"),
		slog.New(slog.NewTextHandler(io.Discard, nil)), 1, time.Millisecond,
		webhook.TargetPolicy{AllowPrivate: true})
	g := New(nil, nil, nil, nil, slog.New(slog.NewTextHandler(io.Discard, nil)),
		"test-secret", false, WithWebhooks(dispatcher, "events-token"))

	admin, err := tenant.IssueToken("test-secret", tenant.Principal{
		TenantID: "t1", UserID: "admin", Permissions: []string{"*"},
	}, time.Hour)
	if err != nil {
		t.Fatalf("issue token: %v", err)
	}

	rec := call(t, g.Router(), http.MethodPost, "/v1/webhooks", admin, map[string]any{
		"name": "ci", "target_url": target.URL, "events": []string{"task.completed"},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create status = %d body=%s", rec.Code, rec.Body.String())
	}
	var created struct {
		Webhook webhook.Subscription `json:"webhook"`
		Secret  string               `json:"secret"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if created.Secret == "" || created.Webhook.ID == "" {
		t.Fatalf("created = %+v", created)
	}

	rec = call(t, g.Router(), http.MethodGet, "/v1/webhooks", admin, nil)
	if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), created.Secret) {
		t.Fatalf("list status = %d body=%s", rec.Code, rec.Body.String())
	}

	rec = call(t, g.Router(), http.MethodPatch, "/v1/webhooks/"+created.Webhook.ID, admin,
		map[string]any{"is_active": false, "name": "ci-paused"})
	if rec.Code != http.StatusOK ||
		!strings.Contains(rec.Body.String(), `"is_active":false`) ||
		!strings.Contains(rec.Body.String(), "ci-paused") {
		t.Fatalf("patch status = %d body=%s", rec.Code, rec.Body.String())
	}
	rec = call(t, g.Router(), http.MethodPatch, "/v1/webhooks/"+created.Webhook.ID, admin,
		map[string]any{"is_active": true})
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"is_active":true`) {
		t.Fatalf("reactivate status = %d body=%s", rec.Code, rec.Body.String())
	}

	// Wrong token must be rejected.
	req := httptest.NewRequest(http.MethodPost, "/v1/internal/events",
		strings.NewReader(`{"type":"task.completed","tenant_id":"t1"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Webhook-Token", "wrong")
	bad := httptest.NewRecorder()
	g.Router().ServeHTTP(bad, req)
	if bad.Code != http.StatusUnauthorized {
		t.Fatalf("bad token status = %d", bad.Code)
	}

	req = httptest.NewRequest(http.MethodPost, "/v1/internal/events",
		strings.NewReader(`{"type":"task.completed","tenant_id":"t1","payload":{"task_id":"task-1"}}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Webhook-Token", "events-token")
	rec = httptest.NewRecorder()
	g.Router().ServeHTTP(rec, req)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("ingest status = %d body=%s", rec.Code, rec.Body.String())
	}

	deadline := time.Now().Add(2 * time.Second)
	var deliveries []webhook.Delivery
	for time.Now().Before(deadline) {
		deliveries, _ = store.ListDeliveries(context.Background(), "t1", created.Webhook.ID, 10)
		if len(deliveries) == 1 && deliveries[0].Status == webhook.StatusSuccess {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if len(deliveries) != 1 || deliveries[0].Status != webhook.StatusSuccess {
		t.Fatalf("deliveries = %+v", deliveries)
	}

	mu.Lock()
	if gotEvents != 1 {
		t.Fatalf("target calls = %d", gotEvents)
	}
	if gotSig != webhook.Sign([]byte(created.Secret), gotBody) {
		t.Fatalf("signature mismatch: %q", gotSig)
	}
	mu.Unlock()

	rec = call(t, g.Router(), http.MethodGet,
		"/v1/webhooks/"+created.Webhook.ID+"/deliveries", admin, nil)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), webhook.StatusSuccess) {
		t.Fatalf("deliveries status = %d body=%s", rec.Code, rec.Body.String())
	}
	firstDeliveryID := deliveries[0].ID

	// Test delivery, secret rotation and replay are tenant-scoped operations.
	rec = call(t, g.Router(), http.MethodPost,
		"/v1/webhooks/"+created.Webhook.ID+"/test", admin, nil)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("test status = %d body=%s", rec.Code, rec.Body.String())
	}
	pollDeliveries(t, store, created.Webhook.ID, 2)

	rec = call(t, g.Router(), http.MethodPost,
		"/v1/webhooks/"+created.Webhook.ID+"/rotate-secret", admin, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("rotate status = %d body=%s", rec.Code, rec.Body.String())
	}
	var rotated struct {
		Secret string `json:"secret"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &rotated); err != nil || rotated.Secret == "" {
		t.Fatalf("rotated secret = %q (%v)", rotated.Secret, err)
	}
	if rotated.Secret == created.Secret {
		t.Fatal("rotated secret equals the original")
	}

	rec = call(t, g.Router(), http.MethodPost,
		"/v1/webhooks/"+created.Webhook.ID+"/deliveries/"+firstDeliveryID+"/replay", admin, nil)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("replay status = %d body=%s", rec.Code, rec.Body.String())
	}
	pollDeliveries(t, store, created.Webhook.ID, 3)

	// Dead letters: FAILED deliveries can be filtered and replayed in bulk.
	failed, err := store.CreateDelivery(context.Background(), webhook.Delivery{
		TenantID: "t1", WebhookID: created.Webhook.ID, EventType: webhook.EventTaskCompleted,
		Payload: json.RawMessage(`{"id":"evt-dead","type":"task.completed","tenant_id":"t1","data":{}}`),
		Status:  webhook.StatusFailed, AttemptCount: 1,
	})
	if err != nil {
		t.Fatalf("create failed delivery: %v", err)
	}
	rec = call(t, g.Router(), http.MethodGet,
		"/v1/webhooks/"+created.Webhook.ID+"/deliveries?status=FAILED", admin, nil)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), failed.ID) {
		t.Fatalf("failed filter status = %d body=%s", rec.Code, rec.Body.String())
	}
	rec = call(t, g.Router(), http.MethodPost,
		"/v1/webhooks/"+created.Webhook.ID+"/dead-letters/replay", admin, nil)
	if rec.Code != http.StatusAccepted || !strings.Contains(rec.Body.String(), `"scheduled":1`) {
		t.Fatalf("dead-letter replay status = %d body=%s", rec.Code, rec.Body.String())
	}

	rec = call(t, g.Router(), http.MethodDelete, "/v1/webhooks/"+created.Webhook.ID, admin, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("delete status = %d body=%s", rec.Code, rec.Body.String())
	}
}

func TestWebhookRejectsPrivateTarget(t *testing.T) {
	gin.SetMode(gin.TestMode)
	store := webhook.NewMemoryStore()
	dispatcher := webhook.NewDispatcher(store, connector.NewCipher("webhook-test-key"),
		slog.New(slog.NewTextHandler(io.Discard, nil)), 1, time.Millisecond,
		webhook.TargetPolicy{})
	g := New(nil, nil, nil, nil, slog.New(slog.NewTextHandler(io.Discard, nil)),
		"test-secret", false, WithWebhooks(dispatcher, "events-token"))

	admin, err := tenant.IssueToken("test-secret", tenant.Principal{
		TenantID: "t1", UserID: "admin", Permissions: []string{"*"},
	}, time.Hour)
	if err != nil {
		t.Fatalf("issue token: %v", err)
	}
	rec := call(t, g.Router(), http.MethodPost, "/v1/webhooks", admin, map[string]any{
		"name": "ssrf", "target_url": "http://127.0.0.1:9/hook",
	})
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "private") {
		t.Fatalf("status = %d body=%s", rec.Code, rec.Body.String())
	}
}

func pollDeliveries(t *testing.T, store webhook.Store, webhookID string, want int) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		items, _ := store.ListDeliveries(context.Background(), "t1", webhookID, 20)
		if len(items) >= want && items[0].Status == webhook.StatusSuccess {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	items, _ := store.ListDeliveries(context.Background(), "t1", webhookID, 20)
	t.Fatalf("deliveries = %d, want %d: %+v", len(items), want, items)
}
