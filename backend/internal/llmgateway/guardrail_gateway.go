package llmgateway

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/nexusflow/nexusflow/backend/internal/platform/metrics"
)

// checkInput scans the user/assistant messages of a chat request.
func (g *Gateway) checkInput(r *http.Request, payload map[string]any) (bool, Verdict) {
	tenant := tenantOf(r)
	if g.guard == nil || !g.guard.ActiveFor(r.Context(), tenant) || g.skipInputScan(r) {
		return true, Verdict{Action: ActionAllow}
	}
	start := time.Now()
	verdict := g.guard.CheckTextForTenant(r.Context(), tenant, textForMessages(payload), DirectionInput)
	g.logGuardrail(r, DirectionInput, verdict, time.Since(start))
	if verdict.Mode == "enforce" && blockedAction(verdict.Action) {
		metrics.GuardrailBlocks.WithLabelValues(string(DirectionInput), firstCategory(verdict)).Inc()
		return false, verdict
	}
	return true, verdict
}

// skipInputScan lets the RAG service skip gateway input scanning because its
// prompt already contains retrieved context. The service token prevents an
// external caller from spoofing the header when a token is configured.
func (g *Gateway) skipInputScan(r *http.Request) bool {
	if r == nil {
		return false
	}
	if strings.ToLower(strings.TrimSpace(r.Header.Get("x-nexusflow-surface"))) != "rag" {
		return false
	}
	if strings.ToLower(strings.TrimSpace(r.Header.Get("x-nexusflow-guardrail"))) != "input-checked" {
		return false
	}
	want := strings.TrimSpace(g.guardToken)
	if want == "" {
		return true
	}
	return strings.TrimSpace(r.Header.Get("x-service-token")) == want
}

// filterResponse scans a non-stream chat completion and masks or blocks it.
func (g *Gateway) filterResponse(r *http.Request, raw []byte) ([]byte, bool) {
	tenant := tenantOf(r)
	if g.guard == nil || !g.guard.ActiveFor(r.Context(), tenant) {
		return raw, false
	}
	var payload map[string]any
	if err := json.Unmarshal(raw, &payload); err != nil {
		return raw, false
	}
	choices, _ := payload["choices"].([]any)
	changed := false
	for _, item := range choices {
		choice, _ := item.(map[string]any)
		message, _ := choice["message"].(map[string]any)
		content, _ := message["content"].(string)
		if content == "" {
			continue
		}
		start := time.Now()
		verdict := g.guard.CheckTextForTenant(r.Context(), tenant, content, DirectionOutput)
		g.logGuardrail(r, DirectionOutput, verdict, time.Since(start))
		if verdict.Mode != "enforce" {
			continue
		}
		if blockedAction(verdict.Action) {
			metrics.GuardrailBlocks.WithLabelValues(string(DirectionOutput), firstCategory(verdict)).Inc()
			return nil, true
		}
		if verdict.Action == ActionMask && verdict.MaskedText != "" {
			message["content"] = verdict.MaskedText
			changed = true
		}
	}
	if !changed {
		return raw, false
	}
	filtered, err := json.Marshal(payload)
	if err != nil {
		return raw, false
	}
	return filtered, false
}

