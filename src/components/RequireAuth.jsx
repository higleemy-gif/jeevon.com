import { useEffect } from 'react'
import { Link, Navigate, Outlet, useLocation } from 'react-router'
import { useSessionState } from '../hooks/useSessionState'
import { useAuth } from '../hooks/useAuth'
import { IS_ADMIN_APP } from '../config/appRole'
import SessionLoading from './SessionLoading'

/**
 * The gate on every `/dashboard` and `/admin` path.
 *
 * Four of its five branches are requirements rather than taste, so each one is
 * commented with the criterion it serves. The order matters: `phase` is read
 * before `session`, and `blocked` before anything else about the member.
 *
 *   phase === 'restoring'        -> SessionLoading                        R2.7
 *   session === null             -> /login, path retained                 R2.3
 *   member.status === 'blocked'  -> signOut('blocked'), then /login        R2.9
 *   session && member === null   -> NotAMemberAccount
 *   otherwise                    -> Outlet                                R2.8
 *
 * This guard is also where the live-state subscription is mounted, via
 * `useSessionState`. It is the single entry point to every guarded route, so
 * attaching the 30-second poll here means it runs when and only when guarded
 * content is on screen.
 *
 * **It is the courtesy layer, not the security layer.** Every row-level policy
 * in the database carries `not public.is_blocked()`, so if this guard were
 * deleted outright a blocked member would see an empty dashboard rather than
 * somebody else's data. The guard exists so they see an explanation instead.
 */
export default function RequireAuth() {
  const { phase, session, member, isAdmin, stateReady, signOut } = useSessionState()
  const location = useLocation()

  const blocked = member?.status === 'blocked'

  // R2.9: terminate the session. In an effect, not in the render body, because
  // `signOut` sets state and a state update during render is a React error.
  // `signOut` is idempotent and the redirect below `replace`s the history entry,
  // so a blocked member cannot bounce between the two.
  useEffect(() => {
    if (blocked) signOut('blocked', { redirect: false })
  }, [blocked, signOut])

  // R2.7: render neither destination while restoration is in progress. Read
  // first, because every branch below it would otherwise be deciding on an
  // answer that has not arrived.
  if (phase === 'restoring') {
    return <SessionLoading label="Checking your session…" />
  }

  // R2.3: retain the requested path *and its query string*, so a bookmarked
  // `/admin/members?q=JEE1000` survives the detour through sign-in. The state
  // lives on the history entry that the successful navigation replaces, which is
  // what makes it single-use without needing a flag — nothing is written to
  // `sessionStorage`, so there is no stale path to replay tomorrow.
  if (!session || blocked) {
    return (
      <Navigate
        to="/login"
        replace
        state={
          blocked
            ? { reason: 'blocked' }
            : { from: location.pathname + location.search }
        }
      />
    )
  }

  // There is a session, but we have not yet read WHO it is for (fresh sign-in,
  // first load). Wait rather than momentarily deciding "not a member account" —
  // that screen is only correct once `session_state()` has actually answered.
  if (!stateReady) {
    return <SessionLoading label="Loading your account…" />
  }

  // An authenticated user with no `members` row. Not a mistake and not an edge
  // case to swallow: the owner's own login is exactly this, because
  // `on_auth_user_created` skips metadata carrying no `sponsor_code`.
  //
  // Such a session is admitted to `/admin` when `is_admin` is true — the admin
  // area fetches no member row, so it renders perfectly for an admin-only login.
  // This guard must therefore let it through to the `Outlet` so the nested
  // `RequireAdmin` can run; returning `NotAMemberAccount` here unconditionally
  // (as this did originally) blocked every admin from the console they are the
  // whole point of. The three cases:
  //
  //   admin, already under /admin   -> fall through to the Outlet (RequireAdmin)
  //   admin, anywhere else          -> send them to /admin, where they belong
  //   not an admin                  -> there is genuinely nothing to show
  if (member === null) {
    // Only the ADMIN app has an /admin area to send an admin-only login to. On
    // the member app there is genuinely nothing for a login with no member row,
    // so it gets the explanation screen rather than a redirect to a route that
    // does not exist here.
    if (isAdmin && IS_ADMIN_APP) {
      return location.pathname.startsWith('/admin') ? (
        <Outlet />
      ) : (
        <Navigate to="/admin" replace />
      )
    }
    return <NotAMemberAccount />
  }

  // R2.8: an `inactive` member is let in.
  //
  // This is the easiest guard in the application to get wrong, because "not
  // activated" reads like "not allowed". It is the opposite. An inactive member
  // must reach `/dashboard` to see their Member ID, upload KYC, request E-PINs
  // and activate — the dashboard is the only route to becoming active at all.
  // So the test above is `status === 'blocked'` and never `status !== 'active'`.
  // The pending-activation states live in the pages, not in here.
  return <Outlet />
}

/** Shown to a signed-in auth user that no `members` row points at. */
export function NotAMemberAccount() {
  const { signOut } = useAuth()

  return (
    <main className="container-page grid min-h-[70vh] place-items-center py-24">
      <div className="max-w-lg rounded-[2rem] border border-sand/80 bg-ivory p-8 text-center shadow-soft sm:p-10">
        <h1 className="text-3xl sm:text-4xl">This login is not a member account</h1>
        <p className="mt-4 leading-relaxed text-ink-soft">
          You are signed in, but no Jeevon distributor account is linked to this login, so there is
          no member dashboard to show. If you are an administrator, sign in on the admin site
          instead. If you expected a member account, register under your sponsor.
        </p>

        <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:justify-center">
          <button
            type="button"
            onClick={() => signOut('signed-out')}
            className="inline-flex items-center justify-center rounded-full bg-sage-600 px-6 py-3 text-sm font-semibold text-ivory shadow-soft transition-all duration-300 hover:-translate-y-0.5 hover:bg-sage-700 hover:shadow-lift"
          >
            Sign out
          </button>
          <Link
            to="/register"
            className="inline-flex items-center justify-center rounded-full border border-sand px-6 py-3 text-sm font-semibold text-ink transition-colors hover:border-sage-300 hover:bg-cream"
          >
            Register as a distributor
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
