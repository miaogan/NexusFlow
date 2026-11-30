package gateway

import (
	"context"
	"net/http"
	"testing"

	pb "github.com/nexusflow/nexusflow/backend/pb/vectorization/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type fakeSearchCache struct {
	entries       map[string][]byte
	gets          int
	sets          int
	invalidations int
}

func newFakeSearchCache() *fakeSearchCache {
	return &fakeSearchCache{entries: map[string][]byte{}}
}

func (f *fakeSearchCache) key(tenantID, indexID string, request []byte) string {
	return tenantID + "|" + indexID + "|" + string(request)
}

func (f *fakeSearchCache) Get(_ context.Context, tenantID, indexID string, request []byte) ([]byte, bool) {
	f.gets++
	data, ok := f.entries[f.key(tenantID, indexID, request)]
	return data, ok
}

func (f *fakeSearchCache) Set(_ context.Context, tenantID, indexID string, request, payload []byte) {
	f.sets++
	f.entries[f.key(tenantID, indexID, request)] = payload
}

func (f *fakeSearchCache) Invalidate(_ context.Context, _, _ string) {
	f.invalidations++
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
