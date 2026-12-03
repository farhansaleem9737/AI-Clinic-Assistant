import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAccessToken } from "./api";
import { parseEvent, streamAssistantMessage } from "./aiService";
import { describeFailure, logFailure } from "../utils/assistant";

// A fetch Response whose body arrives in the given pieces (split anywhere, like a network).
function sse(pieces, status = 200) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const piece of pieces) controller.enqueue(encoder.encode(piece));
      controller.close();
    },
  });
  return new Response(body, { status, headers: { "Content-Type": "text/event-stream" } });
}

const DONE = { conversation: { id: "c-1" }, user_message: { id: "u" }, assistant_message: { id: "a", content: "Hello there" } };

beforeEach(() => {
  setAccessToken("token-1");
  globalThis.fetch = vi.fn();
});
afterEach(() => vi.restoreAllMocks());

describe("streamAssistantMessage", () => {
  it("sends the token, passes each delta on, and resolves with the saved messages", async () => {
    const stream = 'event: delta\ndata: {"text":"Hel"}\n\nevent: delta\ndata: {"text":"lo there"}\n\nevent: done\ndata: ' + JSON.stringify(DONE) + "\n\n";
    // Split mid-event, as a network may.
    fetch.mockResolvedValue(sse([stream.slice(0, 17), stream.slice(17, 60), stream.slice(60)]));
    const deltas = [];
    const result = await streamAssistantMessage({ text: "hi" }, { onDelta: (t) => deltas.push(t) });
    expect(deltas).toEqual(["Hel", "lo there"]);
    expect(result).toEqual(DONE);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toMatch(/\/ai\/messages\/stream$/);
    expect(init.headers.Authorization).toBe("Bearer token-1");
    expect(JSON.parse(init.body)).toEqual({ text: "hi" });
  });

  it("an error event rejects like an API error", async () => {
    fetch.mockResolvedValue(sse(['event: error\ndata: {"code":"AI_RATE_LIMITED","message":"busy"}\n\n']));
    await expect(streamAssistantMessage({ text: "hi" })).rejects.toMatchObject({
      response: { status: 503, data: { error: { code: "AI_RATE_LIMITED", message: "busy" } } },
    });
  });

  it("a usage-limit error event rejects as 429 with the server's message", async () => {
    fetch.mockResolvedValue(sse(['event: error\ndata: {"code":"AI_USER_DAILY_LIMIT","message":"limit reached"}\n\n']));
    await expect(streamAssistantMessage({ text: "hi" })).rejects.toMatchObject({
      response: { status: 429, data: { error: { code: "AI_USER_DAILY_LIMIT", message: "limit reached" } } },
    });
  });

  it("a non-streaming error response keeps its status and body", async () => {
    fetch.mockResolvedValue(new Response(JSON.stringify({ error: { code: "AI_NOT_CONFIGURED", message: "not set up" } }), { status: 503 }));
    await expect(streamAssistantMessage({ text: "hi" })).rejects.toMatchObject({ response: { status: 503, data: { error: { code: "AI_NOT_CONFIGURED" } } } });
  });

  it("a stream that ends without done is reported, not treated as an answer", async () => {
    fetch.mockResolvedValue(sse(['event: delta\ndata: {"text":"half"}\n\n']));
    await expect(streamAssistantMessage({ text: "hi" })).rejects.toMatchObject({ response: { status: 503 } });
  });

  // ---- D137: production reliability ----

  it("names each request, so the server's log and the user's reference match", async () => {
    fetch.mockResolvedValue(sse(["event: done\ndata: " + JSON.stringify(DONE) + "\n\n"]));
    await streamAssistantMessage({ text: "hi" });
    expect(fetch.mock.calls[0][1].headers["X-Request-ID"]).toMatch(/^[A-Za-z0-9-]{16,64}$/);
  });

  it("reads several events in one chunk, CRLF line ends and keepalive comments", async () => {
    const deltas = [];
    fetch.mockResolvedValue(
      sse([': keepalive\r\n\r\nevent: delta\r\ndata: {"text":"A"}\r\n\r\nevent: delta\ndata: {"text":"B"}\n\n: keepalive\n\nevent: done\ndata: ' + JSON.stringify(DONE)])
    );
    expect(await streamAssistantMessage({ text: "hi" }, { onDelta: (t) => deltas.push(t) })).toEqual(DONE);
    expect(deltas).toEqual(["A", "B"]); // the last event had no blank line after it and still counts
  });

  it("an unreadable event is a malformed answer, with the request's own reference", async () => {
    fetch.mockResolvedValue(sse(["event: delta\ndata: {not json\n\n"]));
    const err = await streamAssistantMessage({ text: "hi" }).catch((e) => e);
    expect(err.response.data.error.code).toBe("STREAM_MALFORMED");
    expect(describeFailure(err)).toMatchObject({ kind: "malformed", reference: err.requestId.slice(0, 8) });
  });

  it("uses the status the server gives an error event", async () => {
    fetch.mockResolvedValue(
      sse(['event: error\ndata: {"code":"NOT_FOUND","message":"Conversation not found","status":404,"request_id":"abcdef0123456789"}\n\n'])
    );
    const err = await streamAssistantMessage({ text: "hi" }).catch((e) => e);
    expect(err.response.status).toBe(404);
    expect(describeFailure(err)).toMatchObject({ kind: "refused", message: "Conversation not found", reference: "abcdef01", received: true });
  });

  it("a proxy's non-JSON error page and a network failure are told apart", async () => {
    fetch.mockResolvedValue(new Response("<html>Bad gateway</html>", { status: 502 }));
    const proxy = await streamAssistantMessage({ text: "hi" }).catch((e) => e);
    expect(proxy.response).toMatchObject({ status: 502, data: { error: { code: "HTTP_502" } } });
    expect(describeFailure(proxy)).toMatchObject({ kind: "unavailable", received: false });

    fetch.mockRejectedValue(new TypeError("Failed to fetch"));
    const offline = await streamAssistantMessage({ text: "hi" }).catch((e) => e);
    expect(offline.response).toBeUndefined();
    expect(describeFailure(offline)).toMatchObject({ kind: "network", received: false, uncertain: true, reference: offline.requestId.slice(0, 8) });
  });

  it("logs one safe diagnostic line per failure: no message text, no token", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fetch.mockResolvedValue(
      sse(['event: error\ndata: {"code":"AI_PROVIDER_BUSY","message":"busy","status":503,"category":"provider_overloaded","retryable":true,"request_id":"0123456789abcdef"}\n\n'])
    );
    const err = await streamAssistantMessage({ text: "my private symptom" }).catch((e) => e);
    logFailure(err, describeFailure(err));
    expect(warn).toHaveBeenCalledTimes(1);
    const [label, details] = warn.mock.calls[0];
    expect(label).toBe("[Clinic AI] Request failed");
    expect(details).toMatchObject({ reference: "01234567", path: "/ai/messages/stream", status: 503, code: "AI_PROVIDER_BUSY", category: "provider_overloaded", retryable: true });
    expect(JSON.stringify(details)).not.toMatch(/private symptom|token-1/);
  });
});

