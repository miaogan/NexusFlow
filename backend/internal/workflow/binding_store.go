package workflow

import (
	"context"
	"database/sql"
	"fmt"
	"sync"
	"time"
)

// Binding purposes. A knowledge base can bind one published workflow per
// purpose: chat augments every question, ingest runs after a file is indexed.
const (
	BindingPurposeChat   = "chat"
	BindingPurposeIngest = "ingest"
)

// BindingPurposeAllowed reports whether purpose is a supported runtime hook.
func BindingPurposeAllowed(purpose string) bool {
	return purpose == BindingPurposeChat || purpose == BindingPurposeIngest
}

// Binding maps one knowledge base purpose to a published workflow definition.
// Publishing is re-checked at runtime, so an unpublished definition is skipped
// without losing the binding.
type Binding struct {
	TenantID     string    `json:"tenant_id"`
	KBID         string    `json:"kb_id"`
	Purpose      string    `json:"purpose"`
	DefinitionID string    `json:"definition_id"`
	UpdatedBy    string    `json:"updated_by,omitempty"`
	UpdatedAt    time.Time `json:"updated_at"`
}

// BindingStore persists per-KB workflow bindings.
type BindingStore interface {
	List(ctx context.Context, tenantID string) ([]*Binding, error)
	Get(ctx context.Context, tenantID, kbID, purpose string) (*Binding, bool, error)
	Put(ctx context.Context, binding *Binding) error
	Delete(ctx context.Context, tenantID, kbID, purpose string) (bool, error)
	DeleteByDefinition(ctx context.Context, tenantID, definitionID string) error
}

// BindingStoreFor reuses the run store database when available, otherwise
// keeps bindings in process memory.
func BindingStoreFor(runStore RunStore) BindingStore {
	if provider, ok := runStore.(bindingStoreProvider); ok {
		return provider.Bindings()
	}
	return NewMemoryBindingStore()
}

type bindingStoreProvider interface {
	Bindings() BindingStore
}

// MemoryBindingStore keeps bindings in process memory (dev-all / tests).
type MemoryBindingStore struct {
	mu    sync.RWMutex
	items map[string]*Binding
}

func NewMemoryBindingStore() *MemoryBindingStore {
	return &MemoryBindingStore{items: make(map[string]*Binding)}
}

func memoryBindingKey(tenantID, kbID, purpose string) string {
	return tenantID + "\x00" + kbID + "\x00" + purpose
}

func (s *MemoryBindingStore) List(_ context.Context, tenantID string) ([]*Binding, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]*Binding, 0)
	for _, binding := range s.items {
		if binding.TenantID == tenantID {
			clone := *binding
			out = append(out, &clone)
		}
	}
	return out, nil
}

func (s *MemoryBindingStore) Get(_ context.Context, tenantID, kbID, purpose string) (*Binding, bool, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	binding, ok := s.items[memoryBindingKey(tenantID, kbID, purpose)]
	if !ok {
		return nil, false, nil
	}
	clone := *binding
	return &clone, true, nil
}

func (s *MemoryBindingStore) Put(_ context.Context, binding *Binding) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	clone := *binding
	s.items[memoryBindingKey(binding.TenantID, binding.KBID, binding.Purpose)] = &clone
	return nil
}

func (s *MemoryBindingStore) Delete(_ context.Context, tenantID, kbID, purpose string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := memoryBindingKey(tenantID, kbID, purpose)
	if _, ok := s.items[key]; !ok {
		return false, nil
	}
	delete(s.items, key)
	return true, nil
}

func (s *MemoryBindingStore) DeleteByDefinition(_ context.Context, tenantID, definitionID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for key, binding := range s.items {
		if binding.TenantID == tenantID && binding.DefinitionID == definitionID {
			delete(s.items, key)
		}
	}
	return nil
}

// ---------- Postgres ----------

// Bindings exposes the binding view of the shared workflow database.
func (s *PostgresRunStore) Bindings() BindingStore {
	return &postgresBindingStore{db: s.db}
}

type postgresBindingStore struct {
	db *sql.DB
}

func (s *postgresBindingStore) List(ctx context.Context, tenantID string) ([]*Binding, error) {
	rows, err := s.db.QueryContext(
		ctx,
		`SELECT tenant_id, kb_id, purpose, definition_id, COALESCE(updated_by, ''), updated_at
		 FROM workflow_bindings WHERE tenant_id = $1 ORDER BY updated_at DESC`,
		tenantID,
	)
	if err != nil {
		return nil, fmt.Errorf("list workflow bindings: %w", err)
	}
	defer rows.Close()
	out := make([]*Binding, 0)
	for rows.Next() {
		binding, err := scanBinding(rows.Scan)
		if err != nil {
			return nil, err
		}
		out = append(out, binding)
	}
	return out, rows.Err()
}

func (s *postgresBindingStore) Get(ctx context.Context, tenantID, kbID, purpose string) (*Binding, bool, error) {
	row := s.db.QueryRowContext(
		ctx,
		`SELECT tenant_id, kb_id, purpose, definition_id, COALESCE(updated_by, ''), updated_at
		 FROM workflow_bindings WHERE tenant_id = $1 AND kb_id = $2 AND purpose = $3`,
		tenantID, kbID, purpose,
	)
	binding, err := scanBinding(row.Scan)
	if err == sql.ErrNoRows {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	return binding, true, nil
}

func (s *postgresBindingStore) Put(ctx context.Context, binding *Binding) error {
	_, err := s.db.ExecContext(
		ctx,
		`INSERT INTO workflow_bindings (
			tenant_id, kb_id, purpose, definition_id, updated_by, updated_at
		) VALUES ($1,$2,$3,$4,$5,$6)
		ON CONFLICT (tenant_id, kb_id, purpose) DO UPDATE SET
			definition_id = EXCLUDED.definition_id,
			updated_by = EXCLUDED.updated_by,
			updated_at = EXCLUDED.updated_at`,
		binding.TenantID, binding.KBID, binding.Purpose, binding.DefinitionID,
		binding.UpdatedBy, binding.UpdatedAt,
	)
	if err != nil {
		return fmt.Errorf("upsert workflow binding: %w", err)
	}
	return nil
}

func (s *postgresBindingStore) Delete(ctx context.Context, tenantID, kbID, purpose string) (bool, error) {
	res, err := s.db.ExecContext(
		ctx,
		`DELETE FROM workflow_bindings WHERE tenant_id = $1 AND kb_id = $2 AND purpose = $3`,
		tenantID, kbID, purpose,
	)
	if err != nil {
		return false, fmt.Errorf("delete workflow binding: %w", err)
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return false, err
	}
	return affected > 0, nil
}

func (s *postgresBindingStore) DeleteByDefinition(ctx context.Context, tenantID, definitionID string) error {
	_, err := s.db.ExecContext(
		ctx,
		`DELETE FROM workflow_bindings WHERE tenant_id = $1 AND definition_id = $2`,
		tenantID, definitionID,
	)
	if err != nil {
		return fmt.Errorf("delete workflow bindings by definition: %w", err)
	}
	return nil
}

func scanBinding(scan scanner) (*Binding, error) {
	var binding Binding
	if err := scan(
		&binding.TenantID, &binding.KBID, &binding.Purpose,
		&binding.DefinitionID, &binding.UpdatedBy, &binding.UpdatedAt,
	); err != nil {
		return nil, err
	}
	return &binding, nil
}
