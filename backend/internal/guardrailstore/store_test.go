package guardrailstore

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/nexusflow/nexusflow/backend/internal/llmgateway"
)

func openTestStore(t *testing.T) (*Store, string) {
	t.Helper()
	dsn := os.Getenv("GUARDRAIL_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("GUARDRAIL_TEST_DATABASE_URL is not set")
	}
	store, err := Open(context.Background(), dsn)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	tenant := fmt.Sprintf("test-%d", time.Now().UnixNano())
	t.Cleanup(func() {
		_, _ = store.db.ExecContext(context.Background(), `DELETE FROM guardrail_policies WHERE tenant_id = $1`, tenant)
		_, _ = store.db.ExecContext(context.Background(), `DELETE FROM guardrail_events WHERE tenant_id = $1`, tenant)
		_ = store.Close()
	})
	return store, tenant
}

func TestPolicyCRUDAndTenantIsolation(t *testing.T) {
	store, tenantA := openTestStore(t)
	tenantB := tenantA + "-b"
	ctx := context.Background()
	t.Cleanup(func() {
		_, _ = store.db.ExecContext(ctx, `DELETE FROM guardrail_policies WHERE tenant_id = $1`, tenantB)
	})

	record, err := store.GetPolicy(ctx, tenantA)
	if err != nil || record.Found {
		t.Fatalf("initial get: record=%+v err=%v", record, err)
	}

	policy := []byte(`{"version":"v1","mode":"enforce","categories":{"porn":{"enabled":true,"action":"block","threshold":0.8}}}`)
	if err := store.UpsertPolicy(ctx, tenantA, "enforce", "v1", "tester", policy); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	record, err = store.GetPolicy(ctx, tenantA)
	if err != nil || !record.Found || record.Mode != "enforce" || record.Version != "v1" || record.UpdatedBy != "tester" {
		t.Fatalf("get after upsert: record=%+v err=%v", record, err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(record.Policy, &decoded); err != nil || decoded["mode"] != "enforce" {
		t.Fatalf("policy json = %s err=%v", record.Policy, err)
	}

	policyB := []byte(`{"version":"v2","mode":"observe"}`)
	if err := store.UpsertPolicy(ctx, tenantB, "observe", "v2", "tester", policyB); err != nil {
		t.Fatalf("upsert tenant B: %v", err)
	}
	recordB, err := store.GetPolicy(ctx, tenantB)
	if err != nil || !recordB.Found || recordB.Mode != "observe" {
		t.Fatalf("tenant B: record=%+v err=%v", recordB, err)
	}

	data, version, found, err := store.PolicyJSON(ctx, tenantA)
	if err != nil || !found || version != "v1" || len(data) == 0 {
		t.Fatalf("policy json: found=%v version=%s len=%d err=%v", found, version, len(data), err)
	}

	if err := store.DeletePolicy(ctx, tenantA); err != nil {
		t.Fatalf("delete: %v", err)
	}
	if record, err := store.GetPolicy(ctx, tenantA); err != nil || record.Found {
		t.Fatalf("get after delete: record=%+v err=%v", record, err)
	}
}

func TestEventsListAndStats(t *testing.T) {
	store, tenant := openTestStore(t)
	ctx := context.Background()
	base := llmgateway.GuardrailEvent{
		TenantID:      tenant,
		TraceID:       "trace-1",
		Direction:     "input",
		Surface:       "rag",
		Mode:          "enforce",
		PolicyVersion: "v1",
		TextHash:      "abc",
		TextChars:     10,
	}
	block := base
	block.Action = "block"
	block.Categories = []string{"porn"}
	block.MaxScore = 0.9
	block.Detector = "rules"
	if err := store.RecordGuardrailEvent(ctx, block); err != nil {
		t.Fatalf("record block: %v", err)
	}
	allow := base
	allow.Action = "allow"
	allow.Direction = "output"
	if err := store.RecordGuardrailEvent(ctx, allow); err != nil {
		t.Fatalf("record allow: %v", err)
	}

	all, err := store.ListEvents(ctx, tenant, 10, "")
	if err != nil || len(all) != 2 {
		t.Fatalf("list all: len=%d err=%v", len(all), err)
	}
	blocked, err := store.ListEvents(ctx, tenant, 10, "block")
	if err != nil || len(blocked) != 1 || blocked[0].Categories[0] != "porn" {
		t.Fatalf("list block: %+v err=%v", blocked, err)
	}

	stats, err := store.Stats(ctx, tenant, time.Hour)
	if err != nil {
		t.Fatalf("stats: %v", err)
	}
	if stats.Total != 2 || stats.Block != 1 || stats.Allow != 1 || stats.ByCategory["porn"] != 1 {
		t.Fatalf("stats = %+v", stats)
	}
}
