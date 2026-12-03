/**
 * Cloudflare Worker: serves the built SPA, reverse-proxies the Supabase API,
 * and owns the one piece of sign-in that cannot happen in a browser.
 *
 * WHY THE PROXY EXISTS. The site is served over HTTPS on *.workers.dev, but the
 * self-hosted Supabase backend only speaks HTTP. A browser refuses to let an
 * HTTPS page call an HTTP API (mixed-content), so the frontend points at its
 * OWN origin and this Worker forwards the Supabase paths to the real backend
 * server-side, where the http/https rule does not apply. The anon key still
 * travels from the browser in the `apikey` / `Authorization` headers and is
 * validated by the backend exactly as before — the proxy only changes the hop,
 * not the auth.
 *
 * Requires `run_worker_first: true` in wrangler.jsonc, otherwise the static
 * asset layer answers `/rest/v1/...` with index.html (the SPA fallback) before
 * this code ever runs.
 */

// Paths owned by Supabase: PostgREST (/rest), GoTrue (/auth), Storage, Edge
// Functions, Realtime. Everything else is a static asset or an SPA route.
const API_PREFIXES = ['/auth/', '/rest/', '/storage/', '/functions/', '/realtime/']

/** Our own server-side endpoints. Must be checked before the asset layer. */
const LOGIN_PATH = '/api/login'

/**
 * Admin addresses people type that are not real routes.
 *
 * The admin sign-in is `/login` on the admin origin, but `/admin/login` is what
 * people guess. Without this, `jeevon.shop/admin/login` is "page not found"
 * (the member app has no /admin at all), and `admin.jeevon.shop/admin/login`
 * signs you in and then lands on "page not found" inside the console.
 */
const ADMIN_PATH_ALIASES = {
  '/admin/login': '/login',
  '/admin/forgot-password': '/forgot-password',
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)

    if (url.pathname === LOGIN_PATH) {
      return handleLogin(request, env)
    }

    const adminTarget = adminRedirectFor(url, env)
    if (adminTarget) {
      // 302, not 301: a permanent redirect is cached by the browser
      // indefinitely, so a mistake here could not be taken back.
      return Response.redirect(adminTarget, 302)
    }

    if (API_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) {
      const backend = backendOrigin(env)
      if (!backend) return new Response('SUPABASE_ORIGIN is not configured', { status: 500 })

      const target = backend + url.pathname + url.search

      const headers = new Headers(request.headers)
      // Drop the incoming Host (jeevon-com.workers.dev); the runtime sets Host
      // from the target URL, which is what the backend gateway routes on.
      headers.delete('host')

      const method = request.method
      const hasBody = method !== 'GET' && method !== 'HEAD'

      return fetch(target, {
        method,
        headers,
        redirect: 'manual',
        body: hasBody ? await request.arrayBuffer() : undefined,
      })
    }

    // Not an API path: serve static assets. ASSETS applies the SPA fallback
    // (not_found_handling) for unknown routes.
    return env.ASSETS.fetch(request)
  },
}

/* -------------------------------------------------------------------------- */
/* POST /api/login — sign in with a Member ID or an email address             */
/* -------------------------------------------------------------------------- */

/**
 * WHY THIS ROUTE EXISTS AT ALL.
 *
 * Members know their Member ID (JEE100042) far better than the email address
 * they registered with months ago, so the sign-in form accepts either. GoTrue
 * only authenticates by email, so something has to resolve one into the other.
 *
 * That resolution CANNOT happen in the browser. Member IDs are sequential, so a
 * client-callable "give me the email for this Member ID" is a complete address
 * book for anybody holding the anon key — which is public by design. So the
 * lookup is a Postgres function (`login_lookup`) granted to `service_role` and
 * nothing else, and this route is the only thing that calls it. The browser
 * sends an identifier and a password and gets back a session or a refusal; it
 * never learns an address it did not already know.
 *
 * ONE REFUSAL FOR EVERY FAILURE. An unknown Member ID, an unknown email and a
 * wrong password all return `400 { error: { code: 'invalid_credentials' } }`,
 * which is the same code GoTrue itself uses and which `lib/errors.js` maps to
 * one sentence. Anything else would let the form be used to discover which
 * Member IDs and addresses are registered.
 *
 * THE SERVICE KEY NEVER LEAVES THE WORKER. It is a Worker secret, read from
 * `env`, used for exactly one RPC, and no part of it is echoed into a response —
 * not even on the 500 path.
 */
