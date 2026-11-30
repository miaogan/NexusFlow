// Package guardrailstore persists per-tenant guardrail policies and audit
// events. It is optional: when no database is configured the rule engine keeps
// using the file policy and only writes structured logs.
package guardrailstore

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"
	"github.com/nexusflow/nexusflow/backend/internal/llmgateway"
)

// Store is a PostgreSQL-backed guardrail policy and event store.
type Store struct {
	db *sql.DB
}

// PolicyRecord is one tenant policy row.
type PolicyRecord struct {
	TenantID  string
	Mode      string
	Policy    json.RawMessage
	Version   string
	UpdatedBy string
	UpdatedAt time.Time
	Found     bool
}

// EventRecord is one persisted guardrail verdict.
type EventRecord struct {
	ID            int64     `json:"id"`
	TS            time.Time `json:"ts"`
	TenantID      string    `json:"tenant_id"`
	TraceID       string    `json:"trace_id"`
	Direction     string    `json:"direction"`
	Surface       string    `json:"surface"`
	Mode          string    `json:"mode"`
	Action        string    `json:"action"`
	Categories    []string  `json:"categories"`
	MaxScore      float64   `json:"max_score"`
	Detector      string    `json:"detector"`
	LatencyMs     int       `json:"latency_ms"`
	TextChars     int       `json:"text_chars"`
	Truncated     bool      `json:"truncated"`
	Degraded      bool      `json:"degraded"`
	PolicyVersion string    `json:"policy_version"`
}

// Stats aggregates recent verdicts for the console.
type Stats struct {
	Total      int64            `json:"total"`
	Allow      int64            `json:"allow"`
	Block      int64            `json:"block"`
	Review     int64            `json:"review"`
	Mask       int64            `json:"mask"`
	ByCategory map[string]int64 `json:"by_category"`
}

var schemaStatements = []string{
	`CREATE TABLE IF NOT EXISTS guardrail_policies (
    tenant_id    VARCHAR(64) PRIMARY KEY,
    mode         VARCHAR(16) NOT NULL DEFAULT 'observe',
    policy       JSONB       NOT NULL DEFAULT '{}'::jsonb,
    version      VARCHAR(64) NOT NULL DEFAULT '',
    updated_by   VARCHAR(64) NOT NULL DEFAULT '',
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
)`,
	`CREATE TABLE IF NOT EXISTS guardrail_events (
    id             BIGSERIAL PRIMARY KEY,
    ts             TIMESTAMPTZ NOT NULL DEFAULT now(),
    tenant_id      VARCHAR(64) NOT NULL DEFAULT 'default',
    trace_id       VARCHAR(64) NOT NULL DEFAULT '',
    direction      VARCHAR(8)  NOT NULL,
    surface        VARCHAR(32) NOT NULL,
    mode           VARCHAR(16) NOT NULL,
    action         VARCHAR(16) NOT NULL,
    categories     JSONB       NOT NULL DEFAULT '[]'::jsonb,
    max_score      REAL        NOT NULL DEFAULT 0,
    detector       VARCHAR(64) NOT NULL DEFAULT '',
    latency_ms     INT         NOT NULL DEFAULT 0,
    text_hash      CHAR(64)    NOT NULL DEFAULT '',
    text_chars     INT         NOT NULL DEFAULT 0,
    truncated      BOOLEAN     NOT NULL DEFAULT false,
    degraded       BOOLEAN     NOT NULL DEFAULT false,
    policy_version VARCHAR(64) NOT NULL DEFAULT ''
)`,
	`CREATE INDEX IF NOT EXISTS idx_guardrail_events_tenant_ts
    ON guardrail_events (tenant_id, ts DESC)`,
	`CREATE INDEX IF NOT EXISTS idx_guardrail_events_action_ts
    ON guardrail_events (action, ts DESC)`,
}

// Open connects to PostgreSQL and ensures the guardrail schema exists.
func Open(ctx context.Context, dsn string) (*Store, error) {
	dsn = strings.TrimSpace(dsn)
	if dsn == "" {
		return nil, errors.New("guardrail database URL is empty")
	}
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(8)
	db.SetMaxIdleConns(4)
	db.SetConnMaxLifetime(30 * time.Minute)
	pingCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := db.PingContext(pingCtx); err != nil {
		db.Close()
		return nil, err
	}
	store := &Store{db: db}
	if err := store.ensureSchema(ctx); err != nil {
		db.Close()
		return nil, err
	}
	return store, nil
}

func (s *Store) ensureSchema(ctx context.Context) error {
	for _, statement := range schemaStatements {
		if _, err := s.db.ExecContext(ctx, statement); err != nil {
			return fmt.Errorf("create guardrail schema: %w", err)
		}
	}
	return nil
}

// Close releases the database handle.
func (s *Store) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.Close()
}

// GetPolicy returns one tenant policy. Found is false when the tenant inherits.
func (s *Store) GetPolicy(ctx context.Context, tenant string) (PolicyRecord, error) {
	record := PolicyRecord{TenantID: tenant}
	row := s.db.QueryRowContext(ctx, `
        SELECT tenant_id, mode, policy, version, updated_by, updated_at
        FROM guardrail_policies WHERE tenant_id = $1`, tenant)
	var policy []byte
	err := row.Scan(&record.TenantID, &record.Mode, &policy, &record.Version, &record.UpdatedBy, &record.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return record, nil
	}
	if err != nil {
		return record, err
	}
	record.Policy = policy
	record.Found = true
	return record, nil
}

