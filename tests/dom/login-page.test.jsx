/**
 * Sign-in with a Member ID or an email address.
 *
 * This is the one place the two identifier paths meet a real form, so it is the
 * one place the split can be checked end to end from the member's side: what
 * they type, which call it turns into, and what they are told when it fails.
 *
 * `src/lib/supabase` is mocked rather than used. The dom project blanks
 * `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` (see `vitest.config.js`), so
 * the real module exports `supabase: null` and `isSupabaseConfigured: false` —
 * which makes `signIn` bail out before either path. A fake configured client is
 * what lets the paths be exercised at all, and it doubles as the assertion
 * surface: `signInWithPassword` must be called for an email and must NOT be
 * called for a Member ID.
 *
 * `fetch` is stubbed for the same reason — `/api/login` is a Cloudflare Worker
 * route and there is no Worker here. `tests/unit/worker-login.test.js` covers
 * what the route itself does; this file covers the browser half of the contract.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { BrowserRouter } from 'react-router'

const auth = {
  getSession: vi.fn(),
  onAuthStateChange: vi.fn(),
  signInWithPassword: vi.fn(),
  setSession: vi.fn(),
}

vi.mock('../../src/lib/supabase', () => ({
  isSupabaseConfigured: true,
  supabase: {
    auth,
    rpc: vi.fn(async () => ({ data: [], error: null })),
  },
}))

const { default: AuthProvider } = await import('../../src/components/AuthProvider')
const { default: LoginPage } = await import('../../src/components/auth/LoginPage')
const { MESSAGES, NETWORK_MESSAGE } = await import('../../src/lib/errors')

/** A GoTrue token response, shaped the way the Worker passes it back. */
const TOKENS = {
  access_token: 'header.payload.signature',
  refresh_token: 'refresh-token-value',
  token_type: 'bearer',
  expires_in: 3600,
}

/** Stub `fetch` with one JSON answer and hand back the mock. */
function stubFetch(status, body) {
  const mock = vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }))

  vi.stubGlobal('fetch', mock)
  return mock
}

function renderLogin() {
  window.history.pushState({}, '', '/login')

  return render(
    <BrowserRouter>
      <AuthProvider>
        <LoginPage />
      </AuthProvider>
    </BrowserRouter>,
  )
}

/** Fill both fields and submit. Resolves once the form has settled. */
async function signInAs(identifier, password) {
  const user = userEvent.setup()

  await user.type(screen.getByLabelText(/member id or email/i), identifier)
  await user.type(screen.getByLabelText(/^password/i), password)
  await user.click(screen.getByRole('button', { name: /sign in/i }))
}

/** The body `/api/login` was posted, parsed. */
function postedBody(fetchMock) {
  return JSON.parse(fetchMock.mock.calls[0][1].body)
}

beforeEach(() => {
  vi.clearAllMocks()

  // No stored session: `AuthProvider` commits to `phase: 'ready'` with
  // `session: null`, which is the state the form renders in.
  auth.getSession.mockResolvedValue({ data: { session: null }, error: null })
  auth.onAuthStateChange.mockReturnValue({
    data: { subscription: { unsubscribe: vi.fn() } },
  })
  auth.signInWithPassword.mockResolvedValue({ data: {}, error: null })
  auth.setSession.mockResolvedValue({ data: {}, error: null })

  // Silence the deliberate console.error on the failure paths.
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  window.history.pushState({}, '', '/')
})

/* -------------------------------------------------------------------------- */
/* The form itself                                                            */
/* -------------------------------------------------------------------------- */

describe('the sign-in form', () => {
  it('offers one field that takes either identifier', async () => {
    renderLogin()

    const field = screen.getByLabelText(/member id or email/i)

    expect(field).toHaveAttribute('name', 'identifier')

    // NOT type="email". A browser refuses to submit `JEE100042` from an email
    // input and shows its own validation bubble, which the member cannot read
    // their way out of.
    expect(field).toHaveAttribute('type', 'text')
  })

  it('names both identifiers when the field is left empty', async () => {
    renderLogin()
    const user = userEvent.setup()

    await user.click(screen.getByRole('button', { name: /sign in/i }))

    expect(await screen.findByText(/enter your member id or email address/i)).toBeInTheDocument()
    expect(auth.signInWithPassword).not.toHaveBeenCalled()
  })
})

/* -------------------------------------------------------------------------- */
/* A valid Member ID                                                          */
/* -------------------------------------------------------------------------- */

