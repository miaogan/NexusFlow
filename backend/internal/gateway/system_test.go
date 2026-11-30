package gateway

import (
	"testing"

	"github.com/gin-gonic/gin"
)

func TestBuildCapabilitiesReportsDegradedFallbacks(t *testing.T) {
	for _, key := range []string{
		"MINERU_TARGET", "LLAMAINDEX_URL", "RAG_LLM_BASE_URL", "RAG_LLM_API_KEY",
		"RAG_LLM_MODEL", "STATE_DRIVER", "QUEUE_DRIVER", "SANDBOX_BACKEND",
		"OPENSANDBOX_URL", "RAG_AGENT_URL", "INGESTION_TARGET", "QUERY_TARGET",
		"NEXUSFLOW_DEPLOYMENT_MODE", "GUARDRAIL_MODE", "GUARDRAIL_POLICY_FILE",
		"GUARDRAIL_SCAN_URL", "GUARDRAIL_VENDOR_PROVIDER",
	} {
		t.Setenv(key, "")
	}

	out := buildCapabilities()
	components := out["components"].(gin.H)
	for _, name := range []string{
		"parser", "vector_index", "llm_chat", "state_store", "queue", "sandbox",
	} {
		item := components[name].(capabilityItem)
		if !item.Degraded {
			t.Fatalf("%s should be degraded without external drivers: %+v", name, item)
		}
	}
	if out["mode"] != "dev-all" {
		t.Fatalf("mode = %v", out["mode"])
	}
}

func TestBuildCapabilitiesReportsProductionDrivers(t *testing.T) {
	for _, key := range []string{"GUARDRAIL_MODE", "GUARDRAIL_POLICY_FILE", "GUARDRAIL_SCAN_URL", "GUARDRAIL_VENDOR_PROVIDER"} {
		t.Setenv(key, "")
	}
	t.Setenv("MINERU_TARGET", "http://mineru:8000")
	t.Setenv("LLAMAINDEX_URL", "http://llamaindex:8000")
	t.Setenv("RAG_LLM_BASE_URL", "https://api.deepseek.com/v1")
	t.Setenv("RAG_LLM_API_KEY", "secret")
	t.Setenv("RAG_LLM_MODEL", "deepseek-chat")
	t.Setenv("STATE_DRIVER", "redis")
	t.Setenv("QUEUE_DRIVER", "rabbitmq")
	t.Setenv("SANDBOX_BACKEND", "remote")
	t.Setenv("OPENSANDBOX_URL", "https://sandbox:8080")
	t.Setenv("RAG_AGENT_URL", "http://agent-hub:8001")
	t.Setenv("INGESTION_TARGET", "ingestion:9095")
	t.Setenv("QUERY_TARGET", "query-service:9094")

	out := buildCapabilities()
	components := out["components"].(gin.H)
	for name, raw := range components {
		item := raw.(capabilityItem)
		if item.Degraded {
			t.Fatalf("%s should be real: %+v", name, item)
		}
	}
	if out["mode"] != "distributed" {
		t.Fatalf("mode = %v", out["mode"])
	}
	llm := components["llm_chat"].(capabilityItem)
	if llm.Model != "deepseek-chat" {
		t.Fatalf("llm model = %q", llm.Model)
	}
}
