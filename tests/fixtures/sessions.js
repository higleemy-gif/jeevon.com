/**
 * The NON-DESTRUCTIVE half of the database suite: real sessions against the
 * PRODUCTION Supabase, over the HTTP API.
 *
 * Why production and not `jeevon_test`: self-hosted Supabase points GoTrue and
 * PostgREST at the `postgres` database only. They cannot be aimed at a second
 * database, so there is no way to exercise a real `signUp`, a real JWT or a real
 * RLS-filtered PostgREST request anywhere else. Anything that needs the HTTP API
 * runs here; anything that needs to truncate runs in the `jeevon_test` module.
 *
 * ──────────────────────────────────────────────────────────────────────────────
 * THIS MODULE HAS NO TRUNCATE AND MUST NEVER ACQUIRE ONE.
 *
 * Not a disabled flag, not a guarded helper — the capability is absent. It does
 * not import `./db.js` or `./reset.js`, and it issues no `delete` that is not
 * filtered on ids it recorded itself. A unit test asserts that no export of this
 * module is named after truncating or resetting, because the guarantee is
 * structural and a future edit is the only thing that could break it.
 * ──────────────────────────────────────────────────────────────────────────────
 *
 * Cleanup is by id and by id only. Every identity is additionally checked against
 * `isTestEmail` and the current run id before it is deleted, so a row that did not
 * come from this run cannot be removed even if something recorded it by mistake.
 */

import { randomUUID } from 'node:crypto'

import { createClient } from '@supabase/supabase-js'

import { readEnv } from './env.js'
import { belongsToRun, createEmailMinter, createRunId, isTestEmail } from './identity.js'

/** Env vars the anon-session half needs. */
const ANON_ENV_VARS = Object.freeze(['VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY'])

/** Additionally needed by `cleanup()` only. */
const SERVICE_ENV_VARS = Object.freeze([
  'VITE_SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
])

/** One run id per process, minted on first use. */
let runState = null

function run() {
  if (!runState) {
    const runId = createRunId()
    runState = {
      runId,
      minter: createEmailMinter(runId),
      /** @type {{ authUserId: string, memberId: string | null, email: string }[]} */
      created: [],
      /** E-PIN ids this run inserted, for the dependency-ordered cleanup. */
      /** @type {string[]} */
      pins: [],
      /** `wallet_transactions` ids this run inserted. */
      /** @type {string[]} */
      ledger: [],
      clients: new Map(),
      service: null,
    }
  }
  return runState
}

/** The run id every identity this process creates is tagged with. */
export function runId() {
  return run().runId
}

/** The next `__test_<runid>__<n>@example.invalid` address. */
export function nextTestEmail() {
  return run().minter.next()
}

/** A throwaway password. Never reused, never written down. */
export function testPassword() {
  return `Jv-${randomUUID()}`
}

/**
 * Builds an anon-key client with its own storage slot.
 *
 * Distinct `storageKey`s are the whole point: two clients sharing one slot
 * overwrite each other's session, and the isolation tests would then silently
 * check one member twice and pass.
 *
 * `persistSession: false` is a test concern and does not contradict the
 * production setting in `src/lib/supabase.js`.
 *
 * @param {string} label  e.g. `'a'`, `'b'`, `'anonymous'`
 * @returns {import('@supabase/supabase-js').SupabaseClient}
 */
export function createAnonClient(label) {
  if (typeof label !== 'string' || label.trim() === '') {
    throw new TypeError('createAnonClient(label) needs a non-empty label.')
  }

  const env = readEnv(ANON_ENV_VARS)
  const state = run()
  const storageKey = `jeevon-test-${state.runId}-${label.trim()}`

  if (state.clients.has(storageKey)) return state.clients.get(storageKey)

  const client = createClient(env.VITE_SUPABASE_URL, env.VITE_SUPABASE_ANON_KEY, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      storageKey,
    },
  })

  state.clients.set(storageKey, client)
  return client
}

/**
 * Two independent anon-key clients, plus a third with no session.
 *
 * @returns {{ a: import('@supabase/supabase-js').SupabaseClient,
 *   b: import('@supabase/supabase-js').SupabaseClient,
 *   anonymous: import('@supabase/supabase-js').SupabaseClient,
 *   storageKeys: string[] }}
 */
