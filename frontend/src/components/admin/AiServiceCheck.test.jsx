import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getAssistantDiagnostics } from "../../services/aiService";
import AiServiceCheck from "./AiServiceCheck";

vi.mock("../../services/aiService");

beforeEach(() => vi.resetAllMocks());

describe("AI assistant service check (D137)", () => {
  it("says why the server cannot reach its model, and what to fix", async () => {
    getAssistantDiagnostics.mockResolvedValue({
      data: {
        ok: false, code: "AI_AUTH_FAILED", category: "provider_auth_failed", provider_status: 403, provider: "gemini",
        model: "gemini-3.5-flash-lite", key_present: true, cleaned_pasted_values: true,
      },
    });
    render(<AiServiceCheck />);
    await userEvent.click(screen.getByRole("button", { name: "Check" }));
    expect(await screen.findByText("Not working (AI_AUTH_FAILED)")).toBeInTheDocument();
    expect(screen.getByText("HTTP 403")).toBeInTheDocument();
    expect(screen.getByText(/Google rejected the server's API key/)).toBeInTheDocument();
    expect(screen.getByText(/extra spaces or quotes/)).toBeInTheDocument();
    expect(getAssistantDiagnostics).toHaveBeenCalledWith(false);
  });

  it("can also send one test prompt", async () => {
    getAssistantDiagnostics.mockResolvedValue({ data: { ok: true, provider: "gemini", model: "m", key_present: true } });
    render(<AiServiceCheck />);
    await userEvent.click(screen.getByRole("button", { name: "Check with a test prompt" }));
    expect(await screen.findByText("Working")).toBeInTheDocument();
    expect(getAssistantDiagnostics).toHaveBeenCalledWith(true);
  });
});
