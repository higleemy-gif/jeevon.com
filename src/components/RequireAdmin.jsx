import { Link, Outlet } from 'react-router'
import { useAuth } from '../hooks/useAuth'
import { MESSAGES } from '../lib/errors'

/**
 * The gate on `/admin`, nested inside `RequireAuth` and never a sibling of it.
 *
 * Nesting is not an arrangement detail. `RequireAuth` has already established
 * that there is a session and that it is not blocked by the time this renders,
 * so the only question left is `is_admin`, and there is exactly one place that
 * question is asked.
 *
 * Two things here are R2.4 verbatim, and both are easy to "improve" into a bug.
 *
 * **No redirect.** A member who is not an administrator has a perfectly valid
 * session and is not being asked to sign in again, so sending them to `/login`
 * would be both wrong and confusing. The panel renders where the console would
 * have been, and the session stays exactly as it was.
 *
 * **No query is issued.** Not one. That is why every admin data hook lives in
 * the page components *below* this guard and never in `AdminLayout` above it: a
 * hook in the layout would fire its request before the guard had decided, which
 * R2.4 explicitly forbids. The layout is allowed to render; it is not allowed to
 * fetch.
 *
 * And the guard is not what withholds the data. Every `admin_*` function raises
 * `JV002` on its first statement and every policy tests `public.is_admin()`, so
 * a request issued after a guard bypass returns no rows. This is the explanation
 * layer.
 */
export default function RequireAdmin() {
  const { isAdmin } = useAuth()

  if (!isAdmin) return <AdminPrivilegeRequired />

  return <Outlet />
}

/** The in-place refusal. Same wording as `JV002`, from the same map. */
export function AdminPrivilegeRequired() {
  return (
    <main className="container-page grid min-h-[70vh] place-items-center py-24">
      <div className="max-w-lg rounded-[2rem] border border-blush-200 bg-blush-50 p-8 text-center shadow-soft sm:p-10">
        <h1 className="text-3xl sm:text-4xl">Administrator privileges required</h1>
        <p className="mt-4 leading-relaxed text-ink-soft">
          {MESSAGES.JV002} You are still signed in — this is the administrator console, and your
          account does not have access to it.
        </p>

        <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:justify-center">
          <Link
            to="/dashboard"
            className="inline-flex items-center justify-center rounded-full bg-sage-600 px-6 py-3 text-sm font-semibold text-ivory shadow-soft transition-all duration-300 hover:-translate-y-0.5 hover:bg-sage-700 hover:shadow-lift"
          >
            Go to my dashboard
          </Link>
          <Link
            to="/"
            className="inline-flex items-center justify-center rounded-full border border-sand px-6 py-3 text-sm font-semibold text-ink transition-colors hover:border-sage-300 hover:bg-cream"
          >
            Back to Jeevon
          </Link>
        </div>
      </div>
    </main>
  )
}
