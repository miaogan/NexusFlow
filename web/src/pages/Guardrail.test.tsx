import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  hasPermission: vi.fn(),
  getGuardrailPolicy: vi.fn(),
  updateGuardrailPolicy: vi.fn(),
  deleteGuardrailPolicy: vi.fn(),
  scanGuardrail: vi.fn(),
  listGuardrailEvents: vi.fn(),
  getGuardrailStats: vi.fn(),
}));

vi.mock("../api/client", () => api);

import Guardrail from "./Guardrail";

const defaultPolicy = {
  version: "t",
  mode: "observe",
  categories: {
    porn: { enabled: true, action: "block", threshold: 0.8 },
  },
  lexicon: { porn: ["色情"] },
  output: { mask_categories: [], refusal: "no" },
};

describe("Guardrail page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.hasPermission.mockReturnValue(true);
    api.getGuardrailPolicy.mockResolvedValue({
      tenant_id: "default",
      found: false,
      mode: "inherit",
      default_policy: defaultPolicy,
    });
    api.listGuardrailEvents.mockResolvedValue({ events: [] });
    api.getGuardrailStats.mockResolvedValue({
      total: 0,
      allow: 0,
      block: 0,
      review: 0,
      mask: 0,
      by_category: {},
    });
    api.updateGuardrailPolicy.mockResolvedValue({
      tenant_id: "default",
      found: true,
      mode: "observe",
      version: "v1",
      policy: defaultPolicy,
    });
    api.scanGuardrail.mockResolvedValue({
      action: "block",
      mode: "enforce",
      categories: [{ category: "porn", score: 1, detector: "rules" }],
      policy_version: "v1",
    });
    api.deleteGuardrailPolicy.mockResolvedValue({
      tenant_id: "default",
      found: false,
      mode: "inherit",
    });
  });

  it("loads the inherited policy into the editor", async () => {
    const { container } = render(<Guardrail />);

    await waitFor(() => expect(api.getGuardrailPolicy).toHaveBeenCalled());
    const textarea = container.querySelector("textarea");
    expect(textarea).not.toBeNull();
    await waitFor(() => {
      expect((textarea as HTMLTextAreaElement).value).toContain('"version": "t"');
    });
    expect(screen.getByText(/继承全局策略/)).toBeTruthy();
  });

  it("saves the edited policy with the selected mode", async () => {
    const { container } = render(<Guardrail />);
    await waitFor(() => expect(api.getGuardrailPolicy).toHaveBeenCalled());

    const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
    fireEvent.change(textarea, {
      target: { value: '{"version":"v2","categories":{}}' },
    });
    fireEvent.click(screen.getByText("保存策略"));

    await waitFor(() => expect(api.updateGuardrailPolicy).toHaveBeenCalledTimes(1));
    const input = api.updateGuardrailPolicy.mock.calls[0][0];
    expect(input.mode).toBe("observe");
    expect(input.policy).toEqual({ version: "v2", categories: {} });
  });

  it("dry-runs text and renders the verdict", async () => {
    render(<Guardrail />);
    await waitFor(() => expect(api.getGuardrailPolicy).toHaveBeenCalled());

    fireEvent.change(screen.getByPlaceholderText(/输入一段文本/), {
      target: { value: "色情内容" },
    });
    fireEvent.click(screen.getByText("检测"));

    await waitFor(() => expect(api.scanGuardrail).toHaveBeenCalledWith("色情内容", "input"));
    expect(await screen.findByText("block")).toBeTruthy();
    expect(screen.getByText(/命中：/)).toBeTruthy();
  });

  it("lists recent events with action and surface", async () => {
    api.listGuardrailEvents.mockResolvedValue({
      events: [
        {
          id: 1,
          ts: "2026-11-30T10:00:00Z",
          tenant_id: "default",
          trace_id: "tr-1",
          direction: "input",
          surface: "rag",
          mode: "enforce",
          action: "block",
          categories: ["porn"],
          max_score: 1,
          detector: "rules",
          latency_ms: 2,
          text_chars: 3,
          truncated: false,
          degraded: false,
          policy_version: "v1",
        },
      ],
    });
    render(<Guardrail />);
    await waitFor(() => expect(api.listGuardrailEvents).toHaveBeenCalled());

    fireEvent.click(screen.getByText("事件"));
    expect(await screen.findByText("input")).toBeTruthy();
    expect(screen.getByText("rag")).toBeTruthy();
  });
});
