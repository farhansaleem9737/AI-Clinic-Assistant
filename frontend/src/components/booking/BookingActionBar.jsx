import { ArrowLeft } from "lucide-react";

/**
 * Back and the step's main action (Continue / Confirm Appointment), shared by
 * every booking step. On phones it stays pinned to the bottom of the screen
 * while the step scrolls (position: sticky inside the step), so the main action
 * is never at the end of a long doctor list; on larger screens it sits under
 * the step as before. `children` is the primary button. `status` is announced
 * to screen readers. `card` wraps it in its own card (steps 2 and 3).
 */
export default function BookingActionBar({ onBack, backDisabled = false, status = "", card = false, children }) {
  const actions = (
    <>
      {status !== null && (
        <p className="sr-only" aria-live="polite">
          {status}
        </p>
      )}
      <div className={card ? "booking-actions plain" : "booking-actions"}>
        <button type="button" className="secondary" onClick={onBack} disabled={backDisabled}>
          <ArrowLeft size={17} aria-hidden="true" /> Back
        </button>
        {children}
      </div>
    </>
  );
  return <div className={card ? "card booking-footer-card booking-action-bar" : "booking-action-bar"}>{actions}</div>;
}
