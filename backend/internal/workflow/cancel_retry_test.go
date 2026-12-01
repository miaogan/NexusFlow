package workflow

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"
)

type blockingNode struct {
	once    sync.Once
	started chan struct{}
}

func (n *blockingNode) Type() string { return "block" }

func (n *blockingNode) Run(
	ctx context.Context, _ *ExecutionContext, _ map[string]any,
) (map[string]any, error) {
	n.once.Do(func() { close(n.started) })
	<-ctx.Done()
	return nil, ctx.Err()
}

func TestEngineCancelMarksRunCanceled(t *testing.T) {
	registry := NewRegistry()
	node := &blockingNode{started: make(chan struct{})}
	registry.Register(node)
	engine := NewEngine(registry, slog.New(slog.NewTextHandler(io.Discard, nil)))
	store := NewMemoryRunStore(10)

	done := make(chan *RunResult, 1)
	errs := make(chan error, 1)
	go func() {
		result, err := engine.RunWithOptions(
			context.Background(),
			&DAG{Name: "cancel", Nodes: []NodeSpec{{ID: "work", Type: "block"}}},
			nil,
			RunOptions{RunID: "run-cancel", Store: store},
		)
		done <- result
		errs <- err
	}()

	select {
	case <-node.started:
	case <-time.After(2 * time.Second):
		t.Fatal("node did not start")
	}
	if !engine.Cancel("run-cancel") {
		t.Fatal("cancel returned false for an active run")
	}
	result := <-done
	err := <-errs
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("run error = %v, want context.Canceled", err)
	}
	if result.Status != string(RunCanceled) {
		t.Fatalf("status = %s, want %s", result.Status, RunCanceled)
	}
	state, ok := store.Get("run-cancel")
	if !ok || state.Status != string(RunCanceled) {
		t.Fatalf("persisted state = %+v, want CANCELED", state)
	}
	if engine.Cancel("run-cancel") {
		t.Fatal("finished run must not be cancellable")
	}
}

type flakyNode struct {
	mu       sync.Mutex
	attempts int
	failFor  int
}

func (n *flakyNode) Type() string { return "flaky" }

func (n *flakyNode) Run(
	_ context.Context, _ *ExecutionContext, _ map[string]any,
) (map[string]any, error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.attempts++
	if n.attempts <= n.failFor {
		return nil, errors.New("transient failure")
	}
	return map[string]any{"ok": true}, nil
}

func TestNodeRetrySucceedsAfterTransientFailures(t *testing.T) {
	registry := NewRegistry()
	node := &flakyNode{failFor: 2}
	registry.Register(node)
	engine := NewEngine(registry, slog.New(slog.NewTextHandler(io.Discard, nil)))

	result, err := engine.Run(
		context.Background(),
		&DAG{Name: "retry", Nodes: []NodeSpec{{
			ID:   "work",
			Type: "flaky",
			Config: map[string]any{
				"retry":            3,
				"retry_backoff_ms": 1,
			},
		}}},
		nil,
	)
	if err != nil {
		t.Fatalf("run failed: %v", err)
	}
	if result.Status != string(RunSucceeded) {
		t.Fatalf("status = %s, want COMPLETED", result.Status)
	}
	if node.attempts != 3 {
		t.Fatalf("attempts = %d, want 3", node.attempts)
	}
}

func TestNodeRetryStopsAtConfiguredAttempts(t *testing.T) {
	registry := NewRegistry()
	node := &flakyNode{failFor: 99}
	registry.Register(node)
	engine := NewEngine(registry, slog.New(slog.NewTextHandler(io.Discard, nil)))

	result, err := engine.Run(
		context.Background(),
		&DAG{Name: "retry", Nodes: []NodeSpec{{
			ID:     "work",
			Type:   "flaky",
			Config: map[string]any{"retry": 2, "retry_backoff_ms": 1},
		}}},
		nil,
	)
	if err == nil {
		t.Fatal("expected the run to fail")
	}
	if result.Status != string(RunFailed) {
		t.Fatalf("status = %s, want FAILED", result.Status)
	}
	if node.attempts != 2 {
		t.Fatalf("attempts = %d, want 2", node.attempts)
	}
}
