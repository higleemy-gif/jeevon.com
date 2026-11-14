/**
 * Which app this is: the MEMBER app or the ADMIN app.
 *
 * The same build is deployed to two separate origins so that a member and an
 * administrator are genuinely separate logins (browser storage is per-origin)
 * and can be open at the same time in the same window:
 *
 *   jeevon.shop         (and *.workers.dev member worker)  -> member app
 *   admin.jeevon.shop   (and the jeevon-admin worker)      -> admin app
 *
 * The role decides the route table (see routes.jsx) and where sign-in lands, so
 * the member site never exposes /admin and the admin site never exposes the
 * member dashboard. A real company keeps the two front doors separate; this is
 * that separation.
 *
 * Resolution order:
 *   1. An explicit VITE_APP_ROLE build var ("admin" | "member"), if set.
 *   2. The hostname: an `admin.` prefix, or the `jeevon-admin` worker subdomain.
 *   3. Default to the member app (also what tests and SSR get).
 */
const ENV_ROLE = (import.meta.env?.VITE_APP_ROLE ?? '').trim().toLowerCase()

function detectRole() {
  if (ENV_ROLE === 'admin' || ENV_ROLE === 'member') return ENV_ROLE
  if (typeof window === 'undefined') return 'member'

  const host = (window.location.hostname || '').toLowerCase()
  if (host.startsWith('admin.') || host.startsWith('jeevon-admin')) return 'admin'
  return 'member'
}

export const APP_ROLE = detectRole()
export const IS_ADMIN_APP = APP_ROLE === 'admin'
export const IS_MEMBER_APP = APP_ROLE === 'member'

/** Where a signed-in user belongs by default on this app. */
export const HOME_PATH = IS_ADMIN_APP ? '/admin' : '/dashboard'
