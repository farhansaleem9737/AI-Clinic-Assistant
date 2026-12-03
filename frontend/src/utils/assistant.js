// Helpers for the floating Clinic AI Assistant (D96).

export const LAUNCHER_STORAGE_KEY = "clinic-ai-launcher-position";
export const EDGE_GAP = 24;
export const SNAP_DISTANCE = 40;
export const DRAG_THRESHOLD = 6;
export const launcherSize = (width) => (width <= 640 ? 60 : 72);

/** Keep the launcher fully on screen. */
export function clampPosition({ x, y }, viewport, size) {
  const maxX = Math.max(0, viewport.width - size - 8);
  const maxY = Math.max(0, viewport.height - size - 8);
  return { x: Math.min(Math.max(8, x), maxX), y: Math.min(Math.max(8, y), maxY) };
}

export const defaultPosition = (viewport, size) => ({ x: viewport.width - size - EDGE_GAP, y: viewport.height - size - EDGE_GAP });

/** Released close to the left or right edge: settle at the usual gap. Anywhere else stays put. */
export function snapToEdge(position, viewport, size) {
  if (position.x < SNAP_DISTANCE) return { ...position, x: EDGE_GAP };
  if (viewport.width - (position.x + size) < SNAP_DISTANCE) return { ...position, x: viewport.width - size - EDGE_GAP };
  return position;
}

export function loadPosition(viewport, size) {
  try {
    const saved = JSON.parse(window.localStorage.getItem(LAUNCHER_STORAGE_KEY) ?? "null");
    if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) return clampPosition(saved, viewport, size);
  } catch {
    // storage blocked or corrupt: fall back to the default corner
  }
  return defaultPosition(viewport, size);
}

export function savePosition(position) {
  try {
    window.localStorage.setItem(LAUNCHER_STORAGE_KEY, JSON.stringify(position));
  } catch {
    // private mode: position simply is not remembered
  }
}

export const ACCEPT = ".pdf,.png,.jpg,.jpeg,.webp,.docx,.txt";
const EXTENSIONS = ["pdf", "png", "jpg", "jpeg", "webp", "docx", "txt"];

/** Client-side checks; the server checks again from the bytes. */
export function checkFiles(files, { maxFiles, maxBytes, already = 0 }) {
  const accepted = [];
  const errors = [];
  for (const file of files) {
    const extension = file.name.split(".").pop()?.toLowerCase();
    if (!EXTENSIONS.includes(extension)) errors.push(`${file.name}: not a supported file type.`);
    else if (file.size === 0) errors.push(`${file.name}: the file is empty.`);
    else if (file.size > maxBytes) errors.push(`${file.name}: larger than ${Math.round(maxBytes / (1024 * 1024))} MB.`);
    else if (already + accepted.length >= maxFiles) errors.push(`${file.name}: at most ${maxFiles} files per message.`);
    else accepted.push(file);
  }
  return { accepted, errors };
}

export const fileSize = (bytes) =>
  bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

// Welcome-screen suggestions (D97; role-aware D100). Each starts a real
// request and needs a capability the server reports for this user.
export const SUGGESTIONS = {
  find: {
    capability: "find_doctors",
    title: "Find a Doctor",
    text: "Search by specialty, department or name.",
    prompt: "Help me find a doctor by name, specialty, department, or professional experience.",
    tone: "blue",
    icon: "search",
  },
  book: {
    capability: "book_appointment",
    title: "Book Appointment",
    text: "Find available slots and schedule your visit.",
    prompt: "Help me book an appointment.",
    tone: "green",
    icon: "calendar",
  },
  mine: {
    capability: "my_appointments",
    title: "My Appointments",
    text: "See your upcoming visits.",
    prompt: "Show my upcoming appointments.",
    tone: "purple",
    icon: "list",
  },
  reschedule: {
    capability: "clinic_help",
    title: "How Can I Reschedule?",
    text: "Steps and clinic policy.",
    prompt: "How can I reschedule an appointment?",
    tone: "orange",
    icon: "help",
  },
  reports: {
    capability: "medical_documents",
    title: "My Medical Reports",
    text: "List and explain your uploaded reports.",
    prompt: "What medical documents have I uploaded?",
    tone: "purple",
    icon: "file",
  },
  services: {
    capability: "find_doctors",
    title: "Clinic Services",
    text: "Explore departments and services.",
    prompt: "What departments and services does the clinic offer?",
    tone: "orange",
    icon: "stethoscope",
  },
  today: {
    capability: "appointments_overview",
    title: "Today's Appointments",
    text: "Everything booked for today.",
    prompt: "Show today's appointments.",
    tone: "blue",
    icon: "list",
  },
  schedule: {
    capability: "appointments_overview",
    title: "Show My Schedule",
    text: "The next seven days.",
    prompt: "Show my schedule for the next 7 days.",
    tone: "green",
    icon: "calendar",
  },
  findPatient: {
    capability: "find_patient",
    title: "Find a Patient",
    text: "Search by name or MRN.",
    prompt: "Help me find a patient.",
    tone: "purple",
    icon: "user",
  },
  availability: {
    capability: "find_doctors",
    title: "Check Doctor Availability",
    text: "Free slots for a doctor.",
    prompt: "Check a doctor's availability.",
    tone: "green",
    icon: "calendar",
  },
  stats: {
    capability: "dashboard_figures",
    title: "Appointment Statistics",
    text: "Today's and upcoming counts.",
    prompt: "Show appointment statistics.",
    tone: "purple",
    icon: "chart",
  },
  departments: {
    capability: "clinic_help",
    title: "Manage Departments",
    text: "Where and how to manage them.",
    prompt: "Help me manage departments.",
    tone: "orange",
    icon: "help",
  },
};

