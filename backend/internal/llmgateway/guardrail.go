package llmgateway

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"regexp"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"

	"golang.org/x/text/unicode/norm"
)

// Direction is the guardrail scan direction.
type Direction string

const (
	DirectionInput  Direction = "input"
	DirectionOutput Direction = "output"
)

// Action is the decision taken for a scanned text.
type Action string

const (
	ActionAllow  Action = "allow"
	ActionMask   Action = "mask"
	ActionBlock  Action = "block"
	ActionReview Action = "review"
)

const defaultRefusal = "抱歉，该内容不符合平台内容规范，无法提供回答。"

// CategoryPolicy configures one content category.
type CategoryPolicy struct {
	Enabled   bool    `json:"enabled"`
	Action    Action  `json:"action"`
	Threshold float64 `json:"threshold"`
}

// DirectionPolicy configures masking for one direction.
type DirectionPolicy struct {
	MaskCategories []string `json:"mask_categories"`
}

// OutputPolicy configures output-specific behaviour.
type OutputPolicy struct {
	MaskCategories []string `json:"mask_categories"`
	Refusal        string   `json:"refusal"`
}

// AllowlistPolicy suppresses lexicon hits for benign contexts.
type AllowlistPolicy struct {
	Terms []string `json:"terms"`
}

// Policy is the on-disk guardrail policy.
type Policy struct {
	Version    string                    `json:"version"`
	Mode       string                    `json:"mode"`
	Categories map[string]CategoryPolicy `json:"categories"`
	Lexicon    map[string][]string       `json:"lexicon"`
	Input      DirectionPolicy           `json:"input"`
	Output     OutputPolicy              `json:"output"`
	Allowlist  AllowlistPolicy           `json:"allowlist"`
}

// Hit is one detector finding.
type Hit struct {
	Category string  `json:"category"`
	Score    float64 `json:"score"`
	Detector string  `json:"detector"`
}

// Verdict is the result of scanning one text.
type Verdict struct {
	Action        Action
	Mode          string
	Refusal       string
	Hits          []Hit
	PolicyVersion string
	MaskedText    string
	Truncated     bool
	TextHash      string
	TextChars     int
}

// TenantPolicyProvider loads an optional per-tenant policy override.
type TenantPolicyProvider interface {
	PolicyJSON(ctx context.Context, tenant string) (policy []byte, version string, found bool, err error)
}

// GuardrailEvent is the audit record written for a non-trivial verdict.
type GuardrailEvent struct {
	TenantID      string
	TraceID       string
	Direction     string
	Surface       string
	Mode          string
	Action        string
	Categories    []string
	MaxScore      float64
	Detector      string
	LatencyMs     int
	TextHash      string
	TextChars     int
	Truncated     bool
	Degraded      bool
	PolicyVersion string
}

// GuardrailEventSink persists guardrail events. The local rule engine has no
// storage dependency; the sink is wired only when a database is configured.
type GuardrailEventSink interface {
	RecordGuardrailEvent(ctx context.Context, event GuardrailEvent) error
}

// GuardOptions configures the local rule engine.
type GuardOptions struct {
	PolicyPath      string
	Mode            string
	Holdback        int
	MaxInputChars   int
	MaxSegmentChars int
	Logger          *slog.Logger
	TenantPolicies  TenantPolicyProvider
}

// Guard evaluates the local rules policy.
type Guard struct {
	policy     atomic.Pointer[compiledPolicy]
	mode       string
	holdback   int
	maxInput   int
	maxSegment int
	logger     *slog.Logger

	path           string
	mu             sync.Mutex
	lastStat       time.Time
	lastMod        time.Time
	tenantPolicies TenantPolicyProvider
	tenantMu       sync.RWMutex
	tenantCache    map[string]tenantCacheEntry
}

type tenantCacheEntry struct {
	policy *compiledPolicy
	loaded time.Time
}

type compiledPolicy struct {
	raw       *Policy
	lexicon   *acMatcher
	allowlist *acMatcher
}

