package gateway

import (
	"context"
	"net/http"
	"strconv"
	"testing"

	"github.com/nexusflow/nexusflow/backend/internal/webhook"
	pb "github.com/nexusflow/nexusflow/backend/pb/vectorization/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type fakeSearchCache struct {
	entries       map[string][]byte
	version       int64
	gets          int
	sets          int
	invalidations int
}

func newFakeSearchCache() *fakeSearchCache {
	return &fakeSearchCache{entries: map[string][]byte{}}
}

func (f *fakeSearchCache) key(tenantID, indexID string, version int64, request []byte) string {
	return tenantID + "|" + indexID + "|" + strconv.FormatInt(version, 10) + "|" + string(request)
}

func (f *fakeSearchCache) Get(
	_ context.Context, tenantID, indexID string, request []byte,
) ([]byte, int64, bool) {
	f.gets++
	data, ok := f.entries[f.key(tenantID, indexID, f.version, request)]
	return data, f.version, ok
}

func (f *fakeSearchCache) Set(
	_ context.Context, tenantID, indexID string, version int64, request, payload []byte,
) {
	f.sets++
	f.entries[f.key(tenantID, indexID, version, request)] = payload
}

func (f *fakeSearchCache) Invalidate(_ context.Context, _, _ string) {
	f.invalidations++
	f.version++
	f.entries = map[string][]byte{}
}

func TestSearchCacheServesRepeatedQueries(t *testing.T) {
	g := newIdentityGateway(t)
	query := &countingQueryClient{}
	cache := newFakeSearchCache()
	g.query = query
	g.searchCache = cache
	h := g.Router()
	admin := loginToken(t, h, "admin", "admin123")

	body := map[string]any{"query": "三路召回", "final_top_n": 3}
	for i := 0; i < 2; i++ {
		w := call(t, h, http.MethodPost, "/v1/search", admin, body)
		if w.Code != http.StatusOK {
			t.Fatalf("search %d: %d %s", i, w.Code, w.Body.String())
		}
	}
	if query.calls != 1 {
		t.Fatalf("query service calls = %d, want 1 (second search served from cache)", query.calls)
	}
	if cache.sets != 1 {
		t.Fatalf("cache sets = %d, want 1", cache.sets)
	}
}

func TestUploadInvalidatesSearchCache(t *testing.T) {
	g := newIdentityGateway(t)
	g.ingestion = &recordingIngestionClient{}
	cache := newFakeSearchCache()
	g.searchCache = cache
	h := g.Router()
	admin := loginToken(t, h, "admin", "admin123")

	w := call(t, h, http.MethodPost, "/v1/files", admin, map[string]any{
		"file_name": "a.txt", "file_type": "txt",
	})
	if w.Code != http.StatusAccepted {
		t.Fatalf("upload: %d %s", w.Code, w.Body.String())
	}
	if cache.invalidations != 1 {
		t.Fatalf("invalidations = %d, want 1", cache.invalidations)
	}
}

func TestSearchCacheDoesNotPersistStaleResultAfterInvalidation(t *testing.T) {
	cache := newFakeSearchCache()
	ctx := context.Background()
	request := []byte(`{"query":"q"}`)

	_, version, hit := cache.Get(ctx, "t1", "default", request)
	if hit {
		t.Fatal("unexpected cache hit on empty cache")
	}
	// An index mutation lands between the search and its cache write.
	cache.Invalidate(ctx, "t1", "default")
	cache.Set(ctx, "t1", "default", version, request, []byte(`{"chunks":[]}`))

	if _, _, hit := cache.Get(ctx, "t1", "default", request); hit {
		t.Fatal("stale entry written under the old version must stay unreachable")
	}
}

func TestIndexCompletionEventInvalidatesSearchCache(t *testing.T) {
	g := newIdentityGateway(t)
	cache := newFakeSearchCache()
	g.searchCache = cache

	g.invalidateFromEvent(webhook.Event{
		Type:     webhook.EventTaskCompleted,
		TenantID: "t1",
		Payload:  map[string]any{"kb_id": "kb-1"},
	})
	if cache.invalidations != 1 {
		t.Fatalf("invalidations = %d, want 1", cache.invalidations)
	}
	g.invalidateFromEvent(webhook.Event{
		Type:     "unrelated.event",
		TenantID: "t1",
		Payload:  map[string]any{"kb_id": "kb-1"},
	})
	if cache.invalidations != 1 {
		t.Fatalf("unrelated event must not invalidate, got %d", cache.invalidations)
	}
}

func TestFeedbackInvalidatesSearchCache(t *testing.T) {
	g := newIdentityGateway(t)
	cache := newFakeSearchCache()
	g.searchCache = cache
	h := g.Router()
	admin := loginToken(t, h, "admin", "admin123")

	w := call(t, h, http.MethodPost, "/v1/feedback", admin, map[string]any{
		"trace_id": "tr-1", "value": 1, "kb_id": "kb-1",
	})
	if w.Code != http.StatusOK {
		t.Fatalf("feedback: %d %s", w.Code, w.Body.String())
	}
	if cache.invalidations != 1 {
		t.Fatalf("invalidations = %d, want 1", cache.invalidations)
	}
}

type countingQueryClient struct {
	calls int
}

func (c *countingQueryClient) Search(_ context.Context, _ *pb.SearchRequest, _ ...grpc.CallOption) (*pb.SearchResponse, error) {
	c.calls++
	return &pb.SearchResponse{
		Chunks: []*pb.RetrievedChunk{{ChunkId: "c1", Content: "NexusFlow", Score: 0.9}},
	}, nil
}

func (*countingQueryClient) Answer(context.Context, *pb.AnswerRequest, ...grpc.CallOption) (grpc.ServerStreamingClient[pb.AnswerChunk], error) {
	return nil, status.Error(codes.Unimplemented, "unused")
}
