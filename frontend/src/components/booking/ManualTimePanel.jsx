import { CircleAlert, CircleCheck, Clock3, Hourglass } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useRealtimeEvent } from "../../hooks/useRealtime";
import { getErrorMessage } from "../../services/api";
import { checkTime } from "../../services/appointmentService";
import { formatSlotTime, localToInstant } from "../../utils/datetime";
import Alert from "../Alert";

// Wait for typing to settle before asking the server.
const CHECK_DELAY_MS = 400;
const isTime = (v) => /^\d{2}:\d{2}$/.test(v);
const wallTime = (iso, timeZone) =>
  new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));

/**
 * "Request your own time" (D135): the user types a start time, which need not
 * be one of the listed times. The server checks the whole appointment (the
 * doctor's hours, breaks and leave on that date, the appointment length, and
 * every existing booking) and says what it would be, or why not with the
 * nearest free times. A valid time becomes the selection (`mode: "manual"`);
 * nothing is reserved, and the booking checks it again.
 *
 * `approval`: the doctor's policy, "approval" (held for the doctor) or
 * "auto_accept". `hours`: the day's working time, shown as a hint.
 */
export default function ManualTimePanel({ doctorId, date, timezone, patientId, selected, onSelect, approval, hours, minutes }) {
  const inputId = useId();
  const [initial] = useState(() => (selected?.mode === "manual" ? wallTime(selected.starts_at, timezone) : ""));
  const [value, setValue] = useState(initial);
  const [state, setState] = useState({ result: null, checking: Boolean(initial), error: "" });
  const pending = useRef({ timer: null, controller: null });

  // Ask the server about `time` (after a pause while typing). Results update
  // the selection: a valid time becomes it, a refused one clears a typed choice.
  const startCheck = (time, delay = CHECK_DELAY_MS) => {
    clearTimeout(pending.current.timer);
    pending.current.controller?.abort();
    const controller = new AbortController();
    pending.current.controller = controller;
    pending.current.timer = setTimeout(() => {
      checkTime(doctorId, localToInstant(date, time, timezone), patientId, { signal: controller.signal })
        .then((res) => {
          const r = res.data;
          setState({ result: r, checking: false, error: "" });
          onSelect(
            r.available
              ? {
                  starts_at: r.starts_at,
                  ends_at: r.ends_at,
                  timezone: r.timezone,
                  mode: "manual",
                  requires_approval: r.requires_approval,
                  queue_position: r.queue_position,
                }
              : null
          );
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          setState({ result: null, checking: false, error: getErrorMessage(err, "We couldn't check that time. Please try again.") });
          onSelect(null);
        });
    }, delay);
  };

  const change = (next) => {
    setValue(next);
    if (!isTime(next)) {
      clearTimeout(pending.current.timer);
      pending.current.controller?.abort();
      setState({ result: null, checking: false, error: "" });
      if (selected?.mode === "manual") onSelect(null);
      return;
    }
    setState((s) => ({ ...s, checking: true }));
    startCheck(next);
  };

  // Coming back to this step with a typed time: check it again once. Stop any
  // pending check when leaving.
  useEffect(() => {
    const current = pending.current;
    if (initial) startCheck(initial, 0);
    return () => {
      clearTimeout(current.timer);
      current.controller?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, for the time restored on mount
  }, []);

  // Someone booked or freed a time with this doctor that day (D122): check again.
  useRealtimeEvent(["availability."], (event) => {
    const p = event.payload;
    if (isTime(value) && (!p || (p.doctor_id === doctorId && (!p.date || p.date === date)))) {
      setState((s) => ({ ...s, checking: true }));
      startCheck(value, 0);
    }
  });

  const { result, checking, error } = state;
  const ok = result?.available && !checking;
  const length = result?.consultation_minutes ?? minutes;
  return (
    <div className="manual-time">
      <p className="muted small">Enter your preferred appointment time. Availability will be checked against the doctor's schedule.</p>
      <div className="manual-time-row">
        <label htmlFor={inputId} className="manual-time-field">
          <span>Preferred time</span>
          <input
            id={inputId}
            type="time"
            step={300}
            value={value}
            onChange={(e) => change(e.target.value)}
            aria-describedby={`${inputId}-hint`}
            aria-invalid={result && !result.available ? true : undefined}
          />
        </label>
        <dl className="manual-time-facts">
          <div>
            <dt>
              <Hourglass size={16} aria-hidden="true" /> Duration
            </dt>
            <dd>{length ? `${length} minutes` : "—"}</dd>
          </div>
          <div>
            <dt>
              <Clock3 size={16} aria-hidden="true" /> Estimated end
            </dt>
            <dd>{ok ? formatSlotTime(result.ends_at, timezone) : "—"}</dd>
          </div>
        </dl>
      </div>
      <p id={`${inputId}-hint`} className="muted small">
        {hours ? `Doctor's hours on this date: ${hours}. ` : ""}Times are on 5-minute marks, in clinic time.
      </p>

      <div aria-live="polite">
        {checking && isTime(value) ? (
          <p className="muted small" role="status">
            Checking that time…
          </p>
        ) : error ? (
          <Alert>{error}</Alert>
        ) : ok ? (
          <p className="manual-time-result ok">
            <CircleCheck size={18} aria-hidden="true" />
            <span>
              {formatSlotTime(result.starts_at, timezone)} – {formatSlotTime(result.ends_at, timezone)} is available.
              {result.requires_approval
                ? " The doctor will review your request; it is confirmed once approved."
                : " It will be booked when you confirm."}
            </span>
          </p>
        ) : result ? (
          <div className="manual-time-result problem">
            <p>
              <CircleAlert size={18} aria-hidden="true" />
              <span>{result.message}</span>
            </p>
            {result.alternatives?.length > 0 && (
              <div className="manual-time-alternatives">
                <span className="muted small">Nearby available times:</span>
                <div className="row">
                  {result.alternatives.map((a) => (
                    <button type="button" key={a.starts_at} className="time-slot" onClick={() => change(wallTime(a.starts_at, timezone))}>
                      {formatSlotTime(a.starts_at, timezone)}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : null}
      </div>
      {approval === "approval" && !ok && (
        <p className="muted small">Requested times are reviewed by the doctor before they are confirmed.</p>
      )}
    </div>
  );
}
