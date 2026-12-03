import api, { apiUrl, getAccessToken, refreshAccessToken } from "./api";

// Clinic AI Assistant (D96). Every call is the signed-in user's own data.
export const getAssistantStatus = () => api.get("/ai/status");
export const getAssistantUsage = () => api.get("/ai/usage/me");
// Administrators (D137): can the server reach its AI model? `smoke` also sends one tiny test prompt.
export const getAssistantDiagnostics = (smoke = false) => api.get("/ai/diagnostics", { params: smoke ? { smoke: true } : {} });
export const listConversations = () => api.get("/ai/conversations");
export const getConversation = (id) => api.get(`/ai/conversations/${id}`);
export const deleteConversation = (id) => api.delete(`/ai/conversations/${id}`);
export const sendAssistantMessage = (data, signal) => api.post("/ai/messages", data, { signal });
export const decideAction = (conversationId, messageId, confirm) =>
  api.post(`/ai/conversations/${conversationId}/messages/${messageId}/decision`, { confirm });
export const deleteAssistantDocument = (id) => api.delete(`/ai/documents/${id}`);
export function uploadAssistantDocuments(files, conversationId, onProgress) {
  const form = new FormData();
  for (const file of files) form.append("files", file);
  if (conversationId) form.append("conversation_id", conversationId);
  return api.post("/ai/documents", form, {
    onUploadProgress: onProgress ? (e) => e.total && onProgress(Math.round((e.loaded / e.total) * 100)) : undefined,
  });
}

const LIMIT_CODES = new Set(["AI_USER_RATE_LIMITED", "AI_USER_DAILY_LIMIT", "AI_SERVER_BUSY", "AI_SERVER_DAILY_LIMIT"]);
const STREAM_PATH = "/ai/messages/stream";

// A reference for one request, sent as X-Request-ID (D137): the server uses it as its
// own request id when it is well formed, so the reference a user reads out matches the
// server's log, even when the answer never arrived.
export function newRequestId() {
  const random = globalThis.crypto?.randomUUID?.();
  if (random) return random.replace(/-/g, "");
  return `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`.padEnd(24, "0").slice(0, 32);
}

// One failure as an axios-shaped error (getErrorMessage and describeFailure read them),
// with what the browser knows: its own reference, the path and how long it took.
function failure(status, error, meta) {
  const err = status ? { response: { status, data: { error } } } : { message: error?.message ?? "Network error" };
  return Object.assign(err, { requestId: meta.requestId, path: STREAM_PATH, durationMs: Math.round(performance.now() - meta.started) });
}

// One SSE event block ("event: x" and "data: {...}" lines), or null for a comment
// (": keepalive") or an empty block. Lines may end in CRLF; `data` may span several lines.
export function parseEvent(block) {
  let event = null;
  const data = [];
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  }
  if (!event || data.length === 0) return null;
  return { event, data: data.join("\n") };
}

// Streams one message (Server-Sent Events over fetch, since EventSource cannot
// POST or send the Authorization header). `onDelta(text)` gets answer text as
// it arrives; resolves with the saved { conversation, user_message,
// assistant_message }. Failures reject with an axios-shaped error, so
// getErrorMessage() reads them like every other API error. Network chunks are
// buffered: one chunk may hold part of an event, or several.
export async function streamAssistantMessage(data, { signal, onDelta } = {}) {
  const meta = { requestId: newRequestId(), started: performance.now() };
  const post = () =>
    fetch(apiUrl(STREAM_PATH), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        Authorization: `Bearer ${getAccessToken()}`,
        "X-Request-ID": meta.requestId,
      },
      body: JSON.stringify(data),
      signal,
    });
  let response;
  try {
    response = await post();
    if (response.status === 401) {
      await refreshAccessToken(); // expired access token: refresh once, then retry
      response = await post();
    }
  } catch (err) {
    if (err?.name === "AbortError") throw err;
    if (err?.response) throw Object.assign(err, { requestId: meta.requestId, path: STREAM_PATH }); // refresh refused
    // Never reached the server (offline, DNS, blocked): nothing was received or saved.
    throw failure(null, { code: "NETWORK_ERROR", message: "Network error" }, meta);
  }
  if (!response.ok) {
    let body = null;
    try {
      body = await response.json();
    } catch {
      // not JSON (e.g. a proxy's own error page)
    }
    throw failure(response.status, body?.error ?? { code: `HTTP_${response.status}` }, meta);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const handle = (block) => {
    const parsed = parseEvent(block);
    if (!parsed) return undefined;
    let payload;
    try {
      payload = JSON.parse(parsed.data);
    } catch {
      throw failure(502, { code: "STREAM_MALFORMED", message: "The answer could not be read.", request_id: meta.requestId }, meta);
    }
    if (parsed.event === "delta") onDelta?.(payload.text);
    else if (parsed.event === "done") return payload;
    else if (parsed.event === "error") {
      // The server says which status this is (D137); older servers: usage limits are 429, the rest 503.
      const status = Number.isInteger(payload.status) ? payload.status : LIMIT_CODES.has(payload.code) ? 429 : 503;
      throw failure(status, payload, meta);
    }
    return undefined;
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let match;
      while ((match = /\r?\n\r?\n/.exec(buffer))) {
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const result = handle(block);
        if (result) return result;
      }
    }
    buffer += decoder.decode();
    const result = buffer.trim() ? handle(buffer) : undefined;
    if (result) return result;
  } catch (err) {
    if (err?.name === "AbortError" || err?.response) throw err;
    // The connection broke mid-answer.
  } finally {
    reader.releaseLock?.();
  }
  // The answer may or may not have been saved by the server: the caller checks before repeating it.
  throw failure(503, { code: "STREAM_INTERRUPTED", message: "The connection closed before the answer finished." }, meta);
}
