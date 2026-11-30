package gateway

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/nexusflow/nexusflow/backend/internal/guardrailstore"
	"github.com/nexusflow/nexusflow/backend/internal/llmgateway"
	"github.com/nexusflow/nexusflow/backend/internal/tenant"
)

// GuardrailAdminStore is the persistence surface used by the admin API. It is
// an interface so handlers can be tested without a live PostgreSQL instance.
type GuardrailAdminStore interface {
	GetPolicy(ctx context.Context, tenant string) (guardrailstore.PolicyRecord, error)
	UpsertPolicy(ctx context.Context, tenant, mode, version, updatedBy string, policy []byte) error
	DeletePolicy(ctx context.Context, tenant string) error
	ListEvents(ctx context.Context, tenant string, limit int, action string) ([]guardrailstore.EventRecord, error)
	Stats(ctx context.Context, tenant string, window time.Duration) (guardrailstore.Stats, error)
}

// fallbackPolicy returns the global policy file shared with llm-gateway, or the
// built-in policy when no file was mounted.
func (g *Gateway) fallbackPolicy() []byte {
	if len(g.guardrailPolicy) > 0 {
		return g.guardrailPolicy
	}
	return llmgateway.DefaultPolicyJSON()
}

func (g *Gateway) requireGuardrailStore(c *gin.Context) bool {
	if g.guardrail == nil {
		c.JSON(http.StatusServiceUnavailable, gin.H{
			"error": "guardrail store not configured (set GUARDRAIL_DATABASE_URL)",
		})
		return false
	}
	return true
}

// getGuardrailPolicy returns the tenant override, or an inherit marker.
func (g *Gateway) getGuardrailPolicy(c *gin.Context) {
	if !g.requireGuardrailStore(c) {
		return
	}
	principal, _ := tenant.From(c.Request.Context())
	record, err := g.guardrail.GetPolicy(c.Request.Context(), principal.TenantID)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "load guardrail policy: " + err.Error()})
		return
	}
	if !record.Found {
		c.JSON(http.StatusOK, gin.H{
			"tenant_id":      principal.TenantID,
			"found":          false,
			"mode":           "inherit",
			"default_policy": json.RawMessage(g.fallbackPolicy()),
		})
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"tenant_id":  record.TenantID,
		"found":      true,
		"mode":       record.Mode,
		"policy":     json.RawMessage(record.Policy),
		"version":    record.Version,
		"updated_by": record.UpdatedBy,
		"updated_at": record.UpdatedAt,
	})
}

type guardrailPolicyRequest struct {
	Mode    string          `json:"mode"`
	Policy  json.RawMessage `json:"policy"`
	Version string          `json:"version"`
}

// updateGuardrailPolicy validates and stores a tenant policy override.
func (g *Gateway) updateGuardrailPolicy(c *gin.Context) {
	if !g.requireGuardrailStore(c) {
		return
	}
	principal, _ := tenant.From(c.Request.Context())
	var request guardrailPolicyRequest
	if err := c.ShouldBindJSON(&request); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid json: " + err.Error()})
		return
	}
	mode := strings.ToLower(strings.TrimSpace(request.Mode))
	if mode == "" {
		mode = "observe"
	}
	switch mode {
	case "off", "observe", "enforce":
	default:
		c.JSON(http.StatusBadRequest, gin.H{"error": "mode must be off, observe or enforce"})
		return
	}
	version := strings.TrimSpace(request.Version)
	if version == "" {
		version = time.Now().UTC().Format("20060102T150405Z")
	}
	policy, err := applyPolicyMeta(request.Policy, mode, version)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid policy: " + err.Error()})
		return
	}
	if err := llmgateway.ValidatePolicyJSON(policy); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid policy: " + err.Error()})
		return
	}
	if err := g.guardrail.UpsertPolicy(c.Request.Context(), principal.TenantID, mode, version, principal.UserID, policy); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "save guardrail policy: " + err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"tenant_id": principal.TenantID,
		"mode":      mode,
		"version":   version,
		"policy":    json.RawMessage(policy),
	})
}

// deleteGuardrailPolicy removes the override so the tenant inherits global.
func (g *Gateway) deleteGuardrailPolicy(c *gin.Context) {
	if !g.requireGuardrailStore(c) {
		return
	}
	principal, _ := tenant.From(c.Request.Context())
	if err := g.guardrail.DeletePolicy(c.Request.Context(), principal.TenantID); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "delete guardrail policy: " + err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"tenant_id": principal.TenantID, "found": false, "mode": "inherit"})
}

// scanGuardrailText runs a dry-run against the tenant policy or the built-in one.
func (g *Gateway) scanGuardrailText(c *gin.Context) {
	principal, _ := tenant.From(c.Request.Context())
	var request struct {
		Text      string `json:"text"`
		Direction string `json:"direction"`
	}
	if err := c.ShouldBindJSON(&request); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid json: " + err.Error()})
		return
	}
	if strings.TrimSpace(request.Text) == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "text is required"})
		return
	}
	policy := g.fallbackPolicy()
	if g.guardrail != nil {
		record, err := g.guardrail.GetPolicy(c.Request.Context(), principal.TenantID)
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "load guardrail policy: " + err.Error()})
			return
		}
		if record.Found {
			policy = record.Policy
		}
	}
	guard, err := llmgateway.NewGuardFromPolicyJSON(policy, llmgateway.GuardOptions{
		Mode:   "enforce",
		Logger: g.logger,
	})
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "compile policy: " + err.Error()})
		return
	}
	direction := llmgateway.DirectionInput
	if strings.EqualFold(strings.TrimSpace(request.Direction), string(llmgateway.DirectionOutput)) {
		direction = llmgateway.DirectionOutput
	}
	verdict := guard.CheckText(request.Text, direction)
	c.JSON(http.StatusOK, gin.H{
		"action":         string(verdict.Action),
		"mode":           verdict.Mode,
		"categories":     verdict.Hits,
		"policy_version": verdict.PolicyVersion,
		"masked_text":    verdict.MaskedText,
		"truncated":      verdict.Truncated,
	})
}

// listGuardrailEvents returns recent verdicts for the current tenant.
func (g *Gateway) listGuardrailEvents(c *gin.Context) {
	if !g.requireGuardrailStore(c) {
		return
	}
	principal, _ := tenant.From(c.Request.Context())
	limit, _ := strconv.Atoi(c.Query("limit"))
	events, err := g.guardrail.ListEvents(
		c.Request.Context(),
		principal.TenantID,
		limit,
		c.Query("action"),
	)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "list guardrail events: " + err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"events": events})
}

// guardrailStats aggregates verdicts from the last seven days.
func (g *Gateway) guardrailStats(c *gin.Context) {
	if !g.requireGuardrailStore(c) {
		return
	}
	principal, _ := tenant.From(c.Request.Context())
	stats, err := g.guardrail.Stats(c.Request.Context(), principal.TenantID, 7*24*time.Hour)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "guardrail stats: " + err.Error()})
		return
	}
	c.JSON(http.StatusOK, stats)
}

func applyPolicyMeta(policy []byte, mode, version string) ([]byte, error) {
	if len(strings.TrimSpace(string(policy))) == 0 {
		return nil, errPolicyEmpty
	}
	var object map[string]any
	if err := json.Unmarshal(policy, &object); err != nil {
		return nil, err
	}
	object["mode"] = mode
	object["version"] = version
	return json.Marshal(object)
}

type policyError string

func (e policyError) Error() string { return string(e) }

const errPolicyEmpty policyError = "policy is required"
