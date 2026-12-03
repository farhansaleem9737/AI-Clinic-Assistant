/**
 * A labelled form field with its error message. The error is linked to the
 * control by id (`<id>-error`), which the control references through
 * aria-describedby (see errorProps in utils/validation.js). An optional
 * `hint` is shown under the control as `<id>-hint`, for the same use.
 */
export default function FormField({ id, label, error, hint, children }) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children}
      {hint && (
        <p id={`${id}-hint`} className="field-hint">
          {hint}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} className="field-error">
          {error}
        </p>
      )}
    </div>
  );
}
