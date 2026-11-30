package gateway

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/nexusflow/nexusflow/backend/internal/guardrailstore"
	"github.com/nexusflow/nexusflow/backend/internal/tenant"
)

type fakeGuardrailStore struct {
	policies map[string]guardrailstore.PolicyRecord
	deleted  []string
	events   []guardrailstore.EventRecord
	stats    guardrailstore.Stats
}

func newFakeGuardrailStore() *fakeGuardrailStore {
	return &fakeGuardrailStore{policies: map[string]guardrailstore.PolicyRecord{}}
}

func (f *fakeGuardrailStore) GetPolicy(_ context.Context, tenantID string) (guardrailstore.PolicyRecord, error) {
	record, ok := f.policies[tenantID]
	if !ok {
		return guardrailstore.PolicyRecord{TenantID: tenantID}, nil
	}
	return record, nil
}

func (f *fakeGuardrailStore) UpsertPolicy(_ context.Context, tenantID, mode, version, updatedBy string, policy []byte) error {
	f.policies[tenantID] = guardrailstore.PolicyRecord{
		TenantID:  tenantID,
		Mode:      mode,
		Policy:    policy,
		Version:   version,
		UpdatedBy: updatedBy,
		UpdatedAt: time.Now(),
		Found:     true,
	}
	return nil
}

func (f *fakeGuardrailStore) DeletePolicy(_ context.Context, tenantID string) error {
	delete(f.policies, tenantID)
	f.deleted = append(f.deleted, tenantID)
	return nil
}

func (f *fakeGuardrailStore) ListEvents(_ context.Context, _ string, _ int, _ string) ([]guardrailstore.EventRecord, error) {
	return f.events, nil
}

func (f *fakeGuardrailStore) Stats(_ context.Context, _ string, _ time.Duration) (guardrailstore.Stats, error) {
	return f.stats, nil
}

func newGuardrailTestGateway(store GuardrailAdminStore) *Gateway {
	return &Gateway{
		guardrail: store,
		logger:    slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
}

func newGuardrailContext(method, path, body string, tenantID string) (*gin.Context, *httptest.ResponseRecorder) {
	gin.SetMode(gin.TestMode)
	recorder := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(recorder)
	request := httptest.NewRequest(method, path, strings.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	request = request.WithContext(tenant.With(request.Context(), tenant.Principal{
		TenantID: tenantID,
		UserID:   "user-1",
	}))
	ctx.Request = request
	return ctx, recorder
}

func TestGuardrailAdminRequiresStore(t *testing.T) {
	g := newGuardrailTestGateway(nil)
	ctx, recorder := newGuardrailContext(http.MethodGet, "/v1/guardrail/policy", "", "default")
	g.getGuardrailPolicy(ctx)
	if recorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503", recorder.Code)
	}
}

func TestGetGuardrailPolicyReturnsDefaultWhenInherited(t *testing.T) {
	g := newGuardrailTestGateway(newFakeGuardrailStore())
	ctx, recorder := newGuardrailContext(http.MethodGet, "/v1/guardrail/policy", "", "default")
	g.getGuardrailPolicy(ctx)

	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d body=%s", recorder.Code, recorder.Body.String())
	}
	var body map[string]any
	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if body["found"] != false || body["mode"] != "inherit" || body["default_policy"] == nil {
		t.Fatalf("body = %v", body)
	}
}

func TestUpdateGuardrailPolicyValidatesAndStores(t *testing.T) {
	store := newFakeGuardrailStore()
	g := newGuardrailTestGateway(store)
	valid := `{"mode":"enforce","policy":{"version":"v1","categories":{"porn":{"enabled":true,"action":"block","threshold":0.8}},"lexicon":{"porn":["色情"]},"output":{"refusal":"no"}}}`
	ctx, recorder := newGuardrailContext(http.MethodPut, "/v1/guardrail/policy", valid, "default")
	g.updateGuardrailPolicy(ctx)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d body=%s", recorder.Code, recorder.Body.String())
	}
	record := store.policies["default"]
	if record.Mode != "enforce" || record.UpdatedBy != "user-1" || !record.Found {
		t.Fatalf("record = %+v", record)
	}
	var stored map[string]any
	if err := json.Unmarshal(record.Policy, &stored); err != nil {
		t.Fatalf("decode stored policy: %v", err)
	}
	if stored["mode"] != "enforce" || stored["version"] == "" {
		t.Fatalf("stored policy = %v", stored)
	}

	invalid := `{"mode":"enforce","policy":{"categories":{"porn":{"enabled":true,"action":"block","threshold":2}}}}`
	ctx, recorder = newGuardrailContext(http.MethodPut, "/v1/guardrail/policy", invalid, "default")
	g.updateGuardrailPolicy(ctx)
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("invalid status = %d body=%s", recorder.Code, recorder.Body.String())
	}
}

func TestDeleteGuardrailPolicyRestoresInheritance(t *testing.T) {
	store := newFakeGuardrailStore()
	store.policies["default"] = guardrailstore.PolicyRecord{TenantID: "default", Found: true}
	g := newGuardrailTestGateway(store)
	ctx, recorder := newGuardrailContext(http.MethodDelete, "/v1/guardrail/policy", "", "default")
	g.deleteGuardrailPolicy(ctx)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d body=%s", recorder.Code, recorder.Body.String())
	}
	if _, exists := store.policies["default"]; exists {
		t.Fatal("policy was not deleted")
	}
}

func TestScanGuardrailUsesTenantPolicy(t *testing.T) {
	store := newFakeGuardrailStore()
	store.policies["default"] = guardrailstore.PolicyRecord{
		TenantID: "default",
		Found:    true,
		Policy:   []byte(`{"version":"v1","mode":"enforce","categories":{"porn":{"enabled":true,"action":"block","threshold":0.8}},"lexicon":{"porn":["色情"]},"output":{"refusal":"no"}}`),
	}
	g := newGuardrailTestGateway(store)
	ctx, recorder := newGuardrailContext(http.MethodPost, "/v1/guardrail/scan", `{"text":"这是色情内容"}`, "default")
	g.scanGuardrailText(ctx)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d body=%s", recorder.Code, recorder.Body.String())
	}
	var body map[string]any
	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if body["action"] != "block" {
		t.Fatalf("action = %v, want block (body=%v)", body["action"], body)
	}
}

func TestListGuardrailEventsAndStats(t *testing.T) {
	store := newFakeGuardrailStore()
	store.events = []guardrailstore.EventRecord{{ID: 1, TenantID: "default", Action: "block"}}
	store.stats = guardrailstore.Stats{Total: 3, Block: 1, ByCategory: map[string]int64{"porn": 1}}
	g := newGuardrailTestGateway(store)

	ctx, recorder := newGuardrailContext(http.MethodGet, "/v1/guardrail/events", "", "default")
	g.listGuardrailEvents(ctx)
	if recorder.Code != http.StatusOK || !strings.Contains(recorder.Body.String(), `"action":"block"`) {
		t.Fatalf("events status=%d body=%s", recorder.Code, recorder.Body.String())
	}

	ctx, recorder = newGuardrailContext(http.MethodGet, "/v1/guardrail/stats", "", "default")
	g.guardrailStats(ctx)
	if recorder.Code != http.StatusOK || !strings.Contains(recorder.Body.String(), `"total":3`) {
		t.Fatalf("stats status=%d body=%s", recorder.Code, recorder.Body.String())
	}
}