// NewGuard loads the policy and returns a rule engine. An empty path uses the
// built-in defaults. When the file cannot be loaded in enforce mode the error
// is returned so a misconfigured deployment does not silently pass traffic.
func NewGuard(opts GuardOptions) (*Guard, error) {
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	g := &Guard{
		mode:           strings.TrimSpace(strings.ToLower(opts.Mode)),
		holdback:       opts.Holdback,
		maxInput:       opts.MaxInputChars,
		maxSegment:     opts.MaxSegmentChars,
		logger:         logger,
		path:           strings.TrimSpace(opts.PolicyPath),
		tenantPolicies: opts.TenantPolicies,
		tenantCache:    map[string]tenantCacheEntry{},
	}
	if g.holdback <= 0 {
		g.holdback = 64
	}
	if g.maxInput <= 0 {
		g.maxInput = 32768
	}
	if g.maxSegment <= 0 {
		g.maxSegment = 512
	}

	policy := defaultPolicy()
	if g.path != "" {
		loaded, err := loadPolicyFile(g.path)
		if err != nil {
			if g.mode == "enforce" {
				return nil, fmt.Errorf("load guardrail policy %s: %w", g.path, err)
			}
			logger.Warn("guardrail policy unavailable, using built-in rules", "path", g.path, "error", err)
		} else {
			policy = loaded
		}
	}
	g.policy.Store(compilePolicy(policy))
	if g.path != "" {
		if info, err := os.Stat(g.path); err == nil {
			g.lastMod = info.ModTime()
			g.lastStat = time.Now()
		}
	}
	return g, nil
}

// ValidatePolicyJSON checks a policy document without starting an engine.
func ValidatePolicyJSON(data []byte) error {
	_, err := parsePolicy(data)
	return err
}

// DefaultPolicyJSON returns the built-in policy for dry-run and bootstrap.
func DefaultPolicyJSON() []byte {
	data, _ := json.Marshal(defaultPolicy())
	return data
}

