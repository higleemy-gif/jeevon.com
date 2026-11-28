import { createContext, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { supabase, isSupabaseConfigured } from '../lib/supabase'

/**
 * The one place the application learns who is signed in and what they may do.
 *
 * Two decisions in here are load-bearing, and both are easy to undo by accident.
 *
 * **`member` and `isAdmin` come from `session_state()`, not from the JWT.** A
 * claim baked into an access token is frozen until the next refresh, which can
 * be an hour away. R4.11 bounds revocation at 60 seconds and R5.17 has to bite a
 * session that was established before the member was blocked, so the answer has
 * to come from live table state. `session_state()` returns `member_code`,
 * `status`, `kyc_status` and `is_admin` in one round trip, which is why it is one
 * call and not four.
 *
 * **Nothing is cached outside React state.** No `localStorage`, no
 * `sessionStorage`. A cached `status: 'active'` outliving a block is exactly the
 * failure the whole revocation design exists to prevent, and a cache that
 * survives a reload would reintroduce it in the one place nobody would look.
 * Unmounting the provider discards everything it knew, which is correct.
 *
 * The context value:
 *
 *   {
 *     phase,     // 'restoring' | 'ready'
 *     session,   // Supabase Session | null
 *     user,      // session.user | null
 *     member,    // { memberCode, status, kycStatus } | null
 *     isAdmin,    // boolean
 *     refresh,    // () => Promise<void>
 *     requestOtp, // (phone, { shouldCreateUser, data }) => Promise<{ error }>
 *     verifyOtp,  // (phone, token) => Promise<{ error }>
 *     signOut,    // (reason?, { redirect? }) => Promise<void>
 *   }
 *
 * There is no `signIn`. The mobile number is the only login identity and the
 * only way in is an SMS one-time code, which takes two round trips: ask for the
 * code, then exchange it for a session. Collapsing them into one function would
 * mean holding the phone number somewhere between the two calls, and the only
 * place that can honestly live is the form the member is looking at.
 */

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * R2.7's bound on session restoration.
 *
 * In practice this is not guarding `getSession()`, which reads `localStorage`
 * and resolves in microseconds. It is guarding the `session_state()` round trip
 * and, more importantly, a slow or failing token refresh — which is the case
 * where a member would otherwise sit on a loading panel indefinitely.
 */
export const RESTORE_TIMEOUT_MS = 3000

/** How often a guarded route re-reads live member state. */
export const SESSION_POLL_MS = 30_000

/** Sentinel for "the timer won the race", so a `null` session is not ambiguous. */
const TIMED_OUT = Symbol('restore-timed-out')

const EMPTY_STATE = Object.freeze({ member: null, isAdmin: false })

export const AuthContext = createContext(null)

/* -------------------------------------------------------------------------- */
/* The one server read                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Read live member state for the current session.
 *
 * `session_state()` is a `SECURITY DEFINER` function returning a single row. It
 * returns one row with every member column null when the caller is an
 * authenticated user with no `members` row — the owner's own login is exactly
 * that, because `on_auth_user_created` skips metadata carrying no
 * `sponsor_code`. So "no rows" and "a row of nulls" both mean `member: null`,
 * and `is_admin` is still meaningful in the second case.
 *
 * @returns {Promise<{ member: object|null, isAdmin: boolean }>}
 * @throws Propagates the Postgrest error, so the caller can decide whether a
 *         failure means "signed out" or "try again".
 */
async function readSessionState() {
  const { data, error } = await supabase.rpc('session_state')
  if (error) throw error

  const row = Array.isArray(data) ? data[0] : data
  if (!row) return EMPTY_STATE

  return {
    member: row.member_code
      ? {
          memberCode: row.member_code,
          status: row.status,
          kycStatus: row.kyc_status,
        }
      : null,
    isAdmin: Boolean(row.is_admin),
  }
}

/* -------------------------------------------------------------------------- */
/* The provider                                                               */
/* -------------------------------------------------------------------------- */

export default function AuthProvider({ children }) {
  const navigate = useNavigate()

  const [phase, setPhase] = useState('restoring')
  const [session, setSession] = useState(null)
  const [{ member, isAdmin }, setMemberState] = useState(EMPTY_STATE)

  // Bumped by `onAuthStateChange` to ask for a re-read. The callback itself must
  // not await anything (see below), so it sets this and an effect does the work.
  const [stateNonce, setStateNonce] = useState(0)

  // How many guarded routes are mounted. The 30-second poll and the focus
  // listeners only exist while this is above zero, so a visitor sitting on the
  // marketing page issues no polling traffic at all.
  const [watchers, setWatchers] = useState(0)

  // Whether we have a `session_state()` answer for the CURRENT signed-in user
  // yet. It is false in the gap between a fresh sign-in and the first read, so
  // the guard can show a loader rather than briefly deciding "not a member
  // account" for a member whose row simply has not arrived. It is deliberately
  // NOT blanked on a token refresh (same user), so the dashboard never flashes a
  // spinner once it is up.
  const [stateReady, setStateReady] = useState(false)

  // Set once restoration has committed to an answer, so the loser of the
  // 3-second race cannot overwrite the winner.
  const restoredRef = useRef(false)

  // The user id we last read member state for, so a token refresh (same user)
  // does not re-trigger the loader while a genuine new sign-in does.
  const loadedForUserRef = useRef(null)

  /* ---- Restoration, raced against 3 seconds (R2.7) --------------------- */

  useEffect(() => {
    // Without a configured client there is nothing to restore and no session to
    // be had. Commit immediately rather than waiting out the timeout.
    if (!isSupabaseConfigured) {
      setPhase('ready')
      setStateReady(true)
      restoredRef.current = true
      return
    }

    let timer
    let cancelled = false

    const commit = (next) => {
      if (cancelled || restoredRef.current) return
      restoredRef.current = true
      clearTimeout(timer)
      setSession(next.session)
      setMemberState({ member: next.member, isAdmin: next.isAdmin })
      loadedForUserRef.current = next.session?.user?.id ?? null
      setStateReady(true)
      setPhase('ready')
    }

    const restore = async () => {
      const { data, error } = await supabase.auth.getSession()
      if (error) throw error

      const restored = data?.session ?? null
      if (!restored) return { session: null, ...EMPTY_STATE }

      return { session: restored, ...(await readSessionState()) }
    }

    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), RESTORE_TIMEOUT_MS)
    })

    Promise.race([restore(), timeout])
      .then((settled) => {
        // Either outcome other than a real restored session means "treat this
        // visitor as having no established session for this page load", which
        // is exactly what R2.7 asks for: the guard then applies R2.3 and sends
        // them to /login with the path retained. The stored session is still on
        // disk, so the next page load restores normally. A late success is
        // discarded rather than yanking the login page out from under them.
        if (settled === TIMED_OUT) {
          console.warn(
            `[Jeevon] Session restoration did not finish within ${RESTORE_TIMEOUT_MS}ms; ` +
              'treating this page load as signed out.',
          )
          commit({ session: null, ...EMPTY_STATE })
          return
        }
        commit(settled)
      })
      .catch((error) => {
        console.error('[Jeevon] Session restoration failed:', error)
        commit({ session: null, ...EMPTY_STATE })
      })

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [])

  /* ---- Auth events ------------------------------------------------------ */

  useEffect(() => {
    if (!isSupabaseConfigured) return

    const { data } = supabase.auth.onAuthStateChange((event, nextSession) => {
      // THIS CALLBACK MUST NOT AWAIT A SUPABASE CALL. supabase-js serialises
      // auth operations behind a lock that is still held while the callback
      // runs, so awaiting `rpc()` or `getSession()` in here deadlocks the
      // client — silently, and only sometimes. The handler sets state; the
      // effect below does the fetching.
      if (event === 'INITIAL_SESSION') {
        // Restoration owns the first answer, including its 3-second bound.
        return
      }

      setSession(nextSession ?? null)

      if (nextSession) {
        // SIGNED_IN (which is what a successful `verifyOtp` emits),
        // TOKEN_REFRESHED, USER_UPDATED: re-read, because a token refresh is the
        // moment a block committed since the last read becomes visible.
        //
        // Only a GENUINE new sign-in (a different user, or the first one) blanks
        // `stateReady` so the guard waits for the member row. A token refresh for
        // the same user keeps the existing answer on screen — no spinner flash.
        const nextUserId = nextSession.user?.id ?? null
        if (nextUserId !== loadedForUserRef.current) setStateReady(false)
        setStateNonce((nonce) => nonce + 1)
      } else {
        // SIGNED_OUT: there is nothing to read and no right to read it.
        setMemberState(EMPTY_STATE)
        loadedForUserRef.current = null
        setStateReady(true)
      }

      // An auth event arriving before restoration settled is itself the answer.
      restoredRef.current = true
      setPhase('ready')
    })

    return () => data?.subscription?.unsubscribe()
  }, [])

  /* ---- The re-read an auth event asked for ----------------------------- */

  const hasSession = Boolean(session)

  useEffect(() => {
    if (stateNonce === 0 || !hasSession || !isSupabaseConfigured) return

    let cancelled = false

    readSessionState()
      .then((next) => {
        if (cancelled) return
        setMemberState(next)
        loadedForUserRef.current = session?.user?.id ?? null
        setStateReady(true)
      })
      .catch((error) => {
        console.error('[Jeevon] Could not read session state:', error)
        // Unblock the guard rather than spin forever; the 30-second poll retries.
        if (!cancelled) setStateReady(true)
      })

    return () => {
      cancelled = true
    }
  }, [stateNonce, hasSession, session])

  /* ---- refresh() ------------------------------------------------------- */

  /**
   * Re-read `session_state()` now.
   *
   * Called after any mutation that can change status — activation, an
   * administrator verifying KYC — and by the poll below. Safe to await, unlike
   * anything inside the auth-event callback.
   */
  const refresh = useCallback(async () => {
    if (!isSupabaseConfigured || !session) return

    try {
      setMemberState(await readSessionState())
    } catch (error) {
      console.error('[Jeevon] Could not refresh session state:', error)
    }
  }, [session])

  /* ---- The poll, alive only while a guarded route is mounted ----------- */

  useEffect(() => {
    if (watchers === 0 || !session || !isSupabaseConfigured) return

    const interval = setInterval(refresh, SESSION_POLL_MS)

    // A tab left open for an hour has a stale answer the moment it is looked at
    // again, and the member will act on what they see before the next tick.
    const onFocus = () => refresh()
    const onVisibility = () => {
      if (document.visibilityState === 'visible') refresh()
    }

    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)

    return () => {
      clearInterval(interval)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [watchers, session, refresh])

  /**
   * Register a guarded route as mounted, which is what turns the poll on.
   *
   * Returned from the context rather than exported as a hook so the counter has
   * exactly one owner.
   */
  const watchSession = useCallback(() => {
    setWatchers((count) => count + 1)
    return () => setWatchers((count) => Math.max(0, count - 1))
  }, [])

  /* ---- Signing in: two calls, because an OTP is two round trips -------- */

  /**
   * Ask GoTrue to send a six-digit OTP to this number over Twilio SMS.
   *
   * This is half a sign-in. Nothing is signed in when it resolves and no session
   * exists yet — `verifyOtp` below is the other half, and only it produces a
   * session. Nothing on the context changes here.
   *
   * `shouldCreateUser` is the difference between registering and signing in, and
   * it is the caller's to choose because only the caller knows which page it is.
   * `RegisterPage` passes `true`: an unseen number becomes an `auth.users` row,
   * the `on_auth_user_created` trigger turns it into a `members` row, and the
   * `options.data` metadata is what carries the sponsor and the profile into
   * `register_member`. `LoginPage` passes `false`, so a member who mistypes a
   * digit gets "this number is not registered" instead of silently creating a
   * second account with no sponsor and no Member ID.
   *
   * The number is converted to E.164 by `toE164` at the call site rather than
   * here, so that the page can show the member the exact number an SMS is on its
   * way to.
   *
   * Returns the error rather than throwing, because the caller is a form that
   * has somewhere to put it.
   *
   * @param {string} phone          E.164, e.g. `+919876543210`.
   * @param {object} [options]
   * @param {boolean} [options.shouldCreateUser=false]
   * @param {Record<string, string>} [options.data]  Written to the new user's
   *                                 `raw_user_meta_data`, and ignored by GoTrue
   *                                 when the user already exists.
   * @returns {Promise<{ error: object|null }>}
   */
  const requestOtp = useCallback(async (phone, { shouldCreateUser = false, data } = {}) => {
    if (!isSupabaseConfigured) {
      return {
        error: {
          code: 'client_not_configured',
          message: 'Supabase is not configured in this build.',
        },
      }
    }

    const { error } = await supabase.auth.signInWithOtp({
      phone: String(phone ?? ''),
      options: { shouldCreateUser, ...(data ? { data } : null) },
    })

    return { error: error ?? null }
  }, [])

  /**
   * Exchange the code the member received for a session.
   *
   * `type: 'sms'` is not optional and not interchangeable with `'phone_change'`
   * or `'email'`: GoTrue looks the one-time token up by type, so the wrong one
   * reports an invalid code for a code that is perfectly valid.
   *
   * On success GoTrue emits `SIGNED_IN`, `onAuthStateChange` above picks it up
   * and the context has the session and the member state by the time this
   * resolves — which is why, like `signIn` before it, this returns only the
   * error and never the session. The caller navigates; it does not wire state.
   *
   * @param {string} phone  The same E.164 string `requestOtp` was given.
   * @param {string} token  The six digits as typed.
   * @returns {Promise<{ error: object|null }>}
   */
  const verifyOtp = useCallback(async (phone, token) => {
    if (!isSupabaseConfigured) {
      return {
        error: {
          code: 'client_not_configured',
          message: 'Supabase is not configured in this build.',
        },
      }
    }

    const { error } = await supabase.auth.verifyOtp({
      phone: String(phone ?? ''),
      token: String(token ?? '').trim(),
      type: 'sms',
    })

    return { error: error ?? null }
  }, [])

  /* ---- signOut --------------------------------------------------------- */

  /**
   * End the session and, by default, send the visitor to `/login`.
   *
   * `scope: 'local'` rather than `'global'` is deliberate. A global sign-out is
   * a network call that can fail, and a failed sign-out that leaves the session
   * in place is worse than a local one that always succeeds. Server-side
   * revocation is the database's three layers, not this call.
   *
   * Setting `session` to `null` is also what tears the poll down, because the
   * effect above is keyed on it.
   *
   * @param {string} [reason]  Carried to `/login` in location state so the page
   *                           can render the blocked message rather than the
   *                           plain signed-out notice.
   * @param {object} [options]
   * @param {boolean} [options.redirect=true]  Set false when the caller is
   *                           already rendering a `<Navigate>` — the route
   *                           guards do — so there is only one navigation.
   */
  const signOut = useCallback(
    async (reason, { redirect = true } = {}) => {
      if (isSupabaseConfigured) {
        try {
          await supabase.auth.signOut({ scope: 'local' })
        } catch (error) {
          // Local sign-out clears storage before it can fail, so this is
          // belt-and-braces: the state reset below is the part that matters.
          console.error('[Jeevon] Sign-out reported an error:', error)
        }
      }

      setSession(null)
      setMemberState(EMPTY_STATE)
      loadedForUserRef.current = null
      setStateReady(true)
      setPhase('ready')
      restoredRef.current = true

      // No cache to purge: data hooks are per-component effect reads, so
      // unmounting the dashboard discards everything it had fetched.

      if (redirect) {
        navigate('/login', { replace: true, state: reason ? { reason } : null })
      }
    },
    [navigate],
  )

  /* ---- The value ------------------------------------------------------- */

  const value = useMemo(
    () => ({
      phase,
      session,
      user: session?.user ?? null,
      member,
      isAdmin,
      stateReady,
      refresh,
      requestOtp,
      verifyOtp,
      signOut,
      watchSession,
    }),
    [
      phase,
      session,
      member,
      isAdmin,
      stateReady,
      refresh,
      requestOtp,
      verifyOtp,
      signOut,
      watchSession,
    ],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
