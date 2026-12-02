/**
 * The Worker's `POST /api/login` route.
 *
 * WHY THIS IS UNIT TESTED AND NOT LEFT TO THE BROWSER. This route is the only
 * place in the system that holds the service-role key, and it is the thing
 * standing between a public form and every member's email address. The
 * properties that matter are all about what it REFUSES to say:
 *
 *   * an unknown Member ID, an unknown email and a wrong password must produce
 *     the same answer, or the form becomes an oracle for which accounts exist —
 *     and Member IDs are sequential, so the range could simply be walked;
 *   * the service-role key must never appear in a response;
 *   * the rate limit must be passed through as a rate limit, not laundered into
 *     "wrong password", or a throttled member is told to reset a password that
 *     was fine.
 *
 * A Cloudflare Worker module is a plain object with a `fetch(request, env)`
 * method, so it can be imported and called directly with a stubbed `env` and a
 * stubbed `fetch`. No miniflare, no wrangler, no network.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import worker from '../../worker/index.js'

const BACKEND = 'http://supabase.internal.test'
const SERVICE_KEY = 'service-role-key-must-never-be-echoed'
const ANON_KEY = 'anon-key'

/** The `env` wrangler would hand the Worker, with the secrets set. */
function env(overrides = {}) {
  return {
    SUPABASE_ORIGIN: BACKEND,
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
    SUPABASE_ANON_KEY: ANON_KEY,
    ASSETS: { fetch: vi.fn(() => new Response('asset', { status: 200 })) },
    ...overrides,
  }
}

function loginRequest(body, headers = {}) {
  return new Request('https://jeevon.shop/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.9', ...headers },
    body: JSON.stringify(body),
  })
}

/**
 * Stub the two upstream calls the route makes.
 *
 * `lookup` is what `login_lookup` returns (an email, or null). `token` is
 * GoTrue's response to the password grant.
 */