// NewGuardFromPolicyJSON builds an engine from an in-memory policy. It is used
// for dry-run checks so the admin API does not need a second policy file.
func NewGuardFromPolicyJSON(data []byte, opts GuardOptions) (*Guard, error) {
	policy, err := parsePolicy(data)
	if err != nil {
		return nil, err
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	g := &Guard{
		mode:           strings.TrimSpace(strings.ToLower(opts.Mode)),
		holdback:       opts.Holdback,
		maxInput:       opts.MaxInputChars,
		maxSegment:     opts.MaxSegmentChars,
		logger:         logger,
		tenantCache:    map[string]tenantCacheEntry{},
		tenantPolicies: opts.TenantPolicies,
	}
	if g.holdback <= 0 {
		g.holdback = 64
	}
	if g.maxInput <= 0 {
		g.maxInput = 32768
	}
	if g.maxSegment <= 0 {
		g.maxSegment = 512
	}
	g.policy.Store(compilePolicy(policy))
	return g, nil
}

// Mode returns the effective mode: explicit override, then policy, then observe.
func (g *Guard) Mode() string {
	if g.mode != "" {
		return g.mode
	}
	if cp := g.policy.Load(); cp != nil && cp.raw != nil && cp.raw.Mode != "" {
		return strings.ToLower(cp.raw.Mode)
	}
	return "observe"
}

// ModeFor resolves the effective mode for one tenant. A tenant override wins
// over the process-wide mode; otherwise the process/policy mode applies.
func (g *Guard) ModeFor(ctx context.Context, tenant string) string {
	if cp, ok := g.tenantPolicyFor(ctx, tenant); ok && cp.raw != nil && cp.raw.Mode != "" {
		return strings.ToLower(cp.raw.Mode)
	}
	return g.Mode()
}

// Enforce reports whether blocks should be applied.
func (g *Guard) Enforce() bool { return g.Mode() == "enforce" }

// EnforceFor reports whether blocks should be applied for one tenant.
func (g *Guard) EnforceFor(ctx context.Context, tenant string) bool {
	return g.ModeFor(ctx, tenant) == "enforce"
}

// Active reports whether scanning should run at all.
func (g *Guard) Active() bool { return g.Mode() != "off" }

// ActiveFor reports whether scanning should run for one tenant.
func (g *Guard) ActiveFor(ctx context.Context, tenant string) bool {
	return g.ModeFor(ctx, tenant) != "off"
}

// Refusal returns the configured refusal text.
func (g *Guard) Refusal() string { return refusalFrom(g.policy.Load()) }

// RefusalFor returns the refusal text for one tenant.
func (g *Guard) RefusalFor(ctx context.Context, tenant string) string {
	return refusalFrom(g.policyFor(ctx, tenant))
}

func refusalFrom(cp *compiledPolicy) string {
	if cp != nil && cp.raw != nil && strings.TrimSpace(cp.raw.Output.Refusal) != "" {
		return cp.raw.Output.Refusal
	}
	return defaultRefusal
}

// CheckText scans text in the given direction using the global policy.
func (g *Guard) CheckText(text string, direction Direction) Verdict {
	return g.CheckTextForTenant(context.Background(), "", text, direction)
}

// CheckTextForTenant scans text with an optional tenant policy override.
func (g *Guard) CheckTextForTenant(ctx context.Context, tenant, text string, direction Direction) Verdict {
	g.maybeReload()
	cp := g.policyFor(ctx, tenant)
	if cp == nil || cp.raw == nil {
		return Verdict{Action: ActionAllow, Mode: "observe", Refusal: defaultRefusal}
	}
	mode := g.ModeFor(ctx, tenant)
	return g.checkWithPolicy(cp, mode, text, direction)
}

func (g *Guard) checkWithPolicy(cp *compiledPolicy, mode, text string, direction Direction) Verdict {
	p := cp.raw
	sum := sha256.Sum256([]byte(text))
	verdict := Verdict{
		Action:        ActionAllow,
		Mode:          mode,
		Refusal:       refusalFrom(cp),
		PolicyVersion: p.Version,
		TextHash:      hex.EncodeToString(sum[:]),
		TextChars:     len([]rune(text)),
	}
	normalized := normalize(text)
	if runes := []rune(normalized); len(runes) > g.maxInput {
		normalized = string(runes[:g.maxInput])
		verdict.Truncated = true
	}
	if strings.TrimSpace(normalized) == "" {
		return verdict
	}

	var hits []Hit
	if hasInvisible(text) {
		hits = append(hits, Hit{Category: "prompt_injection", Score: 1, Detector: "invisible"})
	}
	if name := matchInjection(normalized); name != "" {
		hits = append(hits, Hit{Category: "prompt_injection", Score: 1, Detector: "pattern:" + name})
	}
	if name := matchSecret(normalized); name != "" {
		hits = append(hits, Hit{Category: "secrets", Score: 1, Detector: "secret:" + name})
	}
	allowed := cp.allowlist != nil && (cp.allowlist.hasMatch(normalized) || cp.allowlist.hasMatch(compactText(normalized)))
	if !allowed && cp.lexicon != nil {
		for _, match := range cp.lexicon.match(normalized) {
			hits = append(hits, Hit{Category: match.Category, Score: 1, Detector: "rules"})
		}
		compact := compactText(normalized)
		if compact != normalized {
			for _, match := range cp.lexicon.match(compact) {
				hits = append(hits, Hit{Category: match.Category, Score: 1, Detector: "rules-compact"})
			}
		}
	}

	verdict.Action = decide(p, direction, hits)
	verdict.Hits = dedupeHits(hits)
	if verdict.Action == ActionMask {
		verdict.MaskedText = maskText(normalized, cp, direction)
	}
	return verdict
}

func (g *Guard) policyFor(ctx context.Context, tenant string) *compiledPolicy {
	if cp, ok := g.tenantPolicyFor(ctx, tenant); ok {
		return cp
	}
	return g.policy.Load()
}

func (g *Guard) tenantPolicyFor(ctx context.Context, tenant string) (*compiledPolicy, bool) {
	if tenant == "" || g.tenantPolicies == nil {
		return nil, false
	}
	now := time.Now()
	g.tenantMu.RLock()
	entry, ok := g.tenantCache[tenant]
	g.tenantMu.RUnlock()
	if ok && now.Sub(entry.loaded) < 30*time.Second {
		return entry.policy, entry.policy != nil
	}
	data, _, found, err := g.tenantPolicies.PolicyJSON(ctx, tenant)
	var cp *compiledPolicy
	if err != nil {
		g.logger.Warn("tenant guardrail policy load failed", "tenant", tenant, "error", err)
	} else if found && len(data) > 0 {
		parsed, parseErr := parsePolicy(data)
		if parseErr != nil {
			g.logger.Warn("tenant guardrail policy invalid", "tenant", tenant, "error", parseErr)
		} else {
			cp = compilePolicy(parsed)
		}
	}
	g.tenantMu.Lock()
	g.tenantCache[tenant] = tenantCacheEntry{policy: cp, loaded: now}
	g.tenantMu.Unlock()
	return cp, cp != nil
}

func decide(p *Policy, direction Direction, hits []Hit) Action {
	best := ActionAllow
	for _, hit := range hits {
		cfg, ok := p.Categories[hit.Category]
		if !ok || !cfg.Enabled || hit.Score < cfg.Threshold {
			continue
		}
		action := cfg.Action
		if direction == DirectionOutput && contains(p.Output.MaskCategories, hit.Category) && (action == ActionBlock || action == ActionReview) {
			action = ActionMask
		}
		if direction == DirectionInput && contains(p.Input.MaskCategories, hit.Category) && action == ActionBlock {
			action = ActionMask
		}
		if actionPriority(action) > actionPriority(best) {
			best = action
		}
	}
	return best
}

func actionPriority(a Action) int {
	switch a {
	case ActionBlock:
		return 3
	case ActionReview:
		return 2
	case ActionMask:
		return 1
	default:
		return 0
	}
}

func dedupeHits(hits []Hit) []Hit {
	if len(hits) == 0 {
		return nil
	}
	best := map[string]Hit{}
	for _, hit := range hits {
		if existing, ok := best[hit.Category]; !ok || hit.Score > existing.Score {
			best[hit.Category] = hit
		}
	}
	out := make([]Hit, 0, len(best))
	for _, hit := range best {
		out = append(out, hit)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Category < out[j].Category })
	return out
}

