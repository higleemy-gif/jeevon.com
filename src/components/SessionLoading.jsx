import { SpinnerIcon } from './icons'

/**
 * The neutral panel R2.7 requires while session restoration is in progress.
 *
 * It renders neither destination. That is the whole point: the naive guard,
 * `session ? <Outlet/> : <Navigate to="/login"/>`, flashes the login page on
 * every single reload, because `getSession()` has not resolved yet on the first
 * render. R2.7 forbids that flash, which is why `phase` is a three-value state
 * rather than a boolean and why this component exists.
 *
 * Also the `<Suspense>` fallback for the four lazy route chunks, so a first
 * visit to `/dashboard` shows the same thing whether it is waiting on a chunk or
 * on a session.
 *
 * @param {object} props
 * @param {string} [props.label] Announced to screen readers.
 */
export default function SessionLoading({ label = 'Loading…' }) {
  return (
    <div className="grid min-h-[60vh] place-items-center bg-ivory px-5 py-24">
      <div
        role="status"
        aria-live="polite"
        className="flex flex-col items-center gap-4 text-center"
      >
        <SpinnerIcon className="size-8 text-sage-600" />
        <p className="text-sm text-muted">{label}</p>
      </div>
    </div>
  )
}
