package workflow

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

const maxLLMNodeResponseBytes = 4 << 20

// LLMNode renders a prompt template and calls an OpenAI-compatible chat
// completion endpoint. Credentials come from the engine (WORKFLOW_LLM_*); the
// node config only selects model/sampling and supplies the prompt.
type LLMNode struct {
	baseURL string
	apiKey  string
	model   string
	client  *http.Client
}

func NewLLMNode(baseURL, apiKey, model string, timeout time.Duration) *LLMNode {
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	return &LLMNode{
		baseURL: strings.TrimRight(strings.TrimSpace(baseURL), "/"),
		apiKey:  strings.TrimSpace(apiKey),
		model:   strings.TrimSpace(model),
		client:  &http.Client{Timeout: timeout},
	}
}

func (n *LLMNode) Type() string { return "llm" }

func (n *LLMNode) Run(
	ctx context.Context,
	ec *ExecutionContext,
	config map[string]any,
) (map[string]any, error) {
	if n.baseURL == "" || n.apiKey == "" {
		return nil, fmt.Errorf("llm node requires WORKFLOW_LLM_BASE_URL and WORKFLOW_LLM_API_KEY")
	}

	prompt := resolveTemplate(ec, configString(config, "prompt"))
	if prompt == "" {
		if ref := configString(config, "prompt_from"); ref != "" {
			prompt = contextString(ec, ref)
		}
	}
	if strings.TrimSpace(prompt) == "" {
		return nil, fmt.Errorf("llm node requires config.prompt or config.prompt_from")
	}

	model := configString(config, "model")
	if model == "" {
		model = n.model
	}
	if model == "" {
		model = "gpt-4o-mini"
	}
	messages := make([]map[string]string, 0, 2)
	if system := resolveTemplate(ec, configString(config, "system")); system != "" {
		messages = append(messages, map[string]string{"role": "system", "content": system})
	}
	messages = append(messages, map[string]string{"role": "user", "content": prompt})

	payload := map[string]any{
		"model":       model,
		"messages":    messages,
		"temperature": floatConfig(config, "temperature", 0),
	}
	if maxTokens := intConfig(config, "max_tokens", 0); maxTokens > 0 {
		payload["max_tokens"] = maxTokens
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("llm node: encode request: %w", err)
	}

	req, err := http.NewRequestWithContext(
		ctx, http.MethodPost, n.baseURL+"/chat/completions", bytes.NewReader(body),
	)
	if err != nil {
		return nil, fmt.Errorf("llm node: build request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+n.apiKey)
	meta := ec.Meta()
	if meta.TenantID != "" {
		req.Header.Set("x-tenant-id", meta.TenantID)
	}
	if meta.TraceID != "" {
		req.Header.Set("x-trace-id", meta.TraceID)
	}

	resp, err := n.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("llm node: request failed: %w", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxLLMNodeResponseBytes))
	if err != nil {
		return nil, fmt.Errorf("llm node: read response: %w", err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf(
			"llm node: llm returned %d: %s",
			resp.StatusCode, truncateText(string(raw), 512),
		)
	}

	var decoded struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
		Usage map[string]any `json:"usage"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return nil, fmt.Errorf("llm node: decode response: %w", err)
	}
	if len(decoded.Choices) == 0 {
		return nil, fmt.Errorf("llm node: llm returned no choices")
	}
	return map[string]any{
		"text":  decoded.Choices[0].Message.Content,
		"model": model,
		"usage": decoded.Usage,
	}, nil
}

func floatConfig(config map[string]any, key string, fallback float64) float64 {
	switch value := config[key].(type) {
	case float64:
		return value
	case float32:
		return float64(value)
	case int:
		return float64(value)
	}
	return fallback
}

func intConfig(config map[string]any, key string, fallback int) int {
	switch value := config[key].(type) {
	case float64:
		return int(value)
	case int:
		return value
	}
	return fallback
}
