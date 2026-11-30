package gateway

import (
	"os"
	"strings"

	"github.com/gin-gonic/gin"
)

type capabilityItem struct {
	Driver   string `json:"driver"`
	Degraded bool   `json:"degraded"`
	Detail   string `json:"detail,omitempty"`
	Model    string `json:"model,omitempty"`
}

// systemCapabilities reports whether each runtime component uses a real driver
// or a development fallback, so the console can surface silent degradation.
func (g *Gateway) systemCapabilities(c *gin.Context) {
	c.JSON(200, buildCapabilities())
}

func buildCapabilities() gin.H {
	parserTarget := strings.TrimSpace(os.Getenv("MINERU_TARGET"))
	llamaURL := strings.TrimSpace(os.Getenv("LLAMAINDEX_URL"))
	llmBase := strings.TrimSpace(os.Getenv("RAG_LLM_BASE_URL"))
	llmKey := strings.TrimSpace(os.Getenv("RAG_LLM_API_KEY"))
	state := strings.ToLower(strings.TrimSpace(os.Getenv("STATE_DRIVER")))
	if state == "" {
		state = "memory"
	}
	queueDriver := strings.ToLower(strings.TrimSpace(os.Getenv("QUEUE_DRIVER")))
	if queueDriver == "" {
		queueDriver = "memory"
	}
	sandbox := strings.ToLower(strings.TrimSpace(os.Getenv("SANDBOX_BACKEND")))
	if sandbox == "" {
		sandbox = "local"
	}

	parser := capabilityItem{Driver: "mock", Degraded: true}
	if parserTarget != "" {
		parser = capabilityItem{Driver: "mineru", Detail: parserTarget}
	}
	index := capabilityItem{Driver: "memory", Degraded: true}
	if llamaURL != "" {
		index = capabilityItem{Driver: "llamaindex-qdrant", Detail: llamaURL}
	}
	llm := capabilityItem{Driver: "extractive-fallback", Degraded: true}
	if llmBase != "" && llmKey != "" {
		llm = capabilityItem{
			Driver: "openai-compatible",
			Model:  strings.TrimSpace(os.Getenv("RAG_LLM_MODEL")),
			Detail: llmBase,
		}
	}
	stateItem := capabilityItem{Driver: state, Degraded: state != "redis"}
	queueItem := capabilityItem{Driver: queueDriver, Degraded: queueDriver != "rabbitmq"}
	sandboxItem := capabilityItem{Driver: sandbox, Degraded: sandbox != "remote"}
	if sandbox == "remote" {
		sandboxItem.Driver = "opensandbox"
		sandboxItem.Detail = strings.TrimSpace(os.Getenv("OPENSANDBOX_URL"))
	}
	guardMode := strings.ToLower(strings.TrimSpace(os.Getenv("GUARDRAIL_MODE")))
	if guardMode == "" {
		guardMode = "observe"
	}
	guardURL := strings.TrimSpace(os.Getenv("GUARDRAIL_SCAN_URL"))
	guardPolicy := strings.TrimSpace(os.Getenv("GUARDRAIL_POLICY_FILE"))
	guard := capabilityItem{Driver: "rules-local", Detail: guardPolicy}
	if guardURL != "" {
		guard.Driver = "llm-guard"
		if vendor := strings.ToLower(strings.TrimSpace(os.Getenv("GUARDRAIL_VENDOR_PROVIDER"))); vendor != "" && vendor != "none" {
			guard.Driver = "llm-guard+" + vendor
		}
		guard.Detail = guardURL
	}
	if guardMode == "off" {
		guard.Driver = "off"
		guard.Degraded = true
	}

	return gin.H{
		"mode": deploymentMode(),
		"components": gin.H{
			"parser":       parser,
			"vector_index": index,
			"llm_chat":     llm,
			"state_store":  stateItem,
			"queue":        queueItem,
			"sandbox":      sandboxItem,
			"guardrail":    guard,
		},
	}
}

func deploymentMode() string {
	if mode := strings.TrimSpace(os.Getenv("NEXUSFLOW_DEPLOYMENT_MODE")); mode != "" {
		return mode
	}
	raw := strings.TrimSpace(strings.ToLower(strings.Join([]string{
		os.Getenv("RAG_AGENT_URL"),
		os.Getenv("INGESTION_TARGET"),
		os.Getenv("QUERY_TARGET"),
	}, " ")))
	if raw == "" || strings.Contains(raw, "127.0.0.1") || strings.Contains(raw, "localhost") {
		return "dev-all"
	}
	return "distributed"
}