func (g *Gateway) logGuardrail(r *http.Request, direction Direction, verdict Verdict, latency time.Duration) {
	metrics.GuardrailScans.WithLabelValues(string(direction), string(verdict.Action)).Inc()
	metrics.GuardrailScanLatency.WithLabelValues(string(direction)).Observe(latency.Seconds())
	if verdict.Action == ActionAllow && len(verdict.Hits) == 0 {
		return
	}
	tenant, traceID := "", ""
	if r != nil {
		tenant = tenantOf(r)
		traceID = r.Header.Get("x-trace-id")
	}
	categories := make([]string, 0, len(verdict.Hits))
	for _, hit := range verdict.Hits {
		categories = append(categories, hit.Category)
	}
	g.logger.Info("guardrail.verdict",
		"direction", string(direction),
		"action", string(verdict.Action),
		"categories", categories,
		"tenant", tenant,
		"trace_id", traceID,
		"policy_version", verdict.PolicyVersion,
		"truncated", verdict.Truncated,
	)
	if g.guardEvents == nil {
		return
	}
	maxScore, detector := 0.0, ""
	for _, hit := range verdict.Hits {
		if hit.Score >= maxScore {
			maxScore = hit.Score
			detector = hit.Detector
		}
	}
	surface := "chat"
	if r != nil {
		if value := strings.TrimSpace(r.Header.Get("x-nexusflow-surface")); value != "" {
			surface = value
		}
	}
	event := GuardrailEvent{
		TenantID:      tenant,
		TraceID:       traceID,
		Direction:     string(direction),
		Surface:       surface,
		Mode:          verdict.Mode,
		Action:        string(verdict.Action),
		Categories:    categories,
		MaxScore:      maxScore,
		Detector:      detector,
		LatencyMs:     int(latency.Milliseconds()),
		TextHash:      verdict.TextHash,
		TextChars:     verdict.TextChars,
		Truncated:     verdict.Truncated,
		PolicyVersion: verdict.PolicyVersion,
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if err := g.guardEvents.RecordGuardrailEvent(ctx, event); err != nil {
			g.logger.Warn("guardrail event write failed", "error", err)
		}
	}()
}

func blockedAction(action Action) bool {
	return action == ActionBlock || action == ActionReview
}

func firstCategory(verdict Verdict) string {
	if len(verdict.Hits) == 0 {
		return "unknown"
	}
	return verdict.Hits[0].Category
}

func writeContentPolicyError(w http.ResponseWriter, verdict Verdict) {
	writeJSON(w, http.StatusBadRequest, map[string]any{
		"error": map[string]any{
			"message": "content policy violation",
			"type":    "content_policy_violation",
			"code":    "content_policy_violation",
			"param":   nil,
		},
		"nexusflow": map[string]any{
			"category":       firstCategory(verdict),
			"policy_version": verdict.PolicyVersion,
		},
	})
}

func writeContentFilteredResponse(w http.ResponseWriter, raw []byte) {
	var upstream map[string]any
	_ = json.Unmarshal(raw, &upstream)
	response := map[string]any{
		"id":      upstream["id"],
		"object":  "chat.completion",
		"created": upstream["created"],
		"model":   upstream["model"],
		"choices": []any{map[string]any{
			"index":         0,
			"message":       map[string]any{"role": "assistant", "content": ""},
			"finish_reason": "content_filter",
		}},
	}
	if usage, ok := upstream["usage"]; ok {
		response["usage"] = usage
	}
	writeJSON(w, http.StatusOK, response)
}

// handleGuardrailCheck lets the Python RAG service reuse the same local rules
// without duplicating the policy engine. It is internal-only.
func (g *Gateway) handleGuardrailCheck(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method not allowed"})
		return
	}
	if g.guardToken != "" && strings.TrimSpace(r.Header.Get("x-service-token")) != g.guardToken {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "invalid service token"})
		return
	}
	if g.guard == nil {
		writeJSON(w, http.StatusOK, map[string]any{"action": string(ActionAllow), "refusal": defaultRefusal})
		return
	}
	tenant := tenantOf(r)
	if !g.guard.ActiveFor(r.Context(), tenant) {
		writeJSON(w, http.StatusOK, map[string]any{"action": string(ActionAllow), "refusal": g.guard.RefusalFor(r.Context(), tenant)})
		return
	}
	var request struct {
		Text      string `json:"text"`
		Direction string `json:"direction"`
	}
	decoder := json.NewDecoder(io.LimitReader(r.Body, 64<<10))
	if err := decoder.Decode(&request); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json: " + err.Error()})
		return
	}
	direction := DirectionInput
	if strings.EqualFold(strings.TrimSpace(request.Direction), string(DirectionOutput)) {
		direction = DirectionOutput
	}
	start := time.Now()
	verdict := g.guard.CheckTextForTenant(r.Context(), tenant, request.Text, direction)
	g.logGuardrail(r, direction, verdict, time.Since(start))
	writeJSON(w, http.StatusOK, map[string]any{
		"action":         string(verdict.Action),
		"categories":     verdict.Hits,
		"policy_version": verdict.PolicyVersion,
		"truncated":      verdict.Truncated,
		"masked_text":    verdict.MaskedText,
		"refusal":        g.guard.RefusalFor(r.Context(), tenant),
	})
}

