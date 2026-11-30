package tracing

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

const (
	// traceIndexKey is a sorted set of recent trace ids scored by completion time.
	traceIndexKey = "nexusflow:traces:index"
	traceSpansFmt = "nexusflow:trace:%s:spans"
	traceScoreFmt = "nexusflow:trace:%s:scores"
	maxRedisTrace = 500
)

// RedisTracer records spans in Redis so the gateway and the query service can
// share traces across processes. It backs the console trace viewer in the
// Compose/Kubernetes topology, where a MemoryTracer cannot see spans produced
// by another service.
type RedisTracer struct {
	rdb    *redis.Client
	ttl    time.Duration
	logger *slog.Logger
}

// NewRedisTracer connects to Redis and verifies the connection before use.
func NewRedisTracer(addr string, ttl time.Duration, logger *slog.Logger) (*RedisTracer, error) {
	rdb := redis.NewClient(&redis.Options{Addr: addr})
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := rdb.Ping(ctx).Err(); err != nil {
		_ = rdb.Close()
		return nil, err
	}
	if ttl <= 0 {
		ttl = 30 * time.Minute
	}
	if logger == nil {
		logger = slog.Default()
	}
	return &RedisTracer{rdb: rdb, ttl: ttl, logger: logger}, nil
}

func (t *RedisTracer) Start(ctx context.Context, name string, opts ...StartOption) (Span, context.Context) {
	ctx, traceID := EnsureTraceID(ctx)

	cfg := &startConfig{}
	for _, o := range opts {
		o(cfg)
	}

	parent := spanFromContext(ctx)
	data := &SpanData{
		TraceID:    traceID,
		SpanID:     NewID(),
		Name:       name,
		StartTime:  time.Now(),
		Status:     StatusUnset,
		Input:      cfg.input,
		Attributes: cfg.attributes,
	}
	if parent != nil {
		data.ParentID = parent.SpanID()
	}

	s := &redisSpan{tracer: t, data: data}
	return s, withSpan(ctx, s)
}

func (t *RedisTracer) AddScore(_ context.Context, traceID, name string, value float64, comment string) error {
	encoded, err := json.Marshal(Score{TraceID: traceID, Name: name, Value: value, Comment: comment, Ts: time.Now()})
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	key := fmt.Sprintf(traceScoreFmt, traceID)
	pipe := t.rdb.TxPipeline()
	pipe.RPush(ctx, key, encoded)
	pipe.Expire(ctx, key, t.ttl)
	_, err = pipe.Exec(ctx)
	return err
}

// Traces returns the most recent traces newest-first.
func (t *RedisTracer) Traces() []*Trace {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	ids, err := t.rdb.ZRevRange(ctx, traceIndexKey, 0, 49).Result()
	if err != nil {
		t.logger.Warn("list traces failed", "error", err)
		return []*Trace{}
	}
	out := make([]*Trace, 0, len(ids))
	for _, id := range ids {
		if tr, ok := t.trace(ctx, id); ok {
			out = append(out, tr)
		}
	}
	return out
}

// Trace returns a single recorded trace, if present.
func (t *RedisTracer) Trace(id string) (*Trace, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	return t.trace(ctx, id)
}

func (t *RedisTracer) trace(ctx context.Context, id string) (*Trace, bool) {
	raw, err := t.rdb.LRange(ctx, fmt.Sprintf(traceSpansFmt, id), 0, -1).Result()
	if err != nil {
		t.logger.Warn("load trace spans failed", "trace", id, "error", err)
		return nil, false
	}
	if len(raw) == 0 {
		return nil, false
	}
	tr := &Trace{ID: id, Spans: make([]*SpanData, 0, len(raw)), Scores: []Score{}}
	for _, item := range raw {
		var span SpanData
		if err := json.Unmarshal([]byte(item), &span); err != nil {
			continue
		}
		copied := span
		tr.Spans = append(tr.Spans, &copied)
		if tr.Root == nil && copied.ParentID == "" {
			tr.Root = &copied
		}
	}
	if scores, err := t.rdb.LRange(ctx, fmt.Sprintf(traceScoreFmt, id), 0, -1).Result(); err == nil {
		for _, item := range scores {
			var score Score
			if err := json.Unmarshal([]byte(item), &score); err == nil {
				tr.Scores = append(tr.Scores, score)
			}
		}
	}
	return tr, true
}

func (t *RedisTracer) Shutdown(context.Context) error { return t.rdb.Close() }

func (t *RedisTracer) persist(data *SpanData) {
	encoded, err := json.Marshal(data)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	key := fmt.Sprintf(traceSpansFmt, data.TraceID)
	pipe := t.rdb.Pipeline()
	pipe.RPush(ctx, key, encoded)
	pipe.Expire(ctx, key, t.ttl)
	pipe.ZAdd(ctx, traceIndexKey, redis.Z{
		Score:  float64(data.EndTime.UnixMilli()),
		Member: data.TraceID,
	})
	pipe.ZRemRangeByRank(ctx, traceIndexKey, 0, -maxRedisTrace-1)
	if _, err := pipe.Exec(ctx); err != nil {
		t.logger.Warn("persist trace span failed", "trace", data.TraceID, "error", err)
	}
}

type redisSpan struct {
	tracer *RedisTracer
	data   *SpanData
	once   sync.Once
}

func (s *redisSpan) TraceID() string  { return s.data.TraceID }
func (s *redisSpan) SpanID() string   { return s.data.SpanID }
func (s *redisSpan) ParentID() string { return s.data.ParentID }
func (s *redisSpan) Name() string     { return s.data.Name }

func (s *redisSpan) SetInput(v any)                 { s.data.Input = v }
func (s *redisSpan) SetOutput(v any)                { s.data.Output = v }
func (s *redisSpan) SetAttributes(m map[string]any) { s.data.Attributes = m }
func (s *redisSpan) SetStatus(status SpanStatus, msg string) {
	s.data.Status = status
	s.data.StatusMsg = msg
}
func (s *redisSpan) RecordError(err error) {
	if err == nil {
		return
	}
	s.data.Status = StatusError
	s.data.StatusMsg = err.Error()
}

func (s *redisSpan) End() {
	s.once.Do(func() {
		s.data.EndTime = time.Now()
		if s.data.Status == StatusUnset {
			s.data.Status = StatusOK
		}
		s.tracer.persist(s.data)
	})
}
