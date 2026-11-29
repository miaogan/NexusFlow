package gateway

import (
	"strings"
	"testing"
)

func TestFormatWorkflowContextRendersChunksAndText(t *testing.T) {
	var run workflowRunResponse
	run.Definition.Name = "问答增强"
	run.Definition.Version = 3
	run.Run.Status = "COMPLETED"
	run.Run.Results = []struct {
		NodeID string         `json:"node_id"`
		Output map[string]any `json:"output"`
		Error  string         `json:"error"`
	}{
		{
			NodeID: "retrieve",
			Output: map[string]any{
				"chunks": []any{
					map[string]any{
						"chunk_id": "chunk-1",
						"content":  "混合检索使用向量与 BM25",
						"meta":     map[string]any{"file_name": "guide.md"},
					},
				},
			},
		},
		{
			NodeID: "summary",
			Output: map[string]any{"answer": "已核对最新配置"},
		},
	}

	text := formatWorkflowContext(&run)
	for _, want := range []string{"问答增强 v3", "chunk-1", "guide.md", "混合检索", "已核对最新配置"} {
		if !strings.Contains(text, want) {
			t.Fatalf("context missing %q: %s", want, text)
		}
	}
}

func TestFormatWorkflowContextSkipsFailedNodes(t *testing.T) {
	var run workflowRunResponse
	run.Run.Results = []struct {
		NodeID string         `json:"node_id"`
		Output map[string]any `json:"output"`
		Error  string         `json:"error"`
	}{
		{
			NodeID: "retrieve",
			Output: map[string]any{
				"chunks": []any{map[string]any{"chunk_id": "x", "content": "boom"}},
			},
			Error: "search failed",
		},
	}
	if text := formatWorkflowContext(&run); text != "" {
		t.Fatalf("expected empty context for failed node, got %q", text)
	}
}

func TestMergeSystemPromptKeepsBudget(t *testing.T) {
	got := mergeSystemPrompt(strings.Repeat("a", 6500), strings.Repeat("b", 2000))
	if len([]rune(got)) > 7001 {
		t.Fatalf("merged prompt too long: %d", len([]rune(got)))
	}
	if !strings.Contains(got, "bbbb") {
		t.Fatal("workflow context was dropped")
	}
}
