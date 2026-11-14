import { AlertIcon } from '../icons'

/**
 * Label + control + inline error, wired up with `aria-describedby`.
 *
 * Lifted verbatim out of `OrderForm.jsx`. The JSX below is unchanged from what
 * the order form rendered, which is why the landing page's snapshot still
 * matches after the move.
 *
 * Extracted rather than copied because the part of a form that drifts quietly is
 * the accessibility wiring — the `aria-describedby` target, the `aria-invalid`
 * flag, the `*` marker being `aria-hidden` so it stays out of the accessible
 * name, the error paragraph's id — and that is precisely the part nobody
 * notices is broken. One copy means one place for it to be right.
 *
 * The control itself is the caller's, passed as `children`, so this component
 * never guesses at an input's type, name or value. The caller owns three things
 * in return, and all three matter:
 *
 *   id={id}
 *   aria-invalid={Boolean(error)}
 *   aria-describedby={error ? `${id}-error` : hint ? `${id}-hint` : undefined}
 *
 * @param {object} props
 * @param {string} props.id            Shared by the label's `for`, the control
 *                                     and the generated hint/error ids.
 * @param {React.ReactNode} props.label
 * @param {string} [props.error]       Inline message; also reddens the marker row.
 * @param {React.ReactNode} [props.hint] Shown only while there is no error.
 * @param {boolean} [props.optional]   Renders "optional" instead of the `*`.
 * @param {React.ReactNode} props.children The control.
 * @param {string} [props.className]   Grid placement, e.g. `sm:col-span-2`.
 */
export default function Field({ id, label, error, hint, optional, children, className = '' }) {
  return (
    <div className={className}>
      <label htmlFor={id} className="mb-1.5 flex items-baseline gap-2 text-sm font-medium text-ink">
        {label}
        {optional ? (
          <span className="text-xs font-normal text-muted">optional</span>
        ) : (
          <span className="text-sage-600" aria-hidden="true">
            *
          </span>
        )}
      </label>

      {children}

      {hint && !error && (
        <p id={`${id}-hint`} className="mt-1.5 text-xs text-muted">
          {hint}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} className="mt-1.5 flex items-center gap-1.5 text-xs text-blush-500">
          <AlertIcon className="size-3.5 shrink-0" />
          {error}
        </p>
      )}
    </div>
  )
}

/**
 * The `aria-describedby` value a control inside a `Field` must carry.
 *
 * The rule is "the error if there is one, otherwise the hint, otherwise
 * nothing", and getting it wrong is invisible until a screen reader reads the
 * stale hint over the new error. Written once here rather than inline at each of
 * the twenty-odd call sites in the registration form.
 *
 * @param {string} id
 * @param {unknown} error
 * @param {unknown} [hint]
 * @returns {string|undefined}
 */
export function describedBy(id, error, hint) {
  if (error) return `${id}-error`
  if (hint) return `${id}-hint`
  return undefined
}
