package indexing

import (
	"context"
	"encoding/json"
	"log/slog"
	"testing"
	"time"

	"github.com/nexusflow/nexusflow/backend/internal/queue"
	"github.com/nexusflow/nexusflow/backend/internal/state"
	"github.com/nexusflow/nexusflow/backend/internal/webhook"
)

type stubIndexer struct {
	calls int
	last  string
}

func (s *stubIndexer) IndexMarkdown(_ context.Context, _ string, md string, _ map[string]string) (int, error) {
	s.calls++
	s.last = md
	return 2, nil
}

func seedTask(t *testing.T, st state.Store, taskID, tenant string, s state.State) {
	t.Helper()
	_, _, err := st.Create(context.Background(), state.Task{ID: taskID, TenantID: tenant, State: s})
	if err != nil {
		t.Fatalf("create task: %v", err)
	}
}

func TestIndexer_AdvancesToCompleted(t *testing.T) {
	st, _ := state.NewStore("memory", "")
	seedTask(t, st, "task-1", "t1", state.Parsed)
	idx := &stubIndexer{}
	i := New(idx, st, slog.Default())

	payload, _ := json.Marshal(parsedEvent{TaskID: "task-1", TenantID: "t1", Markdown: "# hi"})
	if err := i.Handle(context.Background(), queue.Message{Payload: payload}); err != nil {
		t.Fatalf("handle: %v", err)
	}
	task, ok, _ := st.Get(context.Background(), "task-1")
	if !ok {
		t.Fatal("task missing")
	}
	if task.State != state.Completed {
		t.Fatalf("state = %s, want COMPLETED", task.State)
	}
	if idx.calls != 1 {
		t.Fatalf("index calls = %d, want 1", idx.calls)
	}
	if idx.last != "# hi" {
		t.Fatalf("markdown not passed to indexer: %q", idx.last)
	}
}

func TestIndexer_IdempotentSkipCompleted(t *testing.T) {
	st, _ := state.NewStore("memory", "")
	seedTask(t, st, "task-1", "t1", state.Completed)
	idx := &stubIndexer{}
	i := New(idx, st, slog.Default())
	payload, _ := json.Marshal(parsedEvent{TaskID: "task-1", TenantID: "t1", Markdown: "# hi"})
	if err := i.Handle(context.Background(), queue.Message{Payload: payload}); err != nil {
		t.Fatalf("handle: %v", err)
	}
	if idx.calls != 0 {
		t.Fatalf("index calls = %d, want 0 (should skip completed)", idx.calls)
	}
}

// The parser publishes file.parsed just before flipping the task to PARSED, so
// the indexer must wait out a short PARSING window instead of dropping the event.
func TestIndexer_WaitsForParsedTransition(t *testing.T) {
	st, _ := state.NewStore("memory", "")
	seedTask(t, st, "task-1", "t1", state.Parsing)
	idx := &stubIndexer{}
	i := New(idx, st, slog.Default())

	go func() {
		time.Sleep(100 * time.Millisecond)
		_, _ = st.Transition(context.Background(), "task-1", state.Parsed, "")
	}()

	payload, _ := json.Marshal(parsedEvent{TaskID: "task-1", TenantID: "t1", Markdown: "# hi"})
	if err := i.Handle(context.Background(), queue.Message{Payload: payload}); err != nil {
		t.Fatalf("handle: %v", err)
	}
	task, _, _ := st.Get(context.Background(), "task-1")
	if task.State != state.Completed {
		t.Fatalf("state = %s, want COMPLETED", task.State)
	}
	if idx.calls != 1 {
		t.Fatalf("index calls = %d, want 1 after the PARSED transition", idx.calls)
	}
}

func TestIndexer_SkipsNonParsed(t *testing.T) {
	st, _ := state.NewStore("memory", "")
	seedTask(t, st, "task-1", "t1", state.Fetched)
	idx := &stubIndexer{}
	i := New(idx, st, slog.Default())
	payload, _ := json.Marshal(parsedEvent{TaskID: "task-1", TenantID: "t1", Markdown: "# hi"})
	if err := i.Handle(context.Background(), queue.Message{Payload: payload}); err != nil {
		t.Fatalf("handle: %v", err)
	}
	if idx.calls != 0 {
		t.Fatalf("index calls = %d, want 0 (not our stage)", idx.calls)
	}
	task, _, _ := st.Get(context.Background(), "task-1")
	if task.State != state.Fetched {
		t.Fatalf("state changed unexpectedly: %s", task.State)
	}
}

