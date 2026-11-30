package connector

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/nexusflow/nexusflow/backend/internal/queue"
)

type fakePublisher struct {
	messages []queue.Message
}

func (p *fakePublisher) Publish(_ context.Context, msg queue.Message) error {
	p.messages = append(p.messages, msg)
	return nil
}

func TestSyncEndpointEnqueuesInsteadOfRunning(t *testing.T) {
	source := &fakeSource{kind: TypeWeb, batches: []Batch{{Done: true}}}
	svc, _ := newTestService(t, source, &fakeRegistrar{})
	spec, err := svc.Create(context.Background(), "t1", Spec{
		Name: "docs", KBID: "kb1", Type: TypeWeb,
		Config: Config{URLs: []string{"http://example.com"}},
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	pub := &fakePublisher{}
	srv := httptest.NewServer(NewHandler(svc, WithSyncQueue(pub, "connector.sync")))
	defer srv.Close()

	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/connectors/"+spec.ID+"/sync", nil)
	req.Header.Set("x-tenant-id", "t1")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("request: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("status = %d", resp.StatusCode)
	}
	var body map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&body)
	if body["status"] != "QUEUED" || body["queued"] != true {
		t.Fatalf("body = %+v", body)
	}
	if source.calls != 0 {
		t.Fatalf("sync ran inline, calls = %d", source.calls)
	}
	if len(pub.messages) != 1 {
		t.Fatalf("published %d messages", len(pub.messages))
	}
	job, err := DecodeSyncMessage(pub.messages[0].Payload)
	if err != nil || job.ConnectorID != spec.ID || job.TenantID != "t1" {
		t.Fatalf("job = %+v err=%v", job, err)
	}
}

func TestSyncHandlerRunsQueuedJob(t *testing.T) {
	source := &fakeSource{kind: TypeWeb, batches: []Batch{{
		Items: []Item{{ExternalID: "a", FileName: "a.html", FileType: "html", Content: []byte("x")}},
		Done:  true,
	}}}
	reg := &fakeRegistrar{}
	svc, _ := newTestService(t, source, reg)
	spec, err := svc.Create(context.Background(), "t1", Spec{
		Name: "docs", KBID: "kb1", Type: TypeWeb,
		Config: Config{URLs: []string{"http://example.com"}},
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	payload, _ := EncodeSyncMessage("t1", spec.ID)

	handler := SyncHandler(svc, time.Second, discardLogger())
	if err := handler(context.Background(), queue.Message{
		Topic: "connector.sync", Payload: payload,
	}); err != nil {
		t.Fatalf("handler: %v", err)
	}
	if source.calls != 1 || len(reg.tasks) != 1 {
		t.Fatalf("calls=%d tasks=%v", source.calls, reg.tasks)
	}
}