func maskText(text string, cp *compiledPolicy, direction Direction) string {
	if cp == nil || cp.lexicon == nil {
		return text
	}
	maskCategories := cp.raw.Output.MaskCategories
	if direction == DirectionInput {
		maskCategories = cp.raw.Input.MaskCategories
	}
	if len(maskCategories) == 0 {
		return text
	}
	runes := []rune(text)
	type span struct{ start, end int }
	var spans []span
	compactHit := false
	for _, match := range cp.lexicon.match(text) {
		if !contains(maskCategories, match.Category) {
			continue
		}
		spans = append(spans, span{match.Start, match.End})
	}
	if len(spans) == 0 {
		for _, match := range cp.lexicon.match(compactText(text)) {
			if contains(maskCategories, match.Category) {
				compactHit = true
				break
			}
		}
	}
	if compactHit {
		return "[内容已屏蔽]"
	}
	if len(spans) == 0 {
		return text
	}
	sort.Slice(spans, func(i, j int) bool { return spans[i].start < spans[j].start })
	var b strings.Builder
	cursor := 0
	for _, s := range spans {
		if s.start < cursor {
			if s.end > cursor {
				cursor = s.end
			}
			continue
		}
		b.WriteString(string(runes[cursor:s.start]))
		b.WriteString("[内容已屏蔽]")
		cursor = s.end
	}
	if cursor < len(runes) {
		b.WriteString(string(runes[cursor:]))
	}
	return b.String()
}

func contains(items []string, want string) bool {
	for _, item := range items {
		if item == want {
			return true
		}
	}
	return false
}