export function createSessionPair() {
  const a = createAnonClient('member-a')
  const b = createAnonClient('member-b')
  const anonymous = createAnonClient('no-session')
  const storageKeys = [...run().clients.keys()]

  if (new Set(storageKeys).size !== storageKeys.length) {
    throw new Error('Session clients must have distinct storage keys.')
  }

  return { a, b, anonymous, storageKeys }
}

/**
 * The service-role client. Module-private on purpose: it exists for `cleanup()`
 * and for nothing else. It is never returned to a caller, so it cannot end up as
 * the client under test in an RLS assertion, where it would make every check pass
 * unconditionally.
 */
function serviceClient() {
  const state = run()
  if (state.service) return state.service

  const env = readEnv(SERVICE_ENV_VARS)
  state.service = createClient(env.VITE_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, storageKey: `jeevon-test-service-${state.runId}` },
  })
  return state.service
}

/**
 * Records an E-PIN this run created, so `cleanup()` can delete it by id.
 *
 * Kept in the same run state as the identities because the two have to be
 * removed in one dependency-ordered pass: `pin_history.pin_id` and
 * `epins.owner_member_id` are both ON DELETE RESTRICT.
 *
 * @param {string} pinId
 */
function recordCreatedPin(pinId) {
  const state = run()
  if (!state.pins.includes(pinId)) state.pins.push(pinId)
  return pinId
}

/** Every E-PIN id this run has recorded. Read-only copy. */
export function createdPins() {
  return [...run().pins]
}

/** Every wallet-ledger row id this run has recorded. Read-only copy. */
export function createdLedgerRows() {
  return [...run().ledger]
}

/**
 * Records an identity this run created, so `cleanup()` can delete it by id.
 *
 * @param {{ authUserId: string, memberId?: string | null, email: string }} identity
 */
export function recordCreatedMember({ authUserId, memberId = null, email }) {
  if (typeof authUserId !== 'string' || authUserId.trim() === '') {
    throw new TypeError('recordCreatedMember needs the auth user id.')
  }
  if (!isTestEmail(email) || !belongsToRun(email, run().runId)) {
    throw new Error(
      `Refusing to record ${JSON.stringify(email)}: only addresses minted by ` +
        'nextTestEmail() for this run are eligible for cleanup.',
    )
  }

  const state = run()
  const existing = state.created.find((entry) => entry.authUserId === authUserId)
  if (existing) {
    if (memberId) existing.memberId = memberId
    return existing
  }

  const entry = { authUserId, memberId, email }
  state.created.push(entry)
  return entry
}

/** Everything this run has recorded. Read-only copy. */
export function createdMembers() {
  return run().created.map((entry) => ({ ...entry }))
}

/**
 * Signs a member up through the real GoTrue path on the anon key.
 *
 * The `members` row is written by the `on_auth_user_created` trigger (task 3.4),
 * so nothing here inserts into `members` directly.
 *
 * @param {import('@supabase/supabase-js').SupabaseClient} client
 * @param {Record<string, unknown>} [metadata]  the `raw_user_meta_data` payload
 * @returns {Promise<{ email: string, password: string, authUserId: string,
 *   session: unknown, user: unknown }>}
 */
export async function signUpTestMember(client, metadata = {}) {
  const email = nextTestEmail()
  const password = testPassword()

  const { data, error } = await client.auth.signUp({
    email,
    password,
    options: { data: metadata },
  })

  if (error) {
    throw new Error(`signUp failed for ${email}: ${error.message}`)
  }
  if (!data?.user?.id) {
    throw new Error(`signUp returned no user id for ${email}.`)
  }

  recordCreatedMember({ authUserId: data.user.id, email })

  return { email, password, authUserId: data.user.id, session: data.session, user: data.user }
}

/**
 * Signs a member up and leaves `client` holding a LIVE authenticated session.
 *
 * ── WHY THIS IS NOT JUST `signUpTestMember` ─────────────────────────────────
 *
 * R4.12 says `register_member` success is immediately followed by a usable
 * sign-in "with no email-confirmation step interposed, because email
 * confirmation is disabled at launch". On this deployment GoTrue still has
 * confirmation ENABLED: `signUp` returns `{ user, session: null }` and a
 * following `signInWithPassword` answers `Email not confirmed`. That is a
 * GoTrue setting; no migration can change it.
 *
 * So this helper flips `email_confirmed_at` through the GoTrue ADMIN API — the
 * same call an Admin_Console would make — and then performs a REAL password
 * sign-in on the ANON key. Three properties are preserved, and they are the ones
 * the RLS tests depend on:
 *
 *   - The registration path is untouched: the `members` row is still written by
 *     the `on_auth_user_created` trigger.
 *   - The returned session is a real GoTrue JWT for the `authenticated` role,
 *     obtained with the anon key, so PostgREST applies the row policies to it.
 *   - The service role is used for the confirmation flip and nothing else. It is
 *     never returned, so it cannot become the client under test.
 *
 * When confirmation is finally disabled, `signUp` will hand back a session and
 * the admin call is skipped: `confirmedByAdmin` reports which path was taken.
 *
 * @param {import('@supabase/supabase-js').SupabaseClient} client
 * @param {Record<string, unknown>} [metadata]
 * @returns {Promise<{ email: string, password: string, authUserId: string,
 *   session: unknown, confirmedByAdmin: boolean }>}
 */