describe("describeFailure (D137)", () => {
  const fail = (status, error) => ({ response: { status, data: { error } } });
  it("says what happened in plain words, and when trying again can help", () => {
    expect(describeFailure(fail(503, { code: "AI_PROVIDER_BUSY" }))).toMatchObject({
      message: "The AI service is temporarily busy. Please try again shortly.", retry: true,
    });
    expect(describeFailure(fail(503, { code: "AI_AUTH_FAILED" }))).toMatchObject({ kind: "server_setup", retry: false });
    expect(describeFailure(fail(503, { code: "AI_MODEL_UNAVAILABLE" }))).toMatchObject({ kind: "server_setup", retry: false });
    expect(describeFailure(fail(401, { code: "AUTHENTICATION_FAILED" }))).toMatchObject({
      message: "Your session has expired. Please sign in again.", retry: false,
    });
    expect(describeFailure(fail(429, { code: "AI_USER_DAILY_LIMIT" }))).toMatchObject({
      message: "You have reached your daily AI message limit. It resets tomorrow.", retry: false,
    });
    expect(describeFailure(fail(503, { code: "DATABASE_UNAVAILABLE" }))).toMatchObject({ kind: "database", retry: true });
  });
});

describe("parseEvent", () => {
  it("joins multi-line data and ignores comments", () => {
    expect(parseEvent('event: delta\ndata: {"a":\ndata: 1}')).toEqual({ event: "delta", data: '{"a":\n1}' });
    expect(parseEvent(": keepalive")).toBeNull();
  });
});