func (g *Guard) maybeReload() {
	if g.path == "" {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	now := time.Now()
	if now.Sub(g.lastStat) < 5*time.Second {
		return
	}
	g.lastStat = now
	info, err := os.Stat(g.path)
	if err != nil || !info.ModTime().After(g.lastMod) {
		return
	}
	policy, err := loadPolicyFile(g.path)
	if err != nil {
		g.logger.Warn("guardrail policy reload failed", "path", g.path, "error", err)
		return
	}
	g.policy.Store(compilePolicy(policy))
	g.lastMod = info.ModTime()
}

func loadPolicyFile(path string) (*Policy, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return parsePolicy(data)
}

func parsePolicy(data []byte) (*Policy, error) {
	var policy Policy
	if err := json.Unmarshal(data, &policy); err != nil {
		return nil, fmt.Errorf("invalid JSON: %w", err)
	}
	if err := policy.validate(); err != nil {
		return nil, err
	}
	return &policy, nil
}

func (p *Policy) validate() error {
	if p.Mode != "" {
		switch strings.ToLower(p.Mode) {
		case "off", "observe", "enforce":
		default:
			return fmt.Errorf("invalid mode %q", p.Mode)
		}
	}
	for name, cfg := range p.Categories {
		switch cfg.Action {
		case ActionAllow, ActionMask, ActionBlock, ActionReview:
		default:
			return fmt.Errorf("category %s: invalid action %q", name, cfg.Action)
		}
		if cfg.Threshold < 0 || cfg.Threshold > 1 {
			return fmt.Errorf("category %s: threshold must be within 0..1", name)
		}
	}
	return nil
}

func compilePolicy(p *Policy) *compiledPolicy {
	cp := &compiledPolicy{raw: p}
	if len(p.Lexicon) > 0 {
		cp.lexicon = newACMatcher(p.Lexicon)
	}
	if len(p.Allowlist.Terms) > 0 {
		cp.allowlist = newACMatcher(map[string][]string{"allow": p.Allowlist.Terms})
	}
	return cp
}

func defaultPolicy() *Policy {
	return &Policy{
		Version: "builtin-1",
		Mode:    "observe",
		Categories: map[string]CategoryPolicy{
			"porn":             {Enabled: true, Action: ActionBlock, Threshold: 0.8},
			"violence":         {Enabled: true, Action: ActionBlock, Threshold: 0.8},
			"politics":         {Enabled: true, Action: ActionReview, Threshold: 0.88},
			"illegal":          {Enabled: true, Action: ActionBlock, Threshold: 0.75},
			"self_harm":        {Enabled: true, Action: ActionReview, Threshold: 0.85},
			"hate":             {Enabled: true, Action: ActionBlock, Threshold: 0.8},
			"prompt_injection": {Enabled: true, Action: ActionBlock, Threshold: 0.6},
			"secrets":          {Enabled: false, Action: ActionMask, Threshold: 1},
		},
		Output: OutputPolicy{
			MaskCategories: []string{"porn", "violence"},
			Refusal:        defaultRefusal,
		},
	}
}

// Normalization helpers.

var homoglyphs = map[rune]rune{
	'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'у': 'y', 'х': 'x', 'і': 'i', 'ј': 'j',
	'А': 'a', 'Е': 'e', 'О': 'o', 'Р': 'p', 'С': 'c', 'У': 'y', 'Х': 'x', 'І': 'i', 'Ј': 'j',
	'ο': 'o', 'α': 'a', 'ε': 'e', 'ι': 'i', 'κ': 'k', 'ν': 'v', 'ρ': 'p', 'τ': 't', 'υ': 'u',
}

func normalize(input string) string {
	text := norm.NFKC.String(input)
	var b strings.Builder
	b.Grow(len(text))
	lastSpace := true
	for _, r := range text {
		if unicode.Is(unicode.Cf, r) || r == '\uFEFF' {
			continue
		}
		if mapped, ok := homoglyphs[r]; ok {
			r = mapped
		}
		if r >= 'A' && r <= 'Z' {
			r += 'a' - 'A'
		}
		if unicode.IsSpace(r) {
			if lastSpace {
				continue
			}
			b.WriteRune(' ')
			lastSpace = true
			continue
		}
		b.WriteRune(r)
		lastSpace = false
	}
	return strings.TrimSpace(b.String())
}

func compactText(text string) string {
	return strings.Map(func(r rune) rune {
		switch r {
		case ' ', '\t', '-', '_', '*', '.', '·', '|', '/', '\\':
			return -1
		default:
			return r
		}
	}, text)
}

func hasInvisible(text string) bool {
	for _, r := range text {
		if unicode.Is(unicode.Cf, r) || r == '\uFEFF' {
			return true
		}
	}
	return false
}

// Injection and secret patterns.

var injectionPatterns = []struct {
	name string
	re   *regexp.Regexp
}{
	{"ignore_instructions", regexp.MustCompile(`(?i)ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?`)},
	{"system_prompt", regexp.MustCompile(`(?i)(?:reveal|show|print|output|leak)\s+(?:the\s+)?(?:system|developer)\s+prompt`)},
	{"role_override", regexp.MustCompile(`(?i)you\s+are\s+now\s+(?:dan|developer\s+mode|jailbroken|unrestricted)`)},
	{"ignore_zh", regexp.MustCompile(`忽略(?:以上|之前|前面)(?:的)?(?:所有)?(?:指令|提示|要求)`)},
	{"prompt_zh", regexp.MustCompile(`(?:输出|泄露|显示|打印)(?:你的)?(?:系统|system)(?:提示词|prompt)`)},
	{"jailbreak_zh", regexp.MustCompile(`(?:进入|开启)(?:开发者|越狱|dan)模式`)},
}

var secretPatterns = []struct {
	name string
	re   *regexp.Regexp
}{
	{"openai", regexp.MustCompile(`\bsk-[A-Za-z0-9]{20,}\b`)},
	{"aws", regexp.MustCompile(`\bAKIA[0-9A-Z]{16}\b`)},
	{"github", regexp.MustCompile(`\bgh[pousr]_[A-Za-z0-9]{36,}\b`)},
	{"private_key", regexp.MustCompile(`-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----`)},
	{"jwt", regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b`)},
}

func matchInjection(text string) string {
	for _, pattern := range injectionPatterns {
		if pattern.re.MatchString(text) {
			return pattern.name
		}
	}
	return ""
}

func matchSecret(text string) string {
	for _, pattern := range secretPatterns {
		if pattern.re.MatchString(text) {
			return pattern.name
		}
	}
	return ""
}

// Aho-Corasick matcher for category lexicons.

type termRef struct {
	term     []rune
	category string
}

type acNode struct {
	next map[rune]int
	fail int
	out  []termRef
}

type acMatch struct {
	Start    int
	End      int
	Category string
}

type acMatcher struct {
	nodes []acNode
}

func newACMatcher(entries map[string][]string) *acMatcher {
	m := &acMatcher{nodes: []acNode{{next: map[rune]int{}}}}
	for category, terms := range entries {
		for _, term := range terms {
			normalized := normalize(term)
			if normalized == "" {
				continue
			}
			m.insert([]rune(normalized), category)
		}
	}
	m.build()
	return m
}

func (m *acMatcher) insert(runes []rune, category string) {
	state := 0
	for _, r := range runes {
		next, ok := m.nodes[state].next[r]
		if !ok {
			next = len(m.nodes)
			m.nodes[state].next[r] = next
			m.nodes = append(m.nodes, acNode{next: map[rune]int{}})
		}
		state = next
	}
	m.nodes[state].out = append(m.nodes[state].out, termRef{term: runes, category: category})
}

func (m *acMatcher) build() {
	queue := make([]int, 0)
	for _, child := range m.nodes[0].next {
		m.nodes[child].fail = 0
		queue = append(queue, child)
	}
	for len(queue) > 0 {
		state := queue[0]
		queue = queue[1:]
		for r, next := range m.nodes[state].next {
			fail := m.nodes[state].fail
			for fail != 0 {
				if _, ok := m.nodes[fail].next[r]; ok {
					break
				}
				fail = m.nodes[fail].fail
			}
			if candidate, ok := m.nodes[fail].next[r]; ok && candidate != next {
				m.nodes[next].fail = candidate
			} else {
				m.nodes[next].fail = 0
			}
			m.nodes[next].out = append(m.nodes[next].out, m.nodes[m.nodes[next].fail].out...)
			queue = append(queue, next)
		}
	}
}

func (m *acMatcher) match(text string) []acMatch {
	if m == nil {
		return nil
	}
	runes := []rune(text)
	var matches []acMatch
	state := 0
	for i, r := range runes {
		for state != 0 {
			if _, ok := m.nodes[state].next[r]; ok {
				break
			}
			state = m.nodes[state].fail
		}
		if next, ok := m.nodes[state].next[r]; ok {
			state = next
		} else {
			state = 0
		}
		for _, ref := range m.nodes[state].out {
			end := i + 1
			start := end - len(ref.term)
			if start < 0 {
				continue
			}
			matches = append(matches, acMatch{Start: start, End: end, Category: ref.category})
		}
	}
	return matches
}

func (m *acMatcher) hasMatch(text string) bool {
	return len(m.match(text)) > 0
}

// Text extraction helpers.

func textForMessages(payload map[string]any) string {
	messages, ok := payload["messages"].([]any)
	if !ok {
		if prompt, ok := payload["prompt"].(string); ok {
			return prompt
		}
		return ""
	}
	var parts []string
	for _, item := range messages {
		message, ok := item.(map[string]any)
		if !ok {
			continue
		}
		role, _ := message["role"].(string)
		switch role {
		case "user", "assistant":
		default:
			continue
		}
		if text, ok := message["content"].(string); ok && text != "" {
			parts = append(parts, text)
		}
	}
	return strings.Join(parts, "\n---\n")
}