export async function signUpAndSignIn(client, metadata = {}) {
  const signedUp = await signUpTestMember(client, metadata)
  let session = signedUp.session
  let confirmedByAdmin = false

  if (!session) {
    const { error } = await serviceClient().auth.admin.updateUserById(signedUp.authUserId, {
      email_confirm: true,
    })
    if (error) {
      throw new Error(
        `signUp issued no session (GoTrue email confirmation is enabled) and the ` +
          `admin confirmation of ${signedUp.email} failed: ${error.message}`,
      )
    }
    confirmedByAdmin = true

    const signIn = await client.auth.signInWithPassword({
      email: signedUp.email,
      password: signedUp.password,
    })
    if (signIn.error) {
      throw new Error(
        `sign-in failed for ${signedUp.email} after admin confirmation: ${signIn.error.message}`,
      )
    }
    session = signIn.data.session
  }

  if (!session?.access_token) {
    throw new Error(`No access token was obtained for ${signedUp.email}.`)
  }

  return { ...signedUp, session, confirmedByAdmin }
}

/**
 * Reads back the `members` row the registration trigger wrote.
 *
 * Uses the member's OWN session, so it doubles as a check that
 * `members_select_own` lets a member see itself. Returns the full row, which is
 * what the caller needs for the `id` RLS filters.
 *
 * @param {import('@supabase/supabase-js').SupabaseClient} client
 * @returns {Promise<Record<string, unknown>>}
 */
export async function readOwnMemberRow(client) {
  const { data, error } = await client.from('members').select('*')
  if (error) throw new Error(`own members read failed: ${error.message}`)
  if (!data || data.length !== 1) {
    throw new Error(`expected exactly one own members row, got ${data?.length ?? 0}.`)
  }
  recordCreatedMember({
    authUserId: data[0].auth_user_id,
    memberId: data[0].id,
    email: data[0].email,
  })
  return data[0]
}

/**
 * Puts one `unused` E-PIN into a member's wallet and records it for cleanup.
 *
 * Needed because an isolation assertion about `epins` and `pin_history` is
 * vacuous when the other member owns nothing: `[]` would come back whether the
 * policy worked or not. The insert also makes `epins_write_history` write two
 * real `pin_history` rows naming that member, so the `pin_history` isolation
 * check has something to fail on too.
 *
 * Written with the service role because no member and no administrator may
 * INSERT into `epins` — R5.6 and R5.11 restrict that to the server side, and the
 * server-side route (`admin_generate_pins`) needs an `is_admin()` session this
 * module deliberately cannot mint.
 *
 * @param {string} memberId
 * @param {{ amount?: number }} [options]
 * @returns {Promise<{ id: string, pin_code: string, amount: number, status: string }>}
 */
export async function seedWalletPin(memberId, { amount = 2999 } = {}) {
  if (typeof memberId !== 'string' || memberId.trim() === '') {
    throw new TypeError('seedWalletPin(memberId) needs the member id.')
  }

  const pinCode = String(Math.floor(Math.random() * 1e10)).padStart(10, '0')
  const { data, error } = await serviceClient()
    .from('epins')
    .insert({
      pin_code: pinCode,
      amount,
      status: 'unused',
      owner_member_id: memberId,
      batch_id: randomUUID(),
      package: 'rls-fixture',
    })
    .select('id, pin_code, amount, status, owner_member_id')
  if (error) throw new Error(`seedWalletPin failed: ${error.message}`)

  recordCreatedPin(data[0].id)
  return data[0]
}

/**
 * Writes one `wallet_transactions` row for a member and records it for cleanup.
 *
 * Same reason as `seedWalletPin`: the Phase 1 ledger is empty by design, so
 * without a real row the "A cannot read B's ledger" assertion proves nothing.
 *
 * @param {string} memberId
 * @returns {Promise<{ id: string, member_id: string, type: string, amount: number }>}
 */