// streamFilter rewrites SSE content deltas so blocked text never leaves the gateway.
type streamFilter struct {
	guard   *Guard
	logger  *slog.Logger
	w       http.ResponseWriter
	flusher http.Flusher
	guards  map[int]*streamGuard
	id      string
	model   string
	created any
	r       *http.Request
}

func newStreamFilter(g *Gateway, w http.ResponseWriter, r *http.Request) *streamFilter {
	if g.guard == nil || !g.guard.EnforceFor(r.Context(), tenantOf(r)) {
		return nil
	}
	flusher, _ := w.(http.Flusher)
	return &streamFilter{
		guard:   g.guard,
		logger:  g.logger,
		w:       w,
		flusher: flusher,
		guards:  map[int]*streamGuard{},
		r:       r,
	}
}

func (f *streamFilter) guardFor(index int) *streamGuard {
	if guard, ok := f.guards[index]; ok {
		return guard
	}
	guard := newStreamGuard(f.scan, f.guard.holdback, f.guard.maxSegment)
	f.guards[index] = guard
	return guard
}

func (f *streamFilter) scan(text string) bool {
	start := time.Now()
	verdict := f.guard.CheckTextForTenant(f.r.Context(), tenantOf(f.r), text, DirectionOutput)
	f.logger.Info("guardrail.verdict",
		"direction", string(DirectionOutput),
		"action", string(verdict.Action),
		"categories", hitCategories(verdict),
		"tenant", tenantOf(f.r),
		"trace_id", headerValue(f.r, "x-trace-id"),
		"policy_version", verdict.PolicyVersion,
	)
	metrics.GuardrailScans.WithLabelValues(string(DirectionOutput), string(verdict.Action)).Inc()
	metrics.GuardrailScanLatency.WithLabelValues(string(DirectionOutput)).Observe(time.Since(start).Seconds())
	switch verdict.Action {
	case ActionBlock, ActionReview, ActionMask:
		metrics.GuardrailBlocks.WithLabelValues(string(DirectionOutput), firstCategory(verdict)).Inc()
		return true
	default:
		return false
	}
}

func (f *streamFilter) handle(line string) (stop bool) {
	trimmed := strings.TrimSpace(line)
	if trimmed == "" || !strings.HasPrefix(trimmed, "data:") {
		f.writeRaw(line)
		return false
	}
	data := strings.TrimSpace(strings.TrimPrefix(trimmed, "data:"))
	if data == "" {
		f.writeRaw(line)
		return false
	}
	if data == "[DONE]" {
		if f.flushAll() {
			return true
		}
		f.writeRaw("data: [DONE]\n\n")
		return true
	}
	var chunk map[string]any
	if err := json.Unmarshal([]byte(data), &chunk); err != nil {
		f.writeRaw(line)
		return false
	}
	f.capture(chunk)
	choices, _ := chunk["choices"].([]any)
	if len(choices) == 0 {
		f.writeRaw(line)
		return false
	}
	for _, item := range choices {
		choice, _ := item.(map[string]any)
		index := intValue(choice["index"])
		delta, _ := choice["delta"].(map[string]any)
		content, _ := delta["content"].(string)
		finish, _ := choice["finish_reason"].(string)
		if len(delta) > 0 {
			other := map[string]any{}
			for key, value := range delta {
				if key != "content" {
					other[key] = value
				}
			}
			if len(other) > 0 {
				f.writeDelta(index, other)
			}
		}
		if content != "" {
			emit, blocked := f.guardFor(index).Feed(content)
			if blocked {
				f.writeFiltered(index)
				return true
			}
			if emit != "" {
				f.writeContent(index, emit)
			}
		}
		if finish != "" {
			emit, blocked := f.guardFor(index).Flush()
			if blocked {
				f.writeFiltered(index)
				return true
			}
			if emit != "" {
				f.writeContent(index, emit)
			}
			f.writeFinish(index, finish)
		}
	}
	return false
}

