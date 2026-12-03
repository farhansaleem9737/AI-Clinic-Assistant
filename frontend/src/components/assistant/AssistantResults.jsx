import { CalendarDays, ChevronRight, Clock, FileText } from "lucide-react";
import { Link } from "react-router-dom";
import Avatar from "../Avatar";
import StatusBadge from "../StatusBadge";
import { careLabels } from "../../utils/assistant";

const nextAvailable = (iso) =>
  new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(iso));

// Each line is its own block with real separators, so copied or read-aloud text
// never runs together ("Dr. KhanCardiologist"). Links are relative app routes.
function DoctorCards({ card, canBook }) {
  return (
    <ul className="ai-results" aria-label="Doctors found">
      {card.items.map((d) => {
        const facts = [
          d.years_of_experience != null && `${d.years_of_experience} yrs experience`,
          d.consultation_fee && `Fee ${d.consultation_fee}`,
        ].filter(Boolean);
        return (
          <li key={d.doctor_id} className={`ai-result${d.selected ? " ai-result-selected" : ""}`}>
            <Avatar name={d.name} role="doctor" size={40} />
            <div className="ai-result-body">
              <p className="ai-result-title">
                <strong>{d.name}</strong>
                {d.selected && <span className="badge info">Selected</span>}
              </p>
              {(d.specialization || d.department) && (
                <p className="muted small">{careLabels(d.specialization, d.department)}</p>
              )}
              {facts.length > 0 && <p className="muted small">{facts.join(" · ")}</p>}
              {d.next_available && (
                <p className="small">
                  <Clock size={12} aria-hidden="true" /> Next available: {nextAvailable(d.next_available)}
                </p>
              )}
              <p className="ai-result-links">
                <Link to={`/doctors/${d.doctor_id}`} aria-label={`View profile of ${d.name}`}>
                  View profile
                </Link>{" "}
                {canBook && (
                  <Link to={`/appointments/book?doctor=${d.doctor_id}`} aria-label={`Book an appointment with ${d.name}`}>
                    Book appointment
                  </Link>
                )}
              </p>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

// Free times the backend just read (D115). Choosing one asks the assistant to prepare
// that booking; nothing is booked until the user confirms.
function SlotCards({ card, onAsk }) {
  return (
    <section className="ai-slots" aria-label={`Free times with ${card.doctor_name}`}>
      <p className="small">
        <Clock size={12} aria-hidden="true" /> Free times with <strong>{card.doctor_name}</strong>
      </p>
      <ul>
        {card.items.map((s) => (
          <li key={s.starts_at}>
            {onAsk ? (
              <button type="button" className="secondary" onClick={() => onAsk(`Book the ${s.local_time} slot`)}>
                {s.local_time}
              </button>
            ) : (
              <span>{s.local_time}</span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function AppointmentCards({ card }) {
  return (
    <ul className="ai-results" aria-label="Appointments">
      {card.items.map((a) => (
        <li key={a.appointment_id} className="ai-result">
          <div className="ai-result-body">
            <strong>{a.when}</strong>
            <span className="muted small">
              {[a.patient && `${a.patient}${a.mrn ? ` (${a.mrn})` : ""}`, a.doctor, a.department].filter(Boolean).join(" · ")}
            </span>
          </div>
          <StatusBadge status={a.status} />
          <Link to={`/appointments/${a.appointment_id}`} className="icon-button" aria-label={`View appointment, ${a.when}`}>
            <ChevronRight size={16} aria-hidden="true" />
          </Link>
        </li>
      ))}
    </ul>
  );
}

function HistoryCards({ card }) {
  return (
    <ul className="ai-results" aria-label="Your appointments">
      {card.items.map((a) => (
        // Header (avatar, doctor, status), then date and time on their own rows, then a full-width
        // action row: the links never share the narrow name column, so no word is split.
        <li key={a.appointment_id} className={`ai-appt-card${a.status === "cancelled" || a.status === "no_show" ? " ai-result-muted" : ""}`}>
          <div className="ai-appt-head">
            <Avatar name={a.doctor} role="doctor" size={40} />
            <div className="ai-appt-who">
              <strong>{a.doctor}</strong>
              {careLabels(a.specialization, a.department) && <span className="muted small">{careLabels(a.specialization, a.department)}</span>}
            </div>
            <span className="ai-appt-status">
              <StatusBadge status={a.status} />
            </span>
          </div>
          <div className="ai-appt-when">
            <span className="small">
              <CalendarDays size={14} aria-hidden="true" /> {a.date}
            </span>
            <span className="small">
              <Clock size={14} aria-hidden="true" /> {a.start} – {a.end}
            </span>
          </div>
          <div className="ai-appt-actions">
            <Link to={`/appointments/${a.appointment_id}`} className="button small">
              View appointment<span className="sr-only">: {a.doctor}, {a.date}</span>
            </Link>
            <Link to={`/doctors/${a.doctor_id}`} className="button secondary small">
              Doctor profile<span className="sr-only">: {a.doctor}</span>
            </Link>
          </div>
        </li>
      ))}
    </ul>
  );
}

const day = (iso) => (iso ? new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" }).format(new Date(`${iso}T12:00:00Z`)) : null);
// Patients open their own record; doctors the patient's page.
const recordLink = (d, own) => (own ? "/profile" : `/patients/${d.patient_id}`);

function DocumentCards({ card, own, onAsk }) {
  if (card.items.length === 0) return <p className="muted small ai-results-empty">No documents in this medical record yet.</p>;
  return (
    <ul className="ai-results" aria-label="Medical documents">
      {card.items.map((d) => (
        <li key={d.document_id} className="ai-result">
          <FileText className="ai-result-icon" size={22} aria-hidden="true" />
          <div className="ai-result-body">
            <strong>{d.title}</strong>
            <span className="muted small">
              {[d.type_label, d.report_date && `Report date ${day(d.report_date)}`, `Uploaded ${day(d.uploaded)}`, d.file_type].filter(Boolean).join(" · ")}
            </span>
            <span className="ai-result-links">
              <Link to={recordLink(d, own)}>
                View document<span className="sr-only">: {d.title}</span>
              </Link>
              {onAsk && (
                <button type="button" className="link-button" onClick={() => onAsk(`Explain the medical document with id ${d.document_id}.`)}>
                  Summarize<span className="sr-only"> {d.title}</span>
                </button>
              )}
            </span>
          </div>
        </li>
      ))}
    </ul>
  );
}

const FLAG = { high: "Above range", low: "Below range" };

function Measurements({ rows }) {
  return (
    <div className="ai-table-wrap">
      <table className="ai-table">
        <thead>
          <tr>
            <th scope="col">Test</th>
            <th scope="col">Result</th>
            <th scope="col">Reference</th>
            <th scope="col">Flag</th>
            <th scope="col">Page</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((m, i) => (
            <tr key={i} className={m.out_of_range ? "ai-out-of-range" : undefined}>
              <td>{m.test}</td>
              <td>
                {m.value} {m.unit}
              </td>
              <td>{m.reference_range ?? <span className="muted">Not printed</span>}</td>
              <td>
                {m.out_of_range ? <span className="ai-flag">{FLAG[m.out_of_range]}</span> : m.report_flag || <span className="muted">—</span>}
                {m.out_of_range && m.report_flag && <span className="muted"> ({m.report_flag})</span>}
              </td>
              <td>{m.page}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Conditions({ items }) {
  if (items.length === 0) return <p className="small">The report does not name a condition.</p>;
  return (
    <ul className="ai-report-list">
      {items.map((c) => (
        <li key={c.name}>
          <strong>{c.name}</strong>
          <span className="muted small"> · {c.role === "primary" ? "main condition stated in the report" : "also stated in the report"}</span>
          {c.about && <p className="small">{c.about}</p>}
          <p className="muted small ai-quote">“{c.source_text}” (page {c.page})</p>
        </li>
      ))}
    </ul>
  );
}

function Symptoms({ items }) {
  if (items.length === 0) return <p className="small">The report does not describe symptoms.</p>;
  return (
    <ul className="ai-report-list">
      {items.map((s) => (
        <li key={s.name}>
          <strong>{s.name}</strong> <span className="muted small">(page {s.page})</span>
        </li>
      ))}
    </ul>
  );
}

function Abnormal({ rows }) {
  const outside = rows.filter((m) => m.out_of_range);
  if (rows.length === 0) return <p className="small">No laboratory values could be read, so abnormal results cannot be listed.</p>;
  if (outside.length === 0) return <p className="small">None of the values the report could be judged on are outside their printed reference or flag.</p>;
  return (
    <ul className="ai-report-list">
      {outside.map((m) => (
        <li key={`${m.test}-${m.page}`}>
          <strong>{m.test}</strong>: {m.value} {m.unit} — {FLAG[m.out_of_range].toLowerCase()}
          {m.reference_range && <span className="muted"> (reference: {m.reference_range})</span>}
          {m.about && <p className="small">{m.about}</p>}
        </li>
      ))}
    </ul>
  );
}

function Sections({ items, kind }) {
  const chosen = items.filter((s) => s.kind === kind);
  if (chosen.length === 0) return <p className="small">The report has no {kind === "follow_up" ? "follow-up" : "interpretation"} section.</p>;
  return chosen.map((s) => (
    <p key={s.heading} className="small">
      <strong>{s.heading}</strong> (page {s.page}): {s.text}
    </p>
  ));
}

const PARTS = {
  conditions: "Condition",
  symptoms: "Symptoms described",
  measurements: "Laboratory results",
  abnormal: "Abnormal findings",
  follow_up: "Follow-up in the report",
  interpretation: "The report's interpretation",
};

function ReportCard({ card }) {
  const d = card.document;
  const rows = card.measurements ?? [];
  const conditions = card.conditions ?? [];
  const symptoms = card.symptoms ?? [];
  const sections = card.sections ?? [];
  const about = [...new Map(rows.filter((m) => m.about).map((m) => [m.about, m.test])).entries()];
  const focus = card.focus ?? "summary";
  const render = {
    conditions: () => <Conditions items={conditions} />,
    symptoms: () => <Symptoms items={symptoms} />,
    measurements: () => (rows.length ? <Measurements rows={rows} /> : <p className="small">No laboratory table could be read from this document.</p>),
    abnormal: () => <Abnormal rows={rows} />,
    follow_up: () => <Sections items={sections} kind="follow_up" />,
    interpretation: () => <Sections items={sections} kind="interpretation" />,
  };
  // The part the user asked about comes first and open; the rest is one click away.
  const order =
    focus === "summary"
      ? ["conditions", "abnormal", "symptoms", "measurements", "interpretation", "follow_up"]
      : [focus, ...Object.keys(render).filter((k) => k !== focus)];
  const available = (k) =>
    ({
      conditions: conditions.length > 0,
      symptoms: symptoms.length > 0,
      measurements: rows.length > 0,
      abnormal: rows.length > 0,
      follow_up: sections.some((s) => s.kind === "follow_up"),
      interpretation: sections.some((s) => s.kind === "interpretation"),
    })[k];
  const open = focus === "summary" ? order.filter(available).slice(0, 2) : [focus];
  const dates = [
    (d.printed_date && `Date on report: ${d.printed_date}`) || (d.report_date && `Report date: ${day(d.report_date)}`),
    d.uploaded && `Uploaded ${day(d.uploaded)}`,
  ];
  return (
    <section className="ai-report" aria-label={`Report: ${d.title}`}>
      <h4>{d.title}</h4>
      <p className="muted small">{[d.document_kind || d.type_label, ...dates, d.laboratory].filter(Boolean).join(" · ")}</p>
      {!card.version && (
        <p className="ai-report-problem">Read with an earlier version of the document reader. Ask again for an up-to-date reading.</p>
      )}
      {card.problem && <p className="ai-report-problem">{card.problem}</p>}
      {/* Not a medical record (D129): say what the file is instead of showing empty findings. */}
      {!card.problem && card.content_note && <p className="ai-report-problem">{card.content_note}</p>}
      {!card.problem &&
        order
          .filter((k) => open.includes(k) || available(k))
          .map((k) =>
            open.includes(k) ? (
              <div key={k}>
                <h5>{PARTS[k]}</h5>
                {render[k]()}
              </div>
            ) : (
              <details key={k} className="ai-report-more">
                <summary>{PARTS[k]}</summary>
                {render[k]()}
              </details>
            )
          )}
      {about.length > 0 && (
        <details className="ai-report-more">
          <summary>About these tests (general information)</summary>
          <ul className="small ai-report-about">
            {about.map(([text, test]) => (
              <li key={text}>
                <strong>{test}:</strong> {text}
              </li>
            ))}
          </ul>
        </details>
      )}
      {(card.notes ?? []).map((n) => (
        <p key={n} className="muted small ai-report-note">
          {n}
        </p>
      ))}
      <p className="muted small">Read directly from the document. Not a diagnosis: please discuss these results with your doctor.</p>
      <p className="muted small ai-report-source">
        Source: {card.sources.map((s) => `${s.title}${s.pages?.length ? `, page ${s.pages.join(", ")}` : ""}`).join("; ")}
      </p>
    </section>
  );
}

function SummaryCard({ card }) {
  const comparable = card.series.filter((s) => s.comparable !== false);
  const notComparable = card.series.filter((s) => s.comparable === false);
  return (
    <section className="ai-report" aria-label="Summary of medical documents">
      <h4>
        Summary of {card.processed.length} document{card.processed.length === 1 ? "" : "s"}
      </h4>
      {card.processed.length > 0 && (
        <ul className="small ai-report-docs">
          {card.processed.map((d) => (
            <li key={d.document_id}>
              <strong>{d.title}</strong> ({day(d.report_date || d.uploaded)}): {d.measurements} measurement{d.measurements === 1 ? "" : "s"}
              {d.conditions?.length > 0 && `; condition: ${d.conditions.join(", ")}`}
              {d.outside_printed_range.length > 0 && `; outside range: ${d.outside_printed_range.join(", ")}`}
            </li>
          ))}
        </ul>
      )}
      {comparable.length > 0 && (
        <>
          <h5>Same tests over time</h5>
          <div className="ai-table-wrap">
            <table className="ai-table">
              <thead>
                <tr>
                  <th scope="col">Test</th>
                  {comparable[0].points.map((p, i) => (
                    <th key={i} scope="col">
                      {day(p.date)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {comparable.map((s) => (
                  <tr key={`${s.key ?? s.test}-${s.unit}`}>
                    <td>
                      {s.test}
                      {s.unit ? ` (${s.unit})` : ""}
                    </td>
                    {s.points.map((p, i) => (
                      <td key={i} className={p.out_of_range ? "ai-out-of-range" : undefined}>
                        {p.value}
                        {p.out_of_range && <span className="ai-flag"> {FLAG[p.out_of_range]}</span>}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {notComparable.length > 0 && (
        <p className="muted small">Not compared because the units differ: {notComparable.map((s) => s.test).join(", ")}.</p>
      )}
      {card.skipped.length > 0 && (
        <>
          <h5>Not fully read</h5>
          <ul className="small">
            {card.skipped.map((d) => (
              <li key={d.document_id}>
                <strong>{d.title}</strong>: {d.reason}
              </li>
            ))}
          </ul>
        </>
      )}
      {card.not_included > 0 && <p className="muted small">{card.not_included} older document(s) were not included; ask about them specifically.</p>}
      <p className="muted small">Values are compared only for the same test in the same unit. This is not a diagnosis; discuss changes with your doctor.</p>
    </section>
  );
}

function ProfileCard({ card }) {
  const p = card.items[0];
  const rows = [
    ["Name", p.name],
    ["MRN", p.mrn],
    ["Date of birth", day(p.date_of_birth)],
    ["Phone", p.phone],
    ["Email", p.email],
    ["Address", p.address],
    ["Preferred language", p.preferred_language],
  ];
  return (
    <section className="ai-report" aria-label="Your profile">
      <dl className="ai-profile">
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v || <span className="muted">Not provided</span>}</dd>
          </div>
        ))}
      </dl>
      <Link to="/profile">Edit in My Profile</Link>
    </section>
  );
}

/**
 * Result cards under an answer (D100, D101): doctors, appointments, medical
 * documents and reports exactly as the backend returned or read them for this
 * user. Nothing here is generated by the model.
 */
export default function AssistantResults({ results, canBook, ownRecord = true, onAsk }) {
  // "decision" records a typed confirmation; it updates the earlier message instead (ClinicAssistant).
  return results.filter((card) => card.kind !== "decision").map((card, i) => (
    <div key={i} className="ai-result-group">
      {card.kind === "doctors" && <DoctorCards card={card} canBook={canBook} />}
      {card.kind === "slots" && <SlotCards card={card} onAsk={onAsk} />}
      {card.kind === "appointments" && <AppointmentCards card={card} />}
      {card.kind === "appointment_history" && <HistoryCards card={card} />}
      {card.kind === "medical_documents" && <DocumentCards card={card} own={ownRecord} onAsk={onAsk} />}
      {card.kind === "medical_report" && <ReportCard card={card} />}
      {card.kind === "medical_summary" && <SummaryCard card={card} />}
      {card.kind === "profile" && <ProfileCard card={card} />}
      {card.kind !== "slots" && card.items && card.total > card.items.length && (
        <p className="muted small ai-results-more">
          Showing {card.items.length} of {card.total}.{" "}
          <Link to={card.kind === "doctors" ? "/doctors" : "/appointments"}>View all</Link>
        </p>
      )}
    </div>
  ));
}
