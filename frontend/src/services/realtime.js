import api, { apiUrl } from "./api";

/**
 * Live updates (D122): one WebSocket per browser tab, shared by every page.
 *
 * Events only say what changed ({ type, resource, resource_id, payload });
 * pages re-read the data through the REST API, which stays the source of
 * truth. Nothing depends on the socket: when it is down the app works as
 * before (pages load on open; the bell and queue fall back to polling), and
 * after every reconnect listeners get a "resync" event to re-read what they show.
 *
 * Opening: POST /realtime/ticket (normal Bearer auth) → a one-time ticket,
 * sent as the socket's first message. No token ever goes in the URL.
 */

// cooldown: several attempts in a row failed (DNS, server down); one try every few minutes until
// the network comes back ("online") or a try succeeds.
export const STATUS = { idle: "idle", connecting: "connecting", open: "open", offline: "offline", cooldown: "cooldown" };
export const RESYNC = "resync"; // a pseudo-event sent to listeners after a reconnect
// A pseudo-event: the account's roles changed (the server asked for a reconnect);
// the signed-in user is re-read so menus and permissions follow.
export const ACCOUNT_CHANGED = "account.changed";

const HEARTBEAT_MS = 25_000; // ping this often…
const PONG_TIMEOUT_MS = 10_000; // …and give up on the socket if no pong comes back in time
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
const TOO_MANY = 4429;
const RECONNECT = 4000;
// After this many failed attempts in a row, stop the fast retries: one attempt per COOLDOWN_MS.
// navigator.onLine stays true through a DNS failure (ERR_NAME_NOT_RESOLVED), a captive portal
// or a server outage, so without this a tab asked for a ticket every ~30 s for ever.
const MAX_FAST_ATTEMPTS = 6;
const COOLDOWN_MS = 5 * 60_000;
const STABLE_MS = 30_000; // a connection that lasted this long resets the backoff
const VISIBLE_MIN_GAP_MS = 10_000; // returning to the tab skips the backoff at most this often
const RETRY_AFTER_MAX_MS = COOLDOWN_MS;

const warned = new Set();
function configError(message) {
  if (warned.has(message)) return;
  warned.add(message);
  console.error(`[realtime] ${message}; live updates are off (the app keeps working without them)`);
}

/**
 * A configured socket URL, checked: ws(s):// (http(s):// is converted), and never
 * ws:// from an https:// page, which the browser blocks as mixed content (and the
 * client would retry for ever). null when unusable.
 */
function checkedSocketUrl(configured, location) {
  let parsed;
  try {
    parsed = new URL(configured);
  } catch {
    configError("VITE_REALTIME_URL is not a valid URL");
    return null;
  }
  if (parsed.protocol === "http:") parsed.protocol = "ws:";
  else if (parsed.protocol === "https:") parsed.protocol = "wss:";
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    configError("VITE_REALTIME_URL must start with wss:// (or ws:// in development)");
    return null;
  }
  if (parsed.protocol === "ws:" && new URL(location.href).protocol === "https:") {
    configError("VITE_REALTIME_URL uses ws:// on an https page (blocked by the browser); use wss://");
    return null;
  }
  return parsed.toString();
}

/**
 * Where the socket connects. VITE_REALTIME_URL when set: in production the
 * REST calls go through Vercel's /api rewrite, which cannot carry a WebSocket,
 * so the socket goes straight to the API host (wss://<api-host>/api/v1/ws).
 * Otherwise ws(s)://<host>/api/v1/ws from the API base URL (development: the
 * Vite proxy forwards it).
 *
 * null when it cannot work (D130): a production build with a relative API base
 * and no VITE_REALTIME_URL would send the handshake through the Vercel rewrite,
 * which drops the Upgrade header, so the API answers 404 and the tab retried
 * for ever. The app then simply stays on its polling fallback.
 */
export function socketUrl(
  base = apiUrl(""),
  location = window.location,
  configured = import.meta.env.VITE_REALTIME_URL,
  production = import.meta.env.PROD,
) {
  if (configured) return checkedSocketUrl(configured, location);
  if (production && !/^https?:\/\//i.test(base)) return null;
  const absolute = new URL(base, location.href);
  absolute.protocol = absolute.protocol === "https:" ? "wss:" : "ws:";
  absolute.pathname = `${absolute.pathname.replace(/\/$/, "")}/ws`;
  absolute.search = "";
  return absolute.toString();
}

/** Full jitter: a random wait up to the exponential cap, so clients don't reconnect in step. */
export function backoffDelay(attempt, random = Math.random) {
  const cap = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** attempt);
  return Math.round(cap / 2 + (random() * cap) / 2);
}

/**
 * What a failed ticket request means. `retry: false` stops trying until the next
 * start (sign-in): retrying a refused or misrouted request only repeats the error.
 */
