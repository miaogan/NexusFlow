package gateway

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/nexusflow/nexusflow/backend/internal/tenant"
)

func TestSandboxScopeHelpers(t *testing.T) {
	p := tenant.Principal{KBIDs: []string{"kb-a"}, Tools: []string{"search.query"}}

	if id, ok := scopedKnowledgeBase(p, ""); !ok || id != "kb-a" {
		t.Fatalf("expected default scoped kb, got %q ok=%v", id, ok)
	}
	if _, ok := scopedKnowledgeBase(p, "kb-b"); ok {
		t.Fatal("out-of-scope knowledge base must be rejected")
	}
	if !scopedTool(p, "search.query") {
		t.Fatal("expected whitelisted tool")
	}
	if scopedTool(p, "sandbox.execute") {
		t.Fatal("non-whitelisted tool must be rejected")
	}
	if got := normalizeSandboxTools([]string{"search.query", "sandbox.execute", " "}); len(got) != 1 || got[0] != "search.query" {
		t.Fatalf("unexpected tool whitelist: %#v", got)
	}
}

func TestSandboxAuthAcceptsOnlySandboxTokens(t *testing.T) {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.POST("/callback", SandboxAuth("secret"), func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"ok": true})
	})

	principal := tenant.Principal{TenantID: "t1", UserID: "u1"}
	access, err := tenant.IssueToken("secret", principal, time.Minute)
	if err != nil {
		t.Fatalf("issue access token: %v", err)
	}
	scoped, err := tenant.IssueSandboxToken(
		"secret", principal, []string{"kb-a"}, []string{"search.query"}, time.Minute,
	)
	if err != nil {
		t.Fatalf("issue sandbox token: %v", err)
	}

	cases := []struct {
		name  string
		token string
		want  int
	}{
		{"missing", "", http.StatusUnauthorized},
		{"access", access, http.StatusUnauthorized},
		{"sandbox", scoped, http.StatusOK},
	}
	for _, tc := range cases {
		req := httptest.NewRequest(http.MethodPost, "/callback", nil)
		if tc.token != "" {
			req.Header.Set("Authorization", "Bearer "+tc.token)
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != tc.want {
			t.Fatalf("%s: status=%d want=%d body=%s", tc.name, rec.Code, tc.want, rec.Body.String())
		}
	}
}

func TestEmbeddedSandboxSDKExposesHelpers(t *testing.T) {
	for _, needle := range []string{
		"def load_input",
		"def search(",
		"def call_tool(",
		"def step(",
		"NEXUSFLOW_TOKEN",
	} {
		if !strings.Contains(sandboxSDKSource, needle) {
			t.Fatalf("embedded SDK missing %q", needle)
		}
	}
}