// Preferred suggestions per role; the first role the user has wins.
const ROLE_SUGGESTIONS = [
  ["admin", ["stats", "departments", "today", "find"]],
  ["receptionist", ["findPatient", "availability", "today", "find"]],
  ["doctor", ["today", "schedule", "stats", "find"]],
  ["patient", ["find", "book", "reports", "mine"]],
];
const FILLERS = ["services", "reschedule", "find", "stats"];

/**
 * Up to four suggestions for this user (D100): their role's set, keeping only
 * what the server says they can use, topped up with general ones. When the
 * assistant is not set up, the role's set is shown (disabled, with the reason).
 */
export function suggestionsFor(status) {
  const roles = status?.roles ?? [];
  const keys = (ROLE_SUGGESTIONS.find(([role]) => roles.includes(role)) ?? ROLE_SUGGESTIONS.at(-1))[1];
  if (!status?.configured) return keys.map((key) => ({ key, ...SUGGESTIONS[key] }));
  const usable = (key) => status.capabilities?.includes(SUGGESTIONS[key].capability);
  const chosen = keys.filter(usable);
  for (const key of FILLERS) {
    if (chosen.length >= 4) break;
    if (!chosen.includes(key) && usable(key)) chosen.push(key);
  }
  return chosen.map((key) => ({ key, ...SUGGESTIONS[key] }));
}

/** Why a suggestion is off, or null when it can be used. */
export function unavailableReason(action, status) {
  if (!status?.configured) return "The assistant is not set up yet.";
  return status.capabilities?.includes(action.capability) ? null : "Not available for your account.";
}

/** "12 of 20 messages left today", or null when there is no daily limit. */
export function usageNote(usage) {
  if (!usage || !usage.daily_limit) return null;
  const left = usage.remaining_today ?? 0;
  return left === 0 ? "Daily message limit reached. It resets tomorrow." : `${left} of ${usage.daily_limit} messages left today`;
}

// What to tell the user when an assistant request fails (D108), from the
// error's status and code only: never server internals or provider text.
// `retry`: Try again can help. `uncertain`: the connection broke, so the
// server may have finished and saved the answer; check before sending again.
const RATE_LIMITED = new Set(["AI_RATE_LIMITED", "AI_USER_RATE_LIMITED", "AI_SERVER_BUSY"]);
const LIMIT_REACHED = new Set(["AI_USER_DAILY_LIMIT", "AI_SERVER_DAILY_LIMIT", "AI_QUOTA_EXHAUSTED"]);
// The server's AI set-up is wrong (key, model, region, a rejected request): retrying cannot
// help until the clinic fixes it; the reference lets them find it in the server log (D137).
const SERVER_SETUP = new Set(["AI_AUTH_FAILED", "AI_MODEL_UNAVAILABLE", "AI_NOT_CONFIGURED", "AI_REGION_UNSUPPORTED", "AI_REQUEST_REJECTED"]);
const FAILURE_TITLE = "Couldn't complete that response";

