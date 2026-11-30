package gateway

import (
	_ "embed"
	"fmt"
	"net/http"
	"os"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/nexusflow/nexusflow/backend/internal/identity"
	"github.com/nexusflow/nexusflow/backend/internal/tenant"
	pb "github.com/nexusflow/nexusflow/backend/pb/vectorization/v1"
)

// nexusflow_sdk.py 与网关一起编译分发，执行沙箱时注入到 /tmp/nexusflow_sdk.py。
//
//go:embed nexusflow_sdk.py
var sandboxSDKSource string

const sandboxCallbackToolSearch = "search.query"

// SandboxAuth validates a short-lived sandbox token. Regular user/API-key
// credentials are rejected here; the token only unlocks the callback routes.
func SandboxAuth(secret string) gin.HandlerFunc {
	return func(c *gin.Context) {
		raw := bearerToken(c.GetHeader("Authorization"))
		info, err := tenant.ParseSandboxToken(secret, raw)
		if err != nil {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{
				"error": "invalid sandbox token",
			})
			return
		}
		c.Request = c.Request.WithContext(
			tenant.With(c.Request.Context(), info.Principal),
		)
		c.Next()
	}
}

// sandboxCallbackBase is the address the sandbox process should reach.
// Operators set SANDBOX_CALLBACK_BASE_URL when the sandbox network differs
// from the gateway's public host.
func sandboxCallbackBase(c *gin.Context) string {
	if base := strings.TrimSpace(os.Getenv("SANDBOX_CALLBACK_BASE_URL")); base != "" {
		return strings.TrimRight(base, "/")
	}
	scheme := "http"
	if c.Request.TLS != nil || strings.EqualFold(c.GetHeader("X-Forwarded-Proto"), "https") {
		scheme = "https"
	}
	host := c.Request.Host
	if host == "" {
		host = "127.0.0.1:8080"
	}
	return scheme + "://" + host
}

func scopedKnowledgeBase(p tenant.Principal, requested string) (string, bool) {
	if len(p.KBIDs) == 0 {
		return "", false
	}
	requested = strings.TrimSpace(requested)
	if requested == "" {
		return p.KBIDs[0], true
	}
	for _, id := range p.KBIDs {
		if id == requested {
			return id, true
		}
	}
	return "", false
}

func scopedTool(p tenant.Principal, name string) bool {
	for _, item := range p.Tools {
		if item == name {
			return true
		}
	}
	return false
}

type sandboxSearchRequest struct {
	Query     string `json:"query" binding:"required"`
	TopK      int32  `json:"top_k"`
	FinalTopN int32  `json:"final_top_n"`
	KBID      string `json:"kb_id"`
}

// sandboxCallbackSearch lets sandbox code retrieve knowledge under its scope.
func (g *Gateway) sandboxCallbackSearch(c *gin.Context) {
	var body sandboxSearchRequest
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	p, _ := tenant.From(c.Request.Context())
	kbID, ok := scopedKnowledgeBase(p, body.KBID)
	if !ok {
		c.JSON(http.StatusForbidden, gin.H{
			"error": "sandbox token is not scoped to the requested knowledge base",
		})
		return
	}
	chunks, err := g.runSandboxSearch(c, p, kbID, body.Query, body.TopK, body.FinalTopN)
	if err != nil {
		c.JSON(http.StatusBadGateway, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{"chunks": chunks, "kb_id": kbID})
}

// sandboxCallbackTool dispatches a whitelisted tool call from sandbox code.
func (g *Gateway) sandboxCallbackTool(c *gin.Context) {
	name := strings.TrimSpace(c.Param("name"))
	p, _ := tenant.From(c.Request.Context())
	if !scopedTool(p, name) {
		c.JSON(http.StatusForbidden, gin.H{
			"error": "sandbox token is not scoped to tool " + name,
		})
		return
	}
	switch name {
	case sandboxCallbackToolSearch:
		var body sandboxSearchRequest
		if err := c.ShouldBindJSON(&body); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
			return
		}
		kbID, ok := scopedKnowledgeBase(p, body.KBID)
		if !ok {
			c.JSON(http.StatusForbidden, gin.H{
				"error": "sandbox token is not scoped to the requested knowledge base",
			})
			return
		}
		chunks, err := g.runSandboxSearch(
			c, p, kbID, body.Query, body.TopK, body.FinalTopN,
		)
		if err != nil {
			c.JSON(http.StatusBadGateway, gin.H{"error": err.Error()})
			return
		}
		c.JSON(http.StatusOK, gin.H{"chunks": chunks, "kb_id": kbID})
	default:
		c.JSON(http.StatusNotFound, gin.H{"error": "unsupported sandbox tool: " + name})
	}
}

func (g *Gateway) runSandboxSearch(
	c *gin.Context,
	p tenant.Principal,
	kbID, query string,
	topK, finalTopN int32,
) ([]gin.H, error) {
	if g.query == nil {
		return nil, fmt.Errorf("query service not configured")
	}
	query = strings.TrimSpace(query)
	if query == "" {
		return nil, fmt.Errorf("query is required")
	}
	if topK <= 0 {
		topK = 10
	}
	if finalTopN <= 0 {
		finalTopN = 5
	}
	routes := []*pb.RecallRoute{
		{Type: "vector", TopK: topK},
		{Type: "bm25", TopK: topK},
	}
	resp, err := g.query.Search(c.Request.Context(), &pb.SearchRequest{
		Query:     query,
		Routes:    routes,
		FinalTopN: finalTopN,
		KbId:      kbID,
		Filters: map[string]string{
			"kb_id":     kbID,
			"tenant_id": p.TenantID,
		},
	})
	if err != nil {
		return nil, err
	}
	chunks := make([]gin.H, 0, len(resp.GetChunks()))
	for _, ch := range resp.GetChunks() {
		chunks = append(chunks, gin.H{
			"chunk_id": ch.GetChunkId(),
			"content":  ch.GetContent(),
			"score":    ch.GetScore(),
			"meta":     ch.GetMeta(),
		})
	}
	return chunks, nil
}

// resolveSandboxScope validates the caller may read each knowledge base and
// converts logical KB IDs into the index IDs the query service expects.
func (g *Gateway) resolveSandboxScope(c *gin.Context, rawIDs []string) ([]string, bool) {
	resolved := make([]string, 0, len(rawIDs))
	for _, raw := range rawIDs {
		id := strings.TrimSpace(raw)
		if id == "" {
			continue
		}
		kbID, role, ok := g.resolveKnowledgeBase(c, id)
		if !ok {
			return nil, false
		}
		if !requireKBRole(c, role, identity.KBRoleViewer) {
			return nil, false
		}
		resolved = append(resolved, g.kbIndexID(c, kbID))
	}
	return resolved, true
}

func normalizeSandboxTools(tools []string) []string {
	out := make([]string, 0, len(tools))
	seen := map[string]struct{}{}
	for _, raw := range tools {
		name := strings.TrimSpace(raw)
		if name == "" {
			continue
		}
		// Only read-only retrieval tools are callable from sandbox callbacks.
		if name != sandboxCallbackToolSearch {
			continue
		}
		if _, ok := seen[name]; ok {
			continue
		}
		seen[name] = struct{}{}
		out = append(out, name)
	}
	return out
}
