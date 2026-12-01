package workflow

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/nexusflow/nexusflow/backend/internal/webhook"
)

// maxHTTPNodeResponseBytes caps how much of a third-party response is kept.
const maxHTTPNodeResponseBytes = 4 << 20

var templateRef = regexp.MustCompile(`\$\{([A-Za-z0-9_.-]+)\}`)

// HTTPNode performs one HTTP request for a DAG. URL, headers and body support
// "${node.field}" references so upstream outputs can drive the call. The
// target policy rejects private/loopback addresses (SSRF) unless explicitly
// allowed, and re-validates on every dial to block DNS rebinding.
type HTTPNode struct {
	client *http.Client
	policy webhook.TargetPolicy
}

func NewHTTPNode(timeout time.Duration, policy webhook.TargetPolicy) *HTTPNode {
	if timeout <= 0 {
		timeout = 20 * time.Second
	}
	return &HTTPNode{
		client: &http.Client{
			Timeout:   timeout,
			Transport: &http.Transport{DialContext: policy.DialContext},
		},
		policy: policy,
	}
}

func (n *HTTPNode) Type() string { return "http" }

func (n *HTTPNode) Run(
	ctx context.Context,
	ec *ExecutionContext,
	config map[string]any,
) (map[string]any, error) {
	method := strings.ToUpper(configString(config, "method"))
	switch method {
	case "":
		method = http.MethodGet
	case http.MethodGet, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
	default:
		return nil, fmt.Errorf("http node: unsupported method %q", method)
	}

	rawURL := resolveTemplate(ec, configString(config, "url"))
	if rawURL == "" {
		return nil, fmt.Errorf("http node requires config.url")
	}
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return nil, fmt.Errorf("http node: invalid url: %w", err)
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return nil, fmt.Errorf("http node: url must use http or https")
	}
	if err := n.policy.Validate(ctx, rawURL); err != nil {
		return nil, fmt.Errorf("http node: %w", err)
	}

	var body io.Reader
	if raw, ok := config["body"]; ok {
		encoded, err := json.Marshal(resolveValue(ec, raw))
		if err != nil {
			return nil, fmt.Errorf("http node: encode body: %w", err)
		}
		body = bytes.NewReader(encoded)
	}

	req, err := http.NewRequestWithContext(ctx, method, rawURL, body)
	if err != nil {
		return nil, fmt.Errorf("http node: build request: %w", err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if headers, ok := config["headers"].(map[string]any); ok {
		for key, value := range headers {
			req.Header.Set(key, resolveTemplate(ec, fmt.Sprint(value)))
		}
	}
	// Forward the run identity so downstream services can trace the call.
	meta := ec.Meta()
	for header, value := range map[string]string{
		"x-tenant-id":  meta.TenantID,
		"x-user-id":    meta.UserID,
		"x-trace-id":   meta.TraceID,
		"x-request-id": meta.RequestID,
	} {
		if value != "" && req.Header.Get(header) == "" {
			req.Header.Set(header, value)
		}
	}

	resp, err := n.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("http node: request failed: %w", err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxHTTPNodeResponseBytes))
	if err != nil {
		return nil, fmt.Errorf("http node: read response: %w", err)
	}

	out := map[string]any{
		"status":  resp.StatusCode,
		"headers": flattenHeaders(resp.Header),
		"text":    string(raw),
	}
	if json.Valid(raw) {
		var decoded any
		if err := json.Unmarshal(raw, &decoded); err == nil {
			out["json"] = decoded
		}
	}
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf(
			"http node: %s returned %d: %s",
			rawURL, resp.StatusCode, truncateText(string(raw), 512),
		)
	}
	return out, nil
}

func flattenHeaders(headers http.Header) map[string]string {
	out := make(map[string]string, len(headers))
	for key, values := range headers {
		out[key] = strings.Join(values, ", ")
	}
	return out
}

func truncateText(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	return text[:limit] + "…"
}

// resolveTemplate expands embedded "${a.b}" references in a string.
func resolveTemplate(ec *ExecutionContext, text string) string {
	return templateRef.ReplaceAllStringFunc(text, func(match string) string {
		key := match[2 : len(match)-1]
		if value, ok := ec.Get(key); ok {
			return fmt.Sprint(value)
		}
		return match
	})
}

// resolveValue walks a JSON-like value and expands template references while
// preserving the referenced value's type for whole-string references.
func resolveValue(ec *ExecutionContext, value any) any {
	switch typed := value.(type) {
	case string:
		if strings.HasPrefix(typed, "${") && strings.HasSuffix(typed, "}") {
			return resolveInput(ec, typed)
		}
		return resolveTemplate(ec, typed)
	case map[string]any:
		out := make(map[string]any, len(typed))
		for key, item := range typed {
			out[key] = resolveValue(ec, item)
		}
		return out
	case []any:
		out := make([]any, len(typed))
		for index, item := range typed {
			out[index] = resolveValue(ec, item)
		}
		return out
	default:
		return value
	}
}