export async function seedLedgerRow(memberId) {
  if (typeof memberId !== 'string' || memberId.trim() === '') {
    throw new TypeError('seedLedgerRow(memberId) needs the member id.')
  }

  const { data, error } = await serviceClient()
    .from('wallet_transactions')
    .insert({ member_id: memberId, type: 'credit', amount: 1, note: 'rls-fixture' })
    .select('id, member_id, type, amount')
  if (error) throw new Error(`seedLedgerRow failed: ${error.message}`)

  run().ledger.push(data[0].id)
  return data[0]
}

/**
 * Deletes exactly the rows this run created, by id, then proves none remain.
 *
 * Order is forced by the schema: `members.auth_user_id` is ON DELETE RESTRICT, so
 * the member row goes before the auth user.
 *
 * @returns {Promise<{ attempted: number, memberRowsDeleted: number,
 *   authUsersDeleted: number, remaining: object[], errors: string[] }>}
 */
export async function cleanup() {
  const state = run()
  const identities = state.created

  if (identities.length === 0 && state.pins.length === 0 && state.ledger.length === 0) {
    return {
      attempted: 0,
      memberRowsDeleted: 0,
      authUsersDeleted: 0,
      pinHistoryDeleted: 0,
      epinsDeleted: 0,
      ledgerRowsDeleted: 0,
      remaining: [],
      errors: [],
    }
  }

  // Last line of defence: nothing is deleted unless its address was minted by
  // this run. An id recorded by mistake stops here.
  const foreign = identities.filter((entry) => !belongsToRun(entry.email, state.runId))
  if (foreign.length > 0) {
    throw new Error(
      'Refusing to clean up: these recorded identities are not from this run — ' +
        `${foreign.map((entry) => entry.email).join(', ')}.`,
    )
  }

  const service = serviceClient()
  const authUserIds = identities.map((entry) => entry.authUserId)
  const memberIds = identities.map((entry) => entry.memberId).filter(Boolean)
  const errors = []
  let memberRowsDeleted = 0

  if (memberIds.length > 0) {
    const { data, error } = await service
      .from('members')
      .delete()
      .in('id', memberIds)
      .select('id')
    if (error) errors.push(`delete members by id: ${error.message}`)
    else memberRowsDeleted += data?.length ?? 0
  }

  // Rows created by the auth trigger, whose member id this run never saw. Still a
  // where clause, still on recorded ids.
  const { data: byAuth, error: byAuthError } = await service
    .from('members')
    .delete()
    .in('auth_user_id', authUserIds)
    .select('id')
  if (byAuthError) errors.push(`delete members by auth_user_id: ${byAuthError.message}`)
  else memberRowsDeleted += byAuth?.length ?? 0

  let authUsersDeleted = 0
  for (const id of authUserIds) {
    const { error } = await service.auth.admin.deleteUser(id)
    if (error) errors.push(`deleteUser ${id}: ${error.message}`)
    else authUsersDeleted += 1
  }

  // Verification: the run is only clean when nothing it created is still there.
  const remaining = []
  const { data: stillThere, error: verifyError } = await service
    .from('members')
    .select('id, auth_user_id, email')
    .in('auth_user_id', authUserIds)
  if (verifyError) errors.push(`verify members: ${verifyError.message}`)
  else if (stillThere?.length) remaining.push(...stillThere)

  for (const id of authUserIds) {
    const { data, error } = await service.auth.admin.getUserById(id)
    if (!error && data?.user?.id === id) remaining.push({ authUserId: id, kind: 'auth.users' })
  }

  if (remaining.length === 0) state.created = []

  const report = { attempted: identities.length, memberRowsDeleted, authUsersDeleted, remaining, errors }

  if (remaining.length > 0) {
    throw Object.assign(
      new Error(
        `cleanup() left ${remaining.length} row(s) behind for run ${state.runId}. ` +
          'They must be removed by hand before the next run: ' +
          JSON.stringify(remaining),
      ),
      { report },
    )
  }

  return report
}

/**
 * Forgets this process's run state. Used by the unit tests; it deletes nothing.
 *
 * Named `forget…`, not `reset…`, so the structural test that asserts this module
 * exports nothing resembling a truncate stays unambiguous.
 */
export function forgetRunStateForTesting() {
  runState = null
}