async function handleLogin(request, env) {
  if (request.method !== 'POST') {
    return jsonResponse({ error: { message: 'Use POST.' } }, 405, { Allow: 'POST' })
  }

  const backend = backendOrigin(env)
  if (!backend) {
    return jsonResponse({ error: { message: 'SUPABASE_ORIGIN is not configured.' } }, 500)
  }

  const serviceKey = String(env.SUPABASE_SERVICE_ROLE_KEY || '')
  const anonKey = String(env.SUPABASE_ANON_KEY || '')

  if (!serviceKey) {
    // Said plainly in the log rather than failing as "invalid credentials",
    // which would send a working deployment's members to reset their passwords.
    console.error('[jeevon] /api/login: SUPABASE_SERVICE_ROLE_KEY is not set')
    return jsonResponse(
      { error: { message: 'Sign-in by Member ID is not configured on this deployment.' } },
      500,
    )
  }

  let body
  try {
    body = await request.json()
  } catch {
    return jsonResponse({ error: { message: 'Expected a JSON body.' } }, 400)
  }

  const identifier = typeof body?.identifier === 'string' ? body.identifier.trim() : ''
  const password = typeof body?.password === 'string' ? body.password : ''

  if (!identifier || !password) {
    return invalidCredentials()
  }

  // The client IP, so the rate limit is per caller rather than global. Every
  // request here arrives at Postgres with the same service-role credential and
  // no JWT, so the database cannot derive a key of its own.
  const callerKey =
    request.headers.get('CF-Connecting-IP') ||
    request.headers.get('X-Forwarded-For') ||
    'unknown'

  /* ---- 1. Resolve the identifier to an email, server-side ------------- */

  let email
  try {
    const lookup = await fetch(`${backend}/rest/v1/rpc/login_lookup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
      },
      body: JSON.stringify({ p_identifier: identifier, p_caller_key: callerKey }),
    })

    if (lookup.status === 400) {
      // The only error `login_lookup` raises is JV003, the rate limit. Pass it
      // through so the member is told to wait rather than that their password
      // is wrong.
      const detail = await lookup.json().catch(() => null)
      if (detail?.code === 'JV003') return jsonResponse({ error: detail }, 429)
      return invalidCredentials()
    }

    if (!lookup.ok) {
      console.error('[jeevon] /api/login: login_lookup failed', lookup.status)
      return jsonResponse({ error: { message: 'Sign-in is unavailable just now.' } }, 502)
    }

    // A scalar-returning Postgres function comes back as a bare JSON value.
    email = await lookup.json()
  } catch (error) {
    console.error('[jeevon] /api/login: login_lookup threw', error?.message)
    return jsonResponse({ error: { message: 'Sign-in is unavailable just now.' } }, 502)
  }

  // Null means "no member holds that Member ID". Indistinguishable, on purpose,
  // from a wrong password.
  if (typeof email !== 'string' || email === '') {
    return invalidCredentials()
  }

  /* ---- 2. Exchange email + password for a session -------------------- */

  try {
    const token = await fetch(`${backend}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // GoTrue wants an apikey. The anon key is the right one here: this is an
        // ordinary password grant and must be subject to the ordinary rules.
        // Falling back to the service key would still work but would run the
        // grant with more authority than a sign-in needs.
        apikey: anonKey || serviceKey,
      },
      body: JSON.stringify({ email, password }),
    })

    const payload = await token.text()

    if (!token.ok) {
      // Collapse every GoTrue refusal into the one code, so a wrong password and
      // an unknown address are the same answer as an unknown Member ID.
      return invalidCredentials()
    }

    // The session, verbatim. The client hands it to `supabase.auth.setSession`.
    return new Response(payload, {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    })
  } catch (error) {
    console.error('[jeevon] /api/login: token grant threw', error?.message)
    return jsonResponse({ error: { message: 'Sign-in is unavailable just now.' } }, 502)
  }
}

/** The one refusal, for every way a sign-in can fail. */
function invalidCredentials() {
  return jsonResponse({ error: { code: 'invalid_credentials' } }, 400)
}

function jsonResponse(value, status, extraHeaders = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  })
}

function backendOrigin(env) {
  return String(env.SUPABASE_ORIGIN || '').replace(/\/+$/, '')
}

/* -------------------------------------------------------------------------- */
/* /admin on the wrong origin                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Where an `/admin...` request should be sent instead, or null to serve it.
 *
 *   member site, /admin/login   -> ADMIN_ORIGIN/login
 *   member site, /admin/pins    -> ADMIN_ORIGIN/admin/pins
 *   admin site,  /admin/login   -> /login (same origin)
 *   admin site,  /admin/pins    -> null, a real route there
 *
 * The admin-host test mirrors `src/config/appRole.js`, which is what decides
 * the role in the browser. The member site redirects only when ADMIN_ORIGIN is
 * set (wrangler.jsonc), so a local or preview deployment without it keeps its
 * plain "page not found".
 */
function adminRedirectFor(url, env) {
  const path = url.pathname.replace(/\/+$/, '') || '/'
  if (path !== '/admin' && !path.startsWith('/admin/')) return null

  const target = ADMIN_PATH_ALIASES[path] ?? path

  if (isAdminHost(url.hostname)) {
    return target === path ? null : new URL(target + url.search, url.origin).href
  }

  const adminOrigin = String(env.ADMIN_ORIGIN || '').replace(/\/+$/, '')
  if (!adminOrigin) return null
  return adminOrigin + target + url.search
}

function isAdminHost(hostname) {
  const host = String(hostname || '').toLowerCase()
  return host.startsWith('admin.') || host.startsWith('jeevon-admin')
}
