package gateway

import (
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/nexusflow/nexusflow/backend/internal/tenant"
	pb "github.com/nexusflow/nexusflow/backend/pb/vectorization/v1"
)

// kbDefaultWorkflows returns the optional workflow defaults configured on a
// knowledge base. Identity failures are ignored: defaults only improve UX and
// must never break upload or chat.
func (g *Gateway) kbDefaultWorkflows(c *gin.Context, kbID string) (string, string) {
	if g.knowledgeBases == nil || strings.TrimSpace(kbID) == "" {
		return "", ""
	}
	ctx, _ := g.callerContext(c)
	res, err := g.knowledgeBases.GetKnowledgeBase(ctx, &pb.GetKnowledgeBaseRequest{Id: kbID})
	if err != nil || res.GetKnowledgeBase() == nil {
		return "", ""
	}
	kb := res.GetKnowledgeBase()
	return strings.TrimSpace(kb.GetDefaultIngestWorkflowId()),
		strings.TrimSpace(kb.GetDefaultChatWorkflowId())
}

// defaultIngestWorkflow resolves a KB default only when it is still a usable
// published ingest workflow; otherwise the system pipeline is used silently.
func (g *Gateway) defaultIngestWorkflow(c *gin.Context, kbID string) *workflowDefinitionSummary {
	workflowID, _ := g.kbDefaultWorkflows(c, kbID)
	if workflowID == "" {
		return nil
	}
	principal, _ := tenant.From(c.Request.Context())
	def, ok := g.fetchWorkflowDefinition(
		c.Request.Context(), principal.TenantID, principal.UserID, workflowID,
	)
	if !ok || def.Status != "published" || def.Category != "ingest" {
		return nil
	}
	parseIDs := make([]string, 0, 1)
	indexIDs := make(map[string]bool, 1)
	for _, node := range def.DAG.Nodes {
		switch node.Type {
		case "parse":
			parseIDs = append(parseIDs, node.ID)
		case "index":
			indexIDs[node.ID] = true
		}
	}
	if len(parseIDs) == 0 || len(indexIDs) == 0 || !graphReachable(def, parseIDs, indexIDs) {
		return nil
	}
	return def
}

// defaultChatWorkflowID returns a KB default only when it is a published chat
// workflow; invalid defaults are ignored.
func (g *Gateway) defaultChatWorkflowID(c *gin.Context, kbID string) string {
	_, workflowID := g.kbDefaultWorkflows(c, kbID)
	if workflowID == "" {
		return ""
	}
	principal, _ := tenant.From(c.Request.Context())
	def, ok := g.fetchWorkflowDefinition(
		c.Request.Context(), principal.TenantID, principal.UserID, workflowID,
	)
	if !ok || def.Status != "published" || def.Category != "chat" {
		return ""
	}
	return workflowID
}
