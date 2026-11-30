package tracing

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"testing"
	"time"
)

// TestRedisTracerRoundTrip exercises the shared trace store used by Compose.
// It needs a reachable Redis instance and is skipped otherwise:
//
//	TRACING_TEST_REDIS_ADDR=127.0.0.1:6379 go test ./internal/platform/tracing/...
func TestRedisTracerRoundTrip(t *testing.T) {
	addr := os.Getenv("TRACING_TEST_REDIS_ADDR")
	if addr == "" {
		t.Skip("TRACING_TEST_REDIS_ADDR not set")
	}
	tracer, err := NewRedisTracer(addr, time.Minute, slog.Default())
	if err != nil {
		t.Fatalf("connect redis: %v", err)
	}
	t.Cleanup(func() { _ = tracer.Shutdown(context.Background()) })

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	root, ctx := tracer.Start(ctx, "query.search")
	traceID := root.TraceID()
	child, _ := tracer.Start(ctx, "recall.vector", WithAttributes(map[string]any{"chunks": 3}))
	child.End()
	root.SetOutput(map[string]any{"chunks": 5})
	root.End()
	t.Cleanup(func() {
		tracer.rdb.Del(context.Background(), fmt.Sprintf(traceSpansFmt, traceID), fmt.Sprintf(traceScoreFmt, traceID))
		tracer.rdb.ZRem(context.Background(), traceIndexKey, traceID)
	})

	trace, ok := tracer.Trace(traceID)
	if !ok {
		t.Fatalf("trace %s not found", traceID)
	}
	if len(trace.Spans) != 2 {
		t.Fatalf("spans = %d, want 2", len(trace.Spans))
	}
	if trace.Root == nil || trace.Root.Name != "query.search" {
		t.Fatalf("root = %+v, want query.search", trace.Root)
	}
	if len(tracer.Traces()) == 0 {
		t.Fatal("Traces() returned no entries")
	}

	if err := tracer.AddScore(ctx, traceID, "rating", 1, "helpful"); err != nil {
		t.Fatalf("add score: %v", err)
	}
	trace, ok = tracer.Trace(traceID)
	if !ok || len(trace.Scores) != 1 {
		t.Fatalf("scores = %+v, want 1 entry", trace.Scores)
	}
}