export function describeFailure(err) {
  const status = err?.response?.status;
  const error = err?.response?.data?.error ?? {};
  // D132/D137: the request's reference (first 8 characters): the server's request id, or
  // the browser's own when no answer arrived. The server uses the browser's id when it
  // receives the request, so both name the same log lines.
  const id = typeof error.request_id === "string" ? error.request_id : err?.requestId;
  const reference = typeof id === "string" ? id.slice(0, 8) : null;
  // `received`: the server answered (so the message reached it), even though no answer was saved.
  const received = Boolean(err?.response) && error.code !== "STREAM_INTERRUPTED" && !String(error.code ?? "").startsWith("HTTP_");
  const failure = (kind, message, { retry = true, uncertain = false } = {}) => ({
    kind, title: FAILURE_TITLE, message, retry, uncertain, reference, received, code: error.code ?? null, status: status ?? null,
  });
  if (!err?.response) {
    // No answer at all. The connection may have dropped after the server received the
    // message, so Try again first checks for a saved answer (uncertain).
    return failure("network", "Unable to connect to the assistant. Check your connection and try again.", { uncertain: true });
  }
  if (error.code === "STREAM_INTERRUPTED") {
    return failure("network", "Connection interrupted. Check your internet connection and try again.", { uncertain: true });
  }
  if (status === 401) {
    return failure("session", "Your session has expired. Please sign in again.", { retry: false });
  }
  if (error.code === "AI_TIMEOUT" || status === 504) {
    return failure("timeout", "This request is taking longer than expected. You can try again.");
  }
  if (error.code === "AI_PROVIDER_BUSY") {
    return failure("provider_busy", "The AI service is temporarily busy. Please try again shortly.");
  }
  if (RATE_LIMITED.has(error.code)) {
    return failure("rate_limit", "The assistant is receiving too many requests right now. Please try again in a moment.");
  }
  if (error.code === "AI_USER_DAILY_LIMIT") {
    return failure("limit", "You have reached your daily AI message limit. It resets tomorrow.", { retry: false });
  }
  if (LIMIT_REACHED.has(error.code)) {
    // Our own limit messages say when it resets; trying again now cannot help.
    return failure("limit", error.message || "The assistant's limit for today has been reached.", { retry: false });
  }
  if (SERVER_SETUP.has(error.code)) {
    return failure(
      "server_setup",
      "The assistant isn't available right now because of a problem with the clinic's AI set-up. Please try again later; quote the reference if you contact the clinic.",
      { retry: false }
    );
  }
  if (error.code === "AI_BUSY") {
    return failure("busy", "The assistant is busy answering other people right now. Please try again in a moment.");
  }
  if (error.code === "DATABASE_UNAVAILABLE") {
    return failure("database", "The clinic system had a brief connection problem. Nothing was booked or changed. Please try again.");
  }
  if (error.code === "STREAM_MALFORMED") {
    return failure("malformed", "The answer could not be read. Please try again.", { uncertain: true });
  }
  if (error.code === "AI_FAILED") {
    // An unexpected server error: nothing of this request was kept, so nothing was booked or changed.
    return failure("server", "Something went wrong on our side while answering. Nothing was booked or changed. Please try again.");
  }
  if (status >= 500) return failure("unavailable", "The assistant is temporarily unavailable. Please try again shortly.");
  if (status >= 400 && error.message) {
    // A rule of this clinic (e.g. documents switched off): the same request would fail again.
    return failure("refused", error.message, { retry: false });
  }
  return failure("unknown", "Something went wrong while preparing your response. Please try again.");
}

// The build this page came from (D137), for diagnostics: set at build time (vite.config.js).
export const BUILD = typeof __APP_BUILD__ === "string" ? __APP_BUILD__ : "dev";

// One console line per failed assistant request (D137): what a developer needs to find
// it in the server log, and nothing private (no message text, tokens, cookies or health
// data). Called once per failure, so a failure is never logged twice.
export function logFailure(err, described) {
  console.warn("[Clinic AI] Request failed", {
    reference: described.reference,
    path: err?.path ?? null,
    status: described.status,
    code: described.code,
    category: err?.response?.data?.error?.category ?? described.kind,
    retryable: err?.response?.data?.error?.retryable ?? described.retry,
    received: described.received,
    durationMs: err?.durationMs ?? null,
    build: BUILD,
  });
}

// Markdown links keep only their text, and absolute URLs are dropped: the cards
// under an answer carry the app's own links (older answers may contain
// http://localhost:5173/... from before the server removed them).
export const withoutLinks = (text) =>
  withoutInternalNotes(text)
    .replace(/\[([^\]]+)\]\([^()\s]+\)/g, "$1")
    .replace(/\s*\(?<?https?:\/\/[^\s)>]+>?\)?/g, "");

// D133: the server removes internal notes and record ids from answers; answers saved
// before that may still contain them ("Shown to the user: ...", "doctor_id 01a0..."). Never shown.
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
export const withoutInternalNotes = (text) =>
  (text ?? "")
    .replace(/\[\s*shown to the user\s*:[^\]]*\]?/gi, "")
    .replace(/^[ \t>*•-]*\(?\s*shown to the user\s*:[^\n]*(?:\n|$)/gim, "")
    .replace(new RegExp(`\\b(?:doctor|document|appointment|patient|conversation|message)[ _]?id\\b\\s*[:=#]?\\s*${UUID}(?:,\\s*)?`, "gi"), "")
    .replace(new RegExp(`\\b${UUID}\\b(?:,\\s*)?`, "gi"), "")
    .replace(/\s*\(\s*[,;]?\s*\)/g, "")
    .replace(/\n{3,}/g, "\n\n");

/**
 * "Specialization · Department", with a label only once when both name the same thing
 * ("Dermatology · Dermatology" → "Dermatology"), compared without case or extra spaces.
 */
export function careLabels(...labels) {
  const seen = new Set();
  return labels
    .filter(Boolean)
    .map((label) => String(label).trim().replace(/\s+/g, " "))
    .filter((label) => {
      const key = String(label).trim().replace(/\s+/g, " ").toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .join(" · ");
}