describe('signing in with a Member ID', () => {
  it('resolves it through /api/login and installs the returned session', async () => {
    const fetchMock = stubFetch(200, TOKENS)
    renderLogin()

    await signInAs('JEE100042', 'correct-horse')

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/login')
    expect(init.method).toBe('POST')
    expect(postedBody(fetchMock)).toEqual({
      identifier: 'JEE100042',
      password: 'correct-horse',
    })

    // The Member ID never reaches GoTrue — it is not an email address and
    // GoTrue has no idea what it is.
    expect(auth.signInWithPassword).not.toHaveBeenCalled()

    // What makes it a real session: the tokens the Worker handed back are
    // installed through the same client the rest of the app reads.
    await waitFor(() => {
      expect(auth.setSession).toHaveBeenCalledWith({
        access_token: TOKENS.access_token,
        refresh_token: TOKENS.refresh_token,
      })
    })

    await waitFor(() => {
      expect(window.location.pathname).toBe('/dashboard')
    })
  })

  it('accepts it in lower case', async () => {
    const fetchMock = stubFetch(200, TOKENS)
    renderLogin()

    await signInAs('  jee100042  ', 'correct-horse')

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    // Trimmed and upper-cased before it leaves the browser, so a member typing
    // their own ID the way they say it still gets in.
    expect(postedBody(fetchMock).identifier).toBe('JEE100042')
  })
})

/* -------------------------------------------------------------------------- */
/* R4.7 — one message for every failure                                       */
/* -------------------------------------------------------------------------- */

describe('failed sign-ins (R4.7)', () => {
  it('reports an unknown Member ID as bad credentials, not as "no such member"', async () => {
    stubFetch(401, { error: { code: 'invalid_credentials' } })
    renderLogin()

    await signInAs('JEE999999', 'anything-at-all')

    expect(await screen.findByRole('alert')).toHaveTextContent(MESSAGES.invalid_credentials)

    // Nothing was installed, so nothing is signed in.
    expect(auth.setSession).not.toHaveBeenCalled()
  })

  it('gives a wrong password for a real Member ID the same message', async () => {
    stubFetch(401, { error: { code: 'invalid_credentials' } })
    renderLogin()

    await signInAs('JEE100042', 'wrong-password')

    expect(await screen.findByRole('alert')).toHaveTextContent(MESSAGES.invalid_credentials)
  })

  it('gives a wrong password for an email address the same message', async () => {
    const fetchMock = stubFetch(200, TOKENS)
    auth.signInWithPassword.mockResolvedValue({
      data: {},
      error: { name: 'AuthApiError', code: 'invalid_credentials', status: 400 },
    })

    renderLogin()
    await signInAs('member@example.com', 'wrong-password')

    expect(await screen.findByRole('alert')).toHaveTextContent(MESSAGES.invalid_credentials)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('clears the password but keeps the identifier, so it can be retried', async () => {
    stubFetch(401, { error: { code: 'invalid_credentials' } })
    renderLogin()

    await signInAs('JEE100042', 'wrong-password')
    await screen.findByRole('alert')

    expect(screen.getByLabelText(/member id or email/i)).toHaveValue('JEE100042')
    expect(screen.getByLabelText(/^password/i)).toHaveValue('')
  })

  it('says "check your connection" when the Worker cannot be reached', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )

    renderLogin()
    await signInAs('JEE100042', 'correct-horse')

    // A network failure must not be dressed up as a wrong password — that would
    // be a lie, and the useful instruction is about the connection.
    expect(await screen.findByRole('alert')).toHaveTextContent(NETWORK_MESSAGE)
    expect(auth.setSession).not.toHaveBeenCalled()
  })
})

/* -------------------------------------------------------------------------- */
/* Email sign-in, unchanged                                                   */
/* -------------------------------------------------------------------------- */

describe('signing in with an email address', () => {
  it('still goes straight to GoTrue, with no Worker round trip', async () => {
    const fetchMock = stubFetch(200, TOKENS)
    renderLogin()

    await signInAs('Member@Example.COM', 'correct-horse')

    await waitFor(() => {
      expect(auth.signInWithPassword).toHaveBeenCalledWith({
        email: 'member@example.com',
        password: 'correct-horse',
      })
    })

    // The Member ID route is not involved, and `setSession` is not called by
    // hand: `signInWithPassword` installs its own session.
    expect(fetchMock).not.toHaveBeenCalled()
    expect(auth.setSession).not.toHaveBeenCalled()

    await waitFor(() => {
      expect(window.location.pathname).toBe('/dashboard')
    })
  })

  it('treats anything that is not JEE + 6 digits as an email address', async () => {
    const fetchMock = stubFetch(200, TOKENS)
    renderLogin()

    // Close to a Member ID, but not one: five digits. Sending it to /api/login
    // would be wrong, and GoTrue rejecting it as an address is the right answer.
    await signInAs('JEE10004', 'correct-horse')

    await waitFor(() => {
      expect(auth.signInWithPassword).toHaveBeenCalledTimes(1)
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