export function classifyTicketFailure(err) {
  const status = err?.response?.status;
  if (!status) return { kind: "network", retry: true }; // DNS, offline, CORS, timeout
  // 401: the API client already tried a refresh; if that failed, it ends the session.
  if (status === 401) return { kind: "unauthenticated", status, retry: false };
  if (status === 403) return { kind: "forbidden", status, retry: false };
  // 404: live updates switched off (REALTIME_DISABLED) or the /api route is misconfigured.
  if (status === 404) return { kind: "not-found", status, retry: false };
  if (status === 429) {
    const header = Number(err.response.headers?.["retry-after"]);
    const retryAfterMs = Number.isFinite(header) && header > 0 ? Math.min(header * 1000, RETRY_AFTER_MAX_MS) : 0;
    return { kind: "rate-limited", status, retry: true, retryAfterMs };
  }
  if (status === 408 || status >= 500) return { kind: "server", status, retry: true };
  return { kind: "client-error", status, retry: false };
}

export function createRealtimeClient({
  requestTicket = () => api.post("/realtime/ticket").then((res) => res.data.ticket),
  WebSocketImpl = globalThis.WebSocket,
  url = () => socketUrl(),
  random = Math.random,
  win = typeof window === "undefined" ? null : window,
  doc = typeof document === "undefined" ? null : document,
  now = () => Date.now(),
  // Diagnostics: state changes only (never tickets, tokens or user data), once per streak.
  log = (level, message, fields) => console[level](`[realtime] ${message}`, fields ?? ""),
} = {}) {
  const listeners = new Set();
  const statusListeners = new Set();
  let status = STATUS.idle;
  let started = false;
  let generation = 0; // bumped by stop(): late callbacks of an old socket are ignored
  let socket = null;
  let attempt = 0; // failed attempts in a row
  let pending = null; // the attempt whose ticket request is in flight: never two at once
  let deferred = false; // a retry came due while the tab was hidden: made when it is visible again
  let lastAttemptAt = -Infinity;
  let openedAt = null;
  let everOpened = false;
  let retryTimer = null;
  let heartbeatTimer = null;
  let pongTimer = null;
  const watches = new Map(); // patient id → how many components watch that record

  const setStatus = (next) => {
    if (next === status) return;
    status = next;
    statusListeners.forEach((fn) => fn(status));
  };
  const dispatch = (event) => {
    listeners.forEach((fn) => {
      try {
        fn(event);
      } catch (err) {
        console.error("realtime listener failed", err); // one page's bug must not stop the others
      }
    });
  };
  const clearTimers = () => {
    clearTimeout(retryTimer);
    clearInterval(heartbeatTimer);
    clearTimeout(pongTimer);
    retryTimer = heartbeatTimer = pongTimer = null;
  };
  const dropSocket = () => {
    if (!socket) return;
    const old = socket;
    socket = null;
    old.onopen = old.onmessage = old.onclose = old.onerror = null;
    try {
      old.close(1000);
    } catch {
      /* already closed */
    }
  };
  const online = () => !win?.navigator || win.navigator.onLine !== false;

  const scheduleRetry = (minimum = 0) => {
    if (!started) return;
    clearTimers();
    if (!online()) {
      setStatus(STATUS.offline); // the "online" event reconnects
      return;
    }
    if (attempt >= MAX_FAST_ATTEMPTS) {
      if (status !== STATUS.cooldown) log("warn", "still unreachable; trying again every few minutes", { attempts: attempt });
      setStatus(STATUS.cooldown);
      retryTimer = setTimeout(connect, Math.max(minimum, COOLDOWN_MS + Math.round(random() * 30_000)));
      return;
    }
    setStatus(STATUS.connecting);
    retryTimer = setTimeout(connect, Math.max(minimum, backoffDelay(attempt, random)));
    attempt += 1;
  };

  // A connection that stayed up resets the backoff; one closed right after opening does not
  // (a server that accepts then drops must not be hammered).
  const noteClosed = () => {
    if (openedAt !== null && now() - openedAt >= STABLE_MS) attempt = 0;
    openedAt = null;
  };

  const startHeartbeat = (ws) => {
    heartbeatTimer = setInterval(() => {
      if (ws.readyState !== 1) return;
      ws.send('{"type":"ping"}');
      clearTimeout(pongTimer);
      // No answer: the connection is dead even if the browser hasn't noticed (sleep, network change).
      pongTimer = setTimeout(() => {
        dropSocket();
        noteClosed();
        scheduleRetry();
      }, PONG_TIMEOUT_MS);
    }, HEARTBEAT_MS);
  };

  async function connect() {
    if (!started || socket || pending) return;
    retryTimer = null;
    const target = url();
    if (!target) {
      setStatus(STATUS.idle); // live updates are not configured for this deployment: never retry
      return;
    }
    // A retry in a background tab waits for the tab to be shown (the first connect does not).
    if (attempt > 0 && doc?.visibilityState === "hidden") {
      deferred = true;
      return;
    }
    deferred = false;
    const mine = generation;
    const token = {};
    pending = token;
    lastAttemptAt = now();
    if (status !== STATUS.cooldown) setStatus(STATUS.connecting);
    let ticket;
    try {
      ticket = await requestTicket();
    } catch (err) {
      if (pending === token) pending = null;
      if (mine !== generation || !started) return;
      const failure = classifyTicketFailure(err);
      if (!failure.retry) {
        log("warn", "ticket refused; live updates off until the next sign-in", { reason: failure.kind, status: failure.status });
        setStatus(STATUS.idle);
        return;
      }
      if (attempt === 0) log("warn", "ticket request failed; retrying with backoff", { reason: failure.kind, status: failure.status });
      scheduleRetry(failure.retryAfterMs ?? 0);
      return;
    } finally {
      if (pending === token) pending = null;
    }
    if (mine !== generation || !started) return;

    const ws = new WebSocketImpl(target);
    socket = ws;
    ws.onopen = () => ws.send(JSON.stringify({ type: "auth", ticket }));
    ws.onmessage = (message) => {
      let data;
      try {
        data = JSON.parse(message.data);
      } catch {
        return; // not ours
      }
      if (data?.type === "ready") {
        const reconnected = everOpened;
        everOpened = true;
        openedAt = now();
        if (attempt >= 2) log("info", "connected again", { attempts: attempt });
        setStatus(STATUS.open);
        startHeartbeat(ws);
        // Watches belong to a connection: ask again on every new one (the server re-checks each).
        for (const patientId of watches.keys()) ws.send(JSON.stringify({ type: "watch", patient_id: patientId }));
        if (reconnected) dispatch({ type: RESYNC }); // events may have been missed while away
      } else if (data?.type === "pong") {
        clearTimeout(pongTimer);
      } else if (data?.version === 1 && typeof data.type === "string" && data.type.includes(".")) {
        dispatch(data);
      } // anything else (errors, unknown versions) is ignored
    };
    ws.onclose = (event) => {
      if (socket !== ws) return;
      socket = null;
      clearTimers();
      noteClosed();
      if (event.code === RECONNECT) {
        attempt = 0; // roles changed: reconnect promptly, and re-read who is signed in
        dispatch({ type: ACCOUNT_CHANGED });
      }
      // Too many tabs: wait the longest; a refused ticket: a new one after the usual backoff.
      scheduleRetry(event.code === TOO_MANY ? BACKOFF_MAX_MS : 0);
    };
    ws.onerror = () => {}; // followed by onclose
  }

  // The network is back: a real signal, so the backoff starts over (unless an attempt is under way).
  const onOnline = () => {
    if (!started || socket || pending) return;
    attempt = 0;
    clearTimers();
    connect();
  };
  const onOffline = () => {
    if (!started) return;
    clearTimers();
    dropSocket();
    setStatus(STATUS.offline);
  };
  // Back to a tab that slept: make the retry that came due while hidden, or skip the rest of a
  // backoff — but not more often than every VISIBLE_MIN_GAP_MS (switching apps on a phone must
  // not fire a request each time), and never during a cooldown (a failing network stays failing).
  const onVisible = () => {
    if (!started || socket || pending || doc?.visibilityState !== "visible") return;
    if (deferred) {
      connect();
      return;
    }
    if (status === STATUS.connecting && retryTimer && now() - lastAttemptAt >= VISIBLE_MIN_GAP_MS) {
      clearTimers();
      connect();
    }
  };

  return {
    /** Connect (signed in). Calling it again while started does nothing. */
    start() {
      if (started) return;
      started = true;
      attempt = 0;
      deferred = false;
      win?.addEventListener("online", onOnline);
      win?.addEventListener("offline", onOffline);
      doc?.addEventListener("visibilitychange", onVisible);
      connect();
    },
    /** Disconnect (sign-out, layout unmount). No reconnect afterwards. */
    stop() {
      if (!started) return;
      started = false;
      generation += 1;
      everOpened = false;
      pending = null; // an answer still on its way is ignored (generation)
      deferred = false;
      openedAt = null;
      clearTimers();
      dropSocket();
      win?.removeEventListener("online", onOnline);
      win?.removeEventListener("offline", onOffline);
      doc?.removeEventListener("visibilitychange", onVisible);
      setStatus(STATUS.idle);
    },
    /** Listen to events (and RESYNC). The same function twice is still called once. Returns the unsubscribe. */
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /**
     * Hear changes to one patient's health record (a treating doctor's open
     * patient page). The server allows it only to those who may read the record.
     * Returns the function that stops watching.
     */
    watch(patientId) {
      const count = watches.get(patientId) ?? 0;
      watches.set(patientId, count + 1);
      if (count === 0 && socket?.readyState === 1 && status === STATUS.open) {
        socket.send(JSON.stringify({ type: "watch", patient_id: patientId }));
      }
      let done = false;
      return () => {
        if (done) return;
        done = true;
        const left = (watches.get(patientId) ?? 1) - 1;
        if (left > 0) {
          watches.set(patientId, left);
          return;
        }
        watches.delete(patientId);
        if (socket?.readyState === 1) socket.send(JSON.stringify({ type: "unwatch", patient_id: patientId }));
      };
    },
    onStatus(listener) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    get status() {
      return status;
    },
    get connected() {
      return status === STATUS.open;
    },
  };
}

// The app's one client.
const realtime = createRealtimeClient();
export default realtime;