// A crash mid-way (state left at CHUNKED after the index was written) must be
// resumed to COMPLETED on redelivery rather than silently skipped.
func TestIndexer_ResumesFromPartialState(t *testing.T) {
	st, _ := state.NewStore("memory", "")
	seedTask(t, st, "task-1", "t1", state.Chunked)
	idx := &stubIndexer{}
	i := New(idx, st, slog.Default())
	payload, _ := json.Marshal(parsedEvent{TaskID: "task-1", TenantID: "t1", Markdown: "# hi"})
	if err := i.Handle(context.Background(), queue.Message{Payload: payload}); err != nil {
		t.Fatalf("handle: %v", err)
	}
	task, _, _ := st.Get(context.Background(), "task-1")
	if task.State != state.Completed {
		t.Fatalf("state = %s, want COMPLETED", task.State)
	}
	if idx.calls != 0 {
		t.Fatalf("index calls = %d, want 0 (index written before crash)", idx.calls)
	}
}

// A reindex must start at CHUNKED: the state machine does not allow
// REINDEXING -> EMBEDDED, so skipping chunking would dead-letter the task.
func TestIndexer_ReindexingStartsFromChunking(t *testing.T) {
	st, _ := state.NewStore("memory", "")
	seedTask(t, st, "task-1", "t1", state.Completed)
	if _, err := st.Transition(context.Background(), "task-1", state.Reindexing, ""); err != nil {
		t.Fatalf("transition to REINDEXING: %v", err)
	}
	idx := &stubIndexer{}
	i := New(idx, st, slog.Default())
	payload, _ := json.Marshal(parsedEvent{TaskID: "task-1", TenantID: "t1", Markdown: "# hi"})
	if err := i.Handle(context.Background(), queue.Message{Payload: payload}); err != nil {
		t.Fatalf("handle: %v", err)
	}
	task, _, _ := st.Get(context.Background(), "task-1")
	if task.State != state.Completed {
		t.Fatalf("state = %s, want COMPLETED", task.State)
	}
	if idx.calls != 1 {
		t.Fatalf("index calls = %d, want 1", idx.calls)
	}
}

type captureEvents struct {
	events []webhook.Event
}

func (c *captureEvents) Publish(_ context.Context, evt webhook.Event) {
	c.events = append(c.events, evt)
}

func TestIndexer_RunsAfterIndexHook(t *testing.T) {
	st, _ := state.NewStore("memory", "")
	seedTask(t, st, "task-hook", "t1", state.Parsed)
	hookCh := make(chan AfterIndexInput, 1)
	i := New(&stubIndexer{}, st, slog.Default(), WithAfterIndex(
		func(_ context.Context, input AfterIndexInput) { hookCh <- input },
	))

	payload, _ := json.Marshal(parsedEvent{TaskID: "task-hook", TenantID: "t1", Markdown: "# hi"})
	if err := i.Handle(context.Background(), queue.Message{Payload: payload}); err != nil {
		t.Fatalf("handle: %v", err)
	}
	select {
	case got := <-hookCh:
		if got.TenantID != "t1" || got.TaskID != "task-hook" || got.Chunks != 2 {
			t.Fatalf("hook input = %+v", got)
		}
	case <-time.After(time.Second):
		t.Fatal("after-index hook was not called")
	}
}

func TestIndexer_EmitsCompletionEvents(t *testing.T) {
	st, _ := state.NewStore("memory", "")
	seedTask(t, st, "task-1", "t1", state.Parsed)
	events := &captureEvents{}
	i := New(&stubIndexer{}, st, slog.Default(), WithEventPublisher(events))

	payload, _ := json.Marshal(parsedEvent{TaskID: "task-1", TenantID: "t1", Markdown: "# hi"})
	if err := i.Handle(context.Background(), queue.Message{Payload: payload}); err != nil {
		t.Fatalf("handle: %v", err)
	}
	if len(events.events) != 2 {
		t.Fatalf("events = %+v", events.events)
	}
	if events.events[0].Type != webhook.EventIndexCompleted ||
		events.events[1].Type != webhook.EventTaskCompleted {
		t.Fatalf("events = %+v", events.events)
	}
	if events.events[0].TenantID != "t1" {
		t.Fatalf("tenant = %q", events.events[0].TenantID)
	}
	if events.events[0].Payload["chunks"] != 2 {
		t.Fatalf("payload = %+v", events.events[0].Payload)
	}
}