function stubUpstream({ lookup = null, lookupStatus = 200, token = null, tokenStatus = 200 }) {
  const calls = []

  globalThis.fetch = vi.fn(async (url, init) => {
    calls.push({ url: String(url), init })

    if (String(url).includes('/rest/v1/rpc/login_lookup')) {
      return new Response(JSON.stringify(lookup), {
        status: lookupStatus,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    if (String(url).includes('/auth/v1/token')) {
      return new Response(JSON.stringify(token ?? { error: 'invalid_grant' }), {
        status: tokenStatus,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    throw new Error(`unexpected upstream call to ${url}`)
  })

  return calls
}

const realFetch = globalThis.fetch

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  globalThis.fetch = realFetch
})

describe('POST /api/login', () => {
  it('signs in with a Member ID and returns the session verbatim', async () => {
    const session = {
      access_token: 'at',
      refresh_token: 'rt',
      token_type: 'bearer',
      expires_in: 3600,
    }
    const calls = stubUpstream({ lookup: 'member@example.test', token: session })

    const response = await worker.fetch(
      loginRequest({ identifier: 'JEE100042', password: 'correct horse' }),
      env(),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(session)

    // The lookup went through the RPC, with the service key and the client IP.
    const lookupCall = calls.find((c) => c.url.includes('login_lookup'))
    expect(lookupCall.init.headers.apikey).toBe(SERVICE_KEY)
    expect(JSON.parse(lookupCall.init.body)).toEqual({
      p_identifier: 'JEE100042',
      p_caller_key: '203.0.113.9',
    })

    // The password grant used the RESOLVED email and the ANON key — a sign-in
    // must not run with more authority than a sign-in needs.
    const tokenCall = calls.find((c) => c.url.includes('/auth/v1/token'))
    expect(tokenCall.init.headers.apikey).toBe(ANON_KEY)
    expect(JSON.parse(tokenCall.init.body)).toEqual({
      email: 'member@example.test',
      password: 'correct horse',
    })
  })

  it('passes an email address through without a Member ID lookup result', async () => {
    const session = { access_token: 'at', refresh_token: 'rt' }
    const calls = stubUpstream({ lookup: 'someone@example.test', token: session })

    const response = await worker.fetch(
      loginRequest({ identifier: 'someone@example.test', password: 'pw' }),
      env(),
    )

    expect(response.status).toBe(200)
    // The RPC is still consulted — it is the one place that decides which kind
    // of identifier it was, so the Worker holds no copy of that regex.
    expect(calls.some((c) => c.url.includes('login_lookup'))).toBe(true)
  })

  /* ---------------------------------------------------------------------- */
  /* The three failures that must be indistinguishable                      */
  /* ---------------------------------------------------------------------- */

  it('answers an unknown Member ID, an unknown email and a wrong password identically', async () => {
    const answers = []

    // 1. Unknown Member ID: the RPC returns null.
    stubUpstream({ lookup: null })
    answers.push(
      await worker
        .fetch(loginRequest({ identifier: 'JEE999999', password: 'pw' }), env())
        .then(async (r) => ({ status: r.status, body: await r.json() })),
    )

    // 2. Unknown email: resolved to itself, then GoTrue refuses it.
    stubUpstream({ lookup: 'nobody@example.test', tokenStatus: 400 })
    answers.push(
      await worker
        .fetch(loginRequest({ identifier: 'nobody@example.test', password: 'pw' }), env())
        .then(async (r) => ({ status: r.status, body: await r.json() })),
    )

    // 3. Known member, wrong password: GoTrue refuses it.
    stubUpstream({ lookup: 'member@example.test', tokenStatus: 400 })
    answers.push(
      await worker
        .fetch(loginRequest({ identifier: 'JEE100042', password: 'wrong' }), env())
        .then(async (r) => ({ status: r.status, body: await r.json() })),
    )

    // Byte-identical, all three. This is the property the whole route exists to
    // preserve: nothing about which accounts exist leaves the Worker.
    expect(answers[0]).toEqual({ status: 400, body: { error: { code: 'invalid_credentials' } } })
    expect(answers[1]).toEqual(answers[0])
    expect(answers[2]).toEqual(answers[0])
  })

  it('refuses a missing identifier or password the same way', async () => {
    stubUpstream({})

    for (const body of [
      { identifier: '', password: 'pw' },
      { identifier: 'JEE100042', password: '' },
      {},
    ]) {
      const response = await worker.fetch(loginRequest(body), env())
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ error: { code: 'invalid_credentials' } })
    }

    // And it did not spend a rate-limit slot finding that out.
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  /* ---------------------------------------------------------------------- */
  /* The rate limit is not laundered into "wrong password"                   */
  /* ---------------------------------------------------------------------- */

  it('passes the JV003 rate limit through as a 429', async () => {
    stubUpstream({
      lookup: { code: 'JV003', message: 'too many sign-in lookups' },
      lookupStatus: 400,
    })

    const response = await worker.fetch(
      loginRequest({ identifier: 'JEE100042', password: 'pw' }),
      env(),
    )

    // Not 400 / invalid_credentials: telling a throttled member their password
    // is wrong sends them to reset a password that was fine.
    expect(response.status).toBe(429)
    expect((await response.json()).error.code).toBe('JV003')
  })

  it('treats any other RPC refusal as bad credentials rather than leaking it', async () => {
    stubUpstream({ lookup: { code: '42501', message: 'permission denied' }, lookupStatus: 400 })

    const response = await worker.fetch(
      loginRequest({ identifier: 'JEE100042', password: 'pw' }),
      env(),
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: { code: 'invalid_credentials' } })
  })

  /* ---------------------------------------------------------------------- */
  /* Configuration and secrets                                              */
  /* ---------------------------------------------------------------------- */

  it('says so plainly when the service key is not configured', async () => {
    stubUpstream({})

    const response = await worker.fetch(
      loginRequest({ identifier: 'JEE100042', password: 'pw' }),
      env({ SUPABASE_SERVICE_ROLE_KEY: '' }),
    )

    // A 500 with an explanation, not `invalid_credentials` — otherwise a
    // misconfigured deployment would send every member to reset their password.
    expect(response.status).toBe(500)
    expect((await response.json()).error.message).toMatch(/not configured/i)
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  it('never echoes the service-role key into a response', async () => {
    const cases = [
      { lookup: null },
      { lookup: 'member@example.test', tokenStatus: 400 },
      { lookup: { code: 'JV003' }, lookupStatus: 400 },
      { lookup: 'member@example.test', lookupStatus: 500 },
    ]

    for (const upstream of cases) {
      stubUpstream(upstream)
      const response = await worker.fetch(
        loginRequest({ identifier: 'JEE100042', password: 'pw' }),
        env(),
      )
      const text = await response.text()
      expect(text).not.toContain(SERVICE_KEY)
    }
  })

  it('rejects anything but POST', async () => {
    stubUpstream({})

    const response = await worker.fetch(
      new Request('https://jeevon.shop/api/login', { method: 'GET' }),
      env(),
    )

    expect(response.status).toBe(405)
    expect(response.headers.get('Allow')).toBe('POST')
  })

  it('rejects a body that is not JSON', async () => {
    stubUpstream({})

    const response = await worker.fetch(
      new Request('https://jeevon.shop/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: 'not json',
      }),
      env(),
    )

    expect(response.status).toBe(400)
  })

  it('survives an upstream that is simply down', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('network error')
    })

    const response = await worker.fetch(
      loginRequest({ identifier: 'JEE100042', password: 'pw' }),
      env(),
    )

    // 502, not 400: the request never got an answer, so "your password is
    // wrong" would be a guess presented as a fact.
    expect(response.status).toBe(502)
  })

  it('is never cached', async () => {
    stubUpstream({ lookup: 'member@example.test', token: { access_token: 'at' } })

    const response = await worker.fetch(
      loginRequest({ identifier: 'JEE100042', password: 'pw' }),
      env(),
    )

    expect(response.headers.get('Cache-Control')).toBe('no-store')
  })
})

/* -------------------------------------------------------------------------- */
/* The route must not have broken the two things the Worker already did        */
/* -------------------------------------------------------------------------- */

describe('the Worker’s existing jobs', () => {
  it('still proxies the Supabase paths', async () => {
    const calls = stubUpstream({})
    globalThis.fetch = vi.fn(async (url) => {
      calls.push({ url: String(url) })
      return new Response('{}', { status: 200 })
    })

    await worker.fetch(
      new Request('https://jeevon.shop/rest/v1/members?select=id', {
        headers: { apikey: 'anon' },
      }),
      env(),
    )

    expect(calls.at(-1).url).toBe(`${BACKEND}/rest/v1/members?select=id`)
  })

  it('still serves static assets for everything else', async () => {
    const environment = env()

    await worker.fetch(new Request('https://jeevon.shop/dashboard'), environment)

    // `/api/login` is checked before the asset layer, and `/dashboard` is not
    // it — so this must fall through to ASSETS and get the SPA fallback.
    expect(environment.ASSETS.fetch).toHaveBeenCalledTimes(1)
  })
})
