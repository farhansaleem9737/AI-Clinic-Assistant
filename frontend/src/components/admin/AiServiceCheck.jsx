import { Bot } from "lucide-react";
import { useState } from "react";
import { getErrorMessage } from "../../services/api";
import { getAssistantDiagnostics } from "../../services/aiService";
import Alert from "../Alert";

// What each failure code means for whoever runs the server (D137).
const FIXES = {
  AI_NOT_CONFIGURED: "Set AI_PROVIDER, GEMINI_MODEL and GEMINI_API_KEY on the server, then redeploy.",
  AI_AUTH_FAILED: "Google rejected the server's API key: check GEMINI_API_KEY on the server (wrong, revoked or restricted to other IPs or sites).",
  AI_MODEL_UNAVAILABLE: "The model in GEMINI_MODEL is not available to that key's Google project.",
  AI_REGION_UNSUPPORTED: "Google does not serve the AI model to the server's region.",
  AI_QUOTA_EXHAUSTED: "The Google project's quota is used up (Google AI Studio › Rate limits / Billing).",
  AI_RATE_LIMITED: "The Google project's rate limit was hit. Try again in a minute.",
  AI_PROVIDER_BUSY: "Google's model is overloaded right now. It usually passes within minutes.",
  AI_TIMEOUT: "Google did not answer in time.",
  AI_UNAVAILABLE: "Google could not be reached or failed. Try again shortly.",
};

/**
 * Administrators: can the server reach its AI model right now (D137)? "Check" asks
 * Google about the configured model with the server's key (no prompt, no tokens);
 * "Check with a test prompt" also sends one tiny synthetic prompt. Never shows the key.
 */
export default function AiServiceCheck() {
  const [report, setReport] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async (smoke) => {
    setBusy(true);
    setError("");
    try {
      setReport((await getAssistantDiagnostics(smoke)).data);
    } catch (err) {
      setReport(null);
      setError(getErrorMessage(err, "The check could not be run."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card info-card" aria-labelledby="settings-ai-title">
      <div className="section-head">
        <Bot className="icon" size={22} aria-hidden="true" />
        <h3 id="settings-ai-title">AI assistant service</h3>
      </div>
      <div className="row">
        <button type="button" className="secondary" disabled={busy} onClick={() => run(false)}>
          {busy ? "Checking…" : "Check"}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={() => run(true)}>
          Check with a test prompt
        </button>
      </div>
      <Alert>{error}</Alert>
      {report && (
        <div role="status">
          <dl className="info-list ruled">
            <div>
              <dt>Result</dt>
              <dd>{report.ok ? "Working" : `Not working (${report.code ?? "unknown"})`}</dd>
            </div>
            <div>
              <dt>Model</dt>
              <dd>
                {report.provider} · {report.model ?? "not set"}
              </dd>
            </div>
            <div>
              <dt>API key on the server</dt>
              <dd>{report.key_present ? "Present" : "Missing"}</dd>
            </div>
            {report.provider_status && (
              <div>
                <dt>Google answered</dt>
                <dd>HTTP {report.provider_status}</dd>
              </div>
            )}
          </dl>
          {!report.ok && report.code && <p className="muted small info-footnote">{FIXES[report.code] ?? report.category}</p>}
          {report.cleaned_pasted_values && (
            <p className="muted small info-footnote">
              A server AI setting had extra spaces or quotes around it; they are ignored, but it is best to fix the value.
            </p>
          )}
        </div>
      )}
    </section>
  );
}