func (f *streamFilter) flushAll() bool {
	indexes := make([]int, 0, len(f.guards))
	for index := range f.guards {
		indexes = append(indexes, index)
	}
	sort.Ints(indexes)
	for _, index := range indexes {
		emit, blocked := f.guards[index].Flush()
		if blocked {
			f.writeFiltered(index)
			return true
		}
		if emit != "" {
			f.writeContent(index, emit)
		}
	}
	return false
}

func (f *streamFilter) capture(chunk map[string]any) {
	if f.id == "" {
		if id, ok := chunk["id"].(string); ok {
			f.id = id
		}
	}
	if f.model == "" {
		if model, ok := chunk["model"].(string); ok {
			f.model = model
		}
	}
	if f.created == nil {
		f.created = chunk["created"]
	}
}

func (f *streamFilter) writeDelta(index int, delta map[string]any) {
	f.writeChunk(map[string]any{
		"index":         index,
		"delta":         delta,
		"finish_reason": nil,
	})
}

func (f *streamFilter) writeContent(index int, text string) {
	f.writeChunk(map[string]any{
		"index":         index,
		"delta":         map[string]any{"content": text},
		"finish_reason": nil,
	})
}

func (f *streamFilter) writeFinish(index int, reason string) {
	f.writeChunk(map[string]any{
		"index":         index,
		"delta":         map[string]any{},
		"finish_reason": reason,
	})
}

func (f *streamFilter) writeFiltered(index int) {
	f.writeFinish(index, "content_filter")
	f.writeRaw("data: [DONE]\n\n")
}

func (f *streamFilter) writeChunk(choice map[string]any) {
	created := f.created
	if created == nil {
		created = time.Now().Unix()
	}
	payload := map[string]any{
		"id":      f.id,
		"object":  "chat.completion.chunk",
		"created": created,
		"model":   f.model,
		"choices": []any{choice},
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return
	}
	f.writeRaw("data: " + string(encoded) + "\n\n")
}

func (f *streamFilter) writeRaw(text string) {
	_, _ = io.WriteString(f.w, text)
	if f.flusher != nil {
		f.flusher.Flush()
	}
}

func hitCategories(verdict Verdict) []string {
	categories := make([]string, 0, len(verdict.Hits))
	for _, hit := range verdict.Hits {
		categories = append(categories, hit.Category)
	}
	return categories
}

func headerValue(r *http.Request, key string) string {
	if r == nil {
		return ""
	}
	return r.Header.Get(key)
}

func intValue(value any) int {
	switch typed := value.(type) {
	case float64:
		return int(typed)
	case int:
		return typed
	case json.Number:
		n, _ := typed.Int64()
		return int(n)
	default:
		return 0
	}
}

// relayStreamGuarded mirrors relayStream but rewrites content deltas through the
// stream guard. Non-content events (role, tool calls, usage) pass through.
func (g *Gateway) relayStreamGuarded(w http.ResponseWriter, resp *http.Response, estimate int64, quotaKey string, r *http.Request) {
	defer resp.Body.Close()
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	filter := newStreamFilter(g, w, r)
	if filter == nil {
		return
	}

	usage := int64(0)
	contentChars := 0
	buffer := make([]byte, 32<<10)
	pending := ""
	finish := func() {
		if usage <= 0 {
			usage = estimate + int64(contentChars)/4
		}
		g.adjustQuota(quotaKey, usage-estimate)
	}

	for {
		n, err := resp.Body.Read(buffer)
		if n > 0 {
			pending += string(buffer[:n])
			for {
				index := strings.IndexByte(pending, '\n')
				if index < 0 {
					break
				}
				line := pending[:index+1]
				pending = pending[index+1:]
				if tokens, chars := parseSSELine(line); tokens > 0 {
					usage = tokens
				} else {
					contentChars += chars
				}
				if filter.handle(line) {
					finish()
					return
				}
			}
		}
		if err != nil {
			break
		}
	}
	if pending != "" {
		if tokens, chars := parseSSELine(pending); tokens > 0 {
			usage = tokens
		} else {
			contentChars += chars
		}
		if filter.handle(pending) {
			finish()
			return
		}
	}
	if filter.flushAll() {
		finish()
		return
	}
	filter.writeRaw("data: [DONE]\n\n")
	finish()
}
