package sandbox

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/url"
	"strings"
	"time"
)

// Spec describes an isolated execution environment.
type Spec struct {
	Runtime     string
	Packages    []string
	Env         map[string]string
	TTL         time.Duration
	EgressAllow []string
}

type RunResult struct {
	Stdout string
	Stderr string
}

// Instance is a live sandbox. Every implementation must be safe to Destroy
// more than once.
type Instance interface {
	ID() string
	WriteFile(ctx context.Context, path string, data []byte) error
	RunCode(ctx context.Context, code, entryFile string, args []string) (RunResult, error)
	ReadFile(ctx context.Context, path string) ([]byte, error)
	Destroy(ctx context.Context) error
}

// Backend creates sandboxes. LocalBackend is used in development and
// RemoteBackend maps to OpenSandbox Server in production.
type Backend interface {
	Create(ctx context.Context, spec Spec) (Instance, error)
}

type ExecuteRequest struct {
	TaskID    string
	NodeID    string
	Runtime   string
	Code      string
	Packages  []string
	Env       map[string]string
	InputJSON string
	Timeout   time.Duration
}

type ExecuteResponse struct {
	Success    bool
	OutputJSON string
	Stdout     string
	Stderr     string
	SandboxID  string
	ErrorMsg   string
}

type Service struct {
	backend    Backend
	logger     *slog.Logger
	defaultTTL time.Duration
}

func NewService(backend Backend, logger *slog.Logger) *Service {
	return &Service{backend: backend, logger: logger, defaultTTL: 5 * time.Minute}
}

// Execute implements the guardrails from chapter 9/11: mandatory TTL,
// unconditional destroy and file-based input/output.
func (s *Service) Execute(ctx context.Context, req ExecuteRequest) ExecuteResponse {
	ttl := req.Timeout
	if ttl <= 0 {
		ttl = s.defaultTTL
	}

	// The SDK source travels in an env var because the gRPC contract has no
	// file channel; it is written into the sandbox before user code runs.
	env, sdkSource := splitSandboxEnv(req.Env)
	inst, err := s.backend.Create(ctx, Spec{
		Runtime:  req.Runtime,
		Packages: req.Packages,
		Env:      env,
		TTL:      ttl,
		// 沙箱内 SDK 需要回调网关；出口白名单必须自动放行该地址，
		// 否则生产开启 Egress 白名单后回调会被静默拦截。
		EgressAllow: sandboxEgress(env),
	})
	if err != nil {
		return ExecuteResponse{ErrorMsg: "create sandbox: " + err.Error()}
	}
	// Unconditional cleanup: never leak a sandbox even on panic.
	defer func() {
		destroyCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := inst.Destroy(destroyCtx); err != nil {
			s.logger.Warn("sandbox destroy failed", "sandbox_id", inst.ID(), "error", err)
		}
	}()

	resp := ExecuteResponse{SandboxID: inst.ID()}

	if sdkSource != "" && pythonRuntime(req.Runtime) {
		if err := inst.WriteFile(ctx, "/tmp/nexusflow_sdk.py", []byte(sdkSource)); err != nil {
			resp.ErrorMsg = "write nexusflow_sdk: " + err.Error()
			return resp
		}
	}

	if req.InputJSON != "" {
		if err := inst.WriteFile(ctx, "/tmp/input.json", []byte(req.InputJSON)); err != nil {
			resp.ErrorMsg = "write input: " + err.Error()
			return resp
		}
	}

	execCtx, cancel := context.WithTimeout(ctx, ttl)
	defer cancel()

	res, runErr := inst.RunCode(execCtx, req.Code, "/tmp/main.py", []string{"/tmp/input.json"})
	resp.Stdout = res.Stdout
	resp.Stderr = res.Stderr
	if runErr != nil {
		resp.ErrorMsg = runErr.Error()
		return resp
	}

	out, readErr := inst.ReadFile(execCtx, "/tmp/output.json")
	if readErr != nil || !json.Valid(out) {
		resp.OutputJSON = res.Stdout
	} else {
		resp.OutputJSON = string(out)
	}
	resp.Success = true
	return resp
}

// splitSandboxEnv extracts the embedded SDK source so it is not leaked into
// the process environment (which may be listed by user code).
func splitSandboxEnv(env map[string]string) (map[string]string, string) {
	if len(env) == 0 {
		return nil, ""
	}
	out := make(map[string]string, len(env))
	sdk := ""
	for key, value := range env {
		if key == "NEXUSFLOW_SDK_PY" {
			sdk = value
			continue
		}
		out[key] = value
	}
	return out, sdk
}

func pythonRuntime(runtime string) bool {
	rt := strings.ToLower(strings.TrimSpace(runtime))
	return rt == "" || strings.HasPrefix(rt, "python")
}

// sandboxEgress derives the temporary egress allowlist from the callback
// environment. The gateway URL is injected whenever a scoped token is issued;
// NEXUSFLOW_EGRESS_ALLOW can add extra hosts explicitly.
func sandboxEgress(env map[string]string) []string {
	allow := make([]string, 0, 4)
	seen := map[string]struct{}{}
	add := func(value string) {
		value = strings.TrimSpace(value)
		if value == "" {
			return
		}
		if _, ok := seen[value]; ok {
			return
		}
		seen[value] = struct{}{}
		allow = append(allow, value)
	}
	for _, item := range strings.Split(env["NEXUSFLOW_EGRESS_ALLOW"], ",") {
		add(item)
	}
	raw := strings.TrimSpace(env["NEXUSFLOW_GATEWAY_URL"])
	if raw != "" {
		if parsed, err := url.Parse(raw); err == nil {
			add(parsed.Host)
			add(parsed.Hostname())
		}
	}
	return allow
}
