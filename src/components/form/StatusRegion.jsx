import { AlertIcon, CheckCircleIcon } from '../icons'

/**
 * The `aria-live` outcome region every form in the application submits into.
 *
 * Lifted verbatim out of `OrderForm.jsx` as three pieces, because the order
 * form's success panel has bespoke internals — a sentence and a "Continue to
 * chat" link — while its error panel does not. Splitting the wrapper from the
 * two panels keeps the order form's markup byte-identical and still gives the
 * rest of the app one success idiom and one error idiom.
 *
 * Why a wrapper at all, rather than `aria-live` on each panel: a live region has
 * to exist in the DOM *before* the thing it announces appears, or the screen
 * reader has nothing to watch and the announcement is missed. The wrapper is
 * always mounted and always empty until a submit resolves. `empty:hidden` keeps
 * it from occupying layout while it is empty.
 *
 * The error panel carries `role="alert"` and the wrapper carries
 * `aria-live="polite"`, which is deliberate rather than inconsistent: a failure
 * interrupts, a success waits for a pause in speech.
 */

/**
 * The always-mounted live region. Render the panels below inside it.
 *
 * @param {object} props
 * @param {React.ReactNode} props.children
 * @param {string} [props.className]
 */
export default function StatusRegion({ children, className = 'empty:hidden' }) {
  return (
    <div aria-live="polite" className={className}>
      {children}
    </div>
  )
}

/**
 * The green outcome panel: `CheckCircleIcon` on `sage-50` inside `sage-200`.
 *
 * @param {object} props
 * @param {React.ReactNode} props.children The sentence. Rendered inside a `<p>`,
 *                                         so pass inline content, not blocks.
 * @param {React.ReactNode} [props.footer] An action below the sentence — a link
 *                                         or button — indented to clear the icon.
 * @param {string} [props.className]
 */
export function SuccessPanel({ children, footer, className = 'mb-8' }) {
  return (
    <div className={`${className} rounded-2xl border border-sage-200 bg-sage-50 px-4 py-4 text-sm`}>
      <div className="flex items-start gap-3">
        <CheckCircleIcon className="mt-0.5 size-5 shrink-0 text-sage-600" />
        <p className="text-sage-800">{children}</p>
      </div>

      {footer}
    </div>
  )
}

/**
 * The form-scoped failure panel: `AlertIcon` on `blush-50` inside `blush-200`.
 *
 * This is where every form-scoped error in the taxonomy lands — the E-PIN,
 * activation, transfer, request and placement codes, plus every storage and
 * network failure. Field-scoped errors go under their field via `Field`
 * instead, and the two session-fatal codes are never rendered at all: they sign
 * the member out.
 *
 * @param {object} props
 * @param {React.ReactNode} props.children The message, already resolved through
 *                                         `messageFor` by the caller.
 * @param {string} [props.className]
 */
export function ErrorPanel({ children, className = 'mb-8' }) {
  return (
    <div
      role="alert"
      className={`${className} flex items-start gap-3 rounded-2xl border border-blush-200 bg-blush-50 px-4 py-4 text-sm`}
    >
      <AlertIcon className="mt-0.5 size-5 shrink-0 text-blush-500" />
      <p className="text-ink-soft">{children}</p>
    </div>
  )
}
