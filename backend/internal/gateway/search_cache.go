package gateway

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strconv"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/nexusflow/nexusflow/backend/internal/webhook"
)

// SearchResultCache caches /v1/search responses. Invalidation is version based:
// every index mutation bumps the KB version, so older cache entries are never
// read again and simply expire.
//
// Get returns the version it read so Set can write under the same version: a
// mutation between the lookup and the write then leaves the new entry
// unreachable instead of persisting stale results under the fresh version.
type SearchResultCache interface {
	Get(ctx context.Context, tenantID, indexID string, request []byte) (payload []byte, version int64, ok bool)
	Set(ctx context.Context, tenantID, indexID string, version int64, request, payload []byte)
	Invalidate(ctx context.Context, tenantID, indexID string)
}

// RedisSearchCache stores search responses in Redis with a short TTL.
type RedisSearchCache struct {
	rdb *redis.Client
	ttl time.Duration
}

// NewRedisSearchCache connects to Redis. An empty address returns (nil, nil)
// so callers can leave caching disabled.
func NewRedisSearchCache(addr string, ttl time.Duration) (*RedisSearchCache, error) {
	if addr == "" {
		return nil, nil
	}
	rdb := redis.NewClient(&redis.Options{Addr: addr})
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := rdb.Ping(ctx).Err(); err != nil {
		_ = rdb.Close()
		return nil, err
	}
	if ttl <= 0 {
		ttl = 30 * time.Second
	}
	return &RedisSearchCache{rdb: rdb, ttl: ttl}, nil
}

func searchCacheVersionKey(tenantID, indexID string) string {
	return "nexusflow:search:ver:" + tenantID + ":" + indexID
}

func searchCacheKey(tenantID, indexID string, version int64, request []byte) string {
	sum := sha256.Sum256(request)
	return fmt.Sprintf("nexusflow:search:%s:%s:%d:%s",
		tenantID, indexID, version, hex.EncodeToString(sum[:16]))
}

func (c *RedisSearchCache) version(ctx context.Context, tenantID, indexID string) int64 {
	raw, err := c.rdb.Get(ctx, searchCacheVersionKey(tenantID, indexID)).Result()
	if err != nil {
		return 0
	}
	version, _ := strconv.ParseInt(raw, 10, 64)
	return version
}

func (c *RedisSearchCache) Get(
	ctx context.Context, tenantID, indexID string, request []byte,
) ([]byte, int64, bool) {
	version := c.version(ctx, tenantID, indexID)
	key := searchCacheKey(tenantID, indexID, version, request)
	data, err := c.rdb.Get(ctx, key).Bytes()
	if err != nil {
		return nil, version, false
	}
	return data, version, true
}

func (c *RedisSearchCache) Set(
	ctx context.Context, tenantID, indexID string, version int64, request, payload []byte,
) {
	key := searchCacheKey(tenantID, indexID, version, request)
	c.rdb.Set(ctx, key, payload, c.ttl)
}

// Invalidate bumps the KB version so every cached entry for it stops matching.
func (c *RedisSearchCache) Invalidate(ctx context.Context, tenantID, indexID string) {
	c.rdb.Incr(ctx, searchCacheVersionKey(tenantID, indexID))
}

// invalidateSearchCache is a best-effort hook for index mutations.
func (g *Gateway) invalidateSearchCache(ctx context.Context, tenantID, indexID string) {
	if g.searchCache == nil || indexID == "" {
		return
	}
	g.searchCache.Invalidate(ctx, tenantID, indexID)
}

// invalidateFromEvent refreshes a KB cache when an indexing task finishes.
// Uploads bump the version at enqueue time, but a search served and cached
// while indexing was still running would otherwise stay stale until TTL.
func (g *Gateway) invalidateFromEvent(evt webhook.Event) {
	switch evt.Type {
	case webhook.EventIndexCompleted, webhook.EventTaskCompleted, webhook.EventTaskFailed:
	default:
		return
	}
	kbID := ""
	if evt.Payload != nil {
		kbID, _ = evt.Payload["kb_id"].(string)
	}
	if kbID == "" {
		return
	}
	g.invalidateSearchCache(context.Background(), evt.TenantID, kbID)
}