// PolicyJSON implements llmgateway.TenantPolicyProvider.
func (s *Store) PolicyJSON(ctx context.Context, tenant string) ([]byte, string, bool, error) {
	record, err := s.GetPolicy(ctx, tenant)
	if err != nil || !record.Found {
		return nil, "", false, err
	}
	return record.Policy, record.Version, true, nil
}

// UpsertPolicy stores a tenant policy override.
func (s *Store) UpsertPolicy(ctx context.Context, tenant, mode, version, updatedBy string, policy []byte) error {
	_, err := s.db.ExecContext(ctx, `
        INSERT INTO guardrail_policies (tenant_id, mode, policy, version, updated_by, updated_at)
        VALUES ($1, $2, $3, $4, $5, now())
        ON CONFLICT (tenant_id) DO UPDATE SET
            mode = EXCLUDED.mode,
            policy = EXCLUDED.policy,
            version = EXCLUDED.version,
            updated_by = EXCLUDED.updated_by,
            updated_at = now()`,
		tenant, mode, policy, version, updatedBy)
	return err
}

// DeletePolicy removes a tenant override so it inherits the global policy.
func (s *Store) DeletePolicy(ctx context.Context, tenant string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM guardrail_policies WHERE tenant_id = $1`, tenant)
	return err
}

// RecordGuardrailEvent implements llmgateway.GuardrailEventSink.
func (s *Store) RecordGuardrailEvent(ctx context.Context, event llmgateway.GuardrailEvent) error {
	categories := event.Categories
	if categories == nil {
		categories = []string{}
	}
	encoded, err := json.Marshal(categories)
	if err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx, `
        INSERT INTO guardrail_events (
            tenant_id, trace_id, direction, surface, mode, action, categories,
            max_score, detector, latency_ms, text_hash, text_chars,
            truncated, degraded, policy_version
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
		event.TenantID, event.TraceID, event.Direction, event.Surface, event.Mode,
		event.Action, encoded, event.MaxScore, event.Detector, event.LatencyMs,
		event.TextHash, event.TextChars, event.Truncated, event.Degraded, event.PolicyVersion)
	return err
}

// ListEvents returns recent verdicts, optionally filtered by action.
func (s *Store) ListEvents(ctx context.Context, tenant string, limit int, action string) ([]EventRecord, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	query := `
        SELECT id, ts, tenant_id, trace_id, direction, surface, mode, action,
               categories, max_score, detector, latency_ms, text_chars,
               truncated, degraded, policy_version
        FROM guardrail_events WHERE tenant_id = $1`
	args := []any{tenant}
	if strings.TrimSpace(action) != "" {
		query += ` AND action = $2`
		args = append(args, strings.TrimSpace(action))
	}
	query += fmt.Sprintf(` ORDER BY ts DESC LIMIT %d`, limit)
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var events []EventRecord
	for rows.Next() {
		var event EventRecord
		var categories []byte
		if err := rows.Scan(
			&event.ID, &event.TS, &event.TenantID, &event.TraceID, &event.Direction,
			&event.Surface, &event.Mode, &event.Action, &categories, &event.MaxScore,
			&event.Detector, &event.LatencyMs, &event.TextChars, &event.Truncated,
			&event.Degraded, &event.PolicyVersion,
		); err != nil {
			return nil, err
		}
		_ = json.Unmarshal(categories, &event.Categories)
		events = append(events, event)
	}
	return events, rows.Err()
}

// Stats aggregates verdicts from the last window.
func (s *Store) Stats(ctx context.Context, tenant string, window time.Duration) (Stats, error) {
	if window <= 0 {
		window = 7 * 24 * time.Hour
	}
	since := time.Now().Add(-window)
	stats := Stats{ByCategory: map[string]int64{}}
	rows, err := s.db.QueryContext(ctx, `
        SELECT action, count(*) FROM guardrail_events
        WHERE tenant_id = $1 AND ts >= $2 GROUP BY action`, tenant, since)
	if err != nil {
		return stats, err
	}
	defer rows.Close()
	for rows.Next() {
		var action string
		var count int64
		if err := rows.Scan(&action, &count); err != nil {
			return stats, err
		}
		stats.Total += count
		switch action {
		case "allow":
			stats.Allow = count
		case "block":
			stats.Block = count
		case "review":
			stats.Review = count
		case "mask":
			stats.Mask = count
		}
	}
	if err := rows.Err(); err != nil {
		return stats, err
	}

	categoryRows, err := s.db.QueryContext(ctx, `
        SELECT category, count(*) FROM guardrail_events,
             jsonb_array_elements_text(
                 CASE WHEN jsonb_typeof(categories) = 'array' THEN categories ELSE '[]'::jsonb END
             ) AS category
        WHERE tenant_id = $1 AND ts >= $2 GROUP BY category`, tenant, since)
	if err != nil {
		return stats, err
	}
	defer categoryRows.Close()
	for categoryRows.Next() {
		var category string
		var count int64
		if err := categoryRows.Scan(&category, &count); err != nil {
			return stats, err
		}
		stats.ByCategory[category] = count
	}
	return stats, categoryRows.Err()
}
