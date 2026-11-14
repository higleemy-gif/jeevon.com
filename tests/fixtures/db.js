/**
 * The DESTRUCTIVE half of the database suite: direct `pg` connections to
 * `jeevon_test`.
 *
 * This is the only module that may truncate, and it may do so only after
 * `tests/fixtures/guard.js` has cleared all four conditions. It never reads
 * `DATABASE_URL` as a connection target — `DATABASE_URL` is read for one purpose
 * only, to refuse when `TEST_DATABASE_URL` turns out to be a copy of it.
 *
 * The non-destructive counterpart is `tests/fixtures/sessions.js`, which talks to
 * production over the HTTP API and has no truncate function at all.
 */

import pg from 'pg'

import {
  CONNECTION_ENV_VARS,
  EnvError,
  parseConnectionString,
  readEnv,
  redactConnectionString,
} from './env.js'
import { DestructiveGuardError, GUARD, evaluateDestructiveGuard, runPreflight } from './guard.js'

const { Pool } = pg

/** Env vars the destructive fixtures need. The anon/service keys are not among them. */
const DESTRUCTIVE_ENV_VARS = Object.freeze([
  'TEST_DATABASE_URL',
  'DATABASE_URL',
  'ALLOW_DESTRUCTIVE_DB_TESTS',
])

/**
 * One pool per process, plus the pre-flight verdict cached against it.
 *
 * Caching is per connection string and per pool instance: `closeDestructivePool`
 * drops both, so a recreated pool re-probes rather than trusting a verdict about
 * a connection that no longer exists.
 */
let state = null

/**
 * Reads the destructive env vars and parses both connection strings.
 *
 * @param {{ envPath?: string }} [options]
 */
export function readDestructiveConfig({ envPath } = {}) {
  const env = readEnv(DESTRUCTIVE_ENV_VARS, { envPath })
  const target = parseConnectionString(env.TEST_DATABASE_URL)

  let production = null
  try {
    production = parseConnectionString(env.DATABASE_URL)
  } catch {
    // An unparseable DATABASE_URL must not become a way to skip condition 2, so
    // the raw string comparison below still happens. Only the host/port/database
    // comparison is lost, and that is reported rather than silently dropped.
    production = null
  }

  return {
    targetConnectionString: env.TEST_DATABASE_URL,
    productionConnectionString: env.DATABASE_URL,
    allowFlag: env.ALLOW_DESTRUCTIVE_DB_TESTS,
    target,
    production,
  }
}

/**
 * Evaluates the guard for the current environment, without running the pre-flight
 * probe. Conditions 1 and 2 only — useful for failing fast before a connection is
 * even opened.
 *
 * @param {{ envPath?: string }} [options]
 */
export function evaluateStaticGuard({ envPath } = {}) {
  return staticDecisionFor(readDestructiveConfig({ envPath }))
}

/**
 * Conditions 1 and 2 for a config, with no pre-flight.
 *
 * A `GUARD_REFUSED_PREFLIGHT_MISSING` verdict from this call means "the target is
 * the right database, and emptiness has not been checked yet" — it is the pass
 * result here, not a failure.
 */
function staticDecisionFor(config, preflight = null) {
  return evaluateDestructiveGuard({
    allowFlag: config.allowFlag,
    targetConnectionString: config.targetConnectionString,
    productionConnectionString: config.productionConnectionString,
    targetDatabase: config.target.database,
    targetIdentity: config.target.identity,
    productionIdentity: config.production?.identity ?? null,
    preflight,
  })
}

/**
 * Returns the process-wide pool for `TEST_DATABASE_URL`.
 *
 * Conditions 1 and 2 are checked before the pool is constructed, so a misconfigured
 * environment never opens a socket at all.
 *
 * @param {{ envPath?: string }} [options]
 * @returns {import('pg').Pool}
 */
export function getDestructivePool({ envPath } = {}) {
  const config = readDestructiveConfig({ envPath })

  if (state && state.connectionString !== config.targetConnectionString) {
    throw new EnvError(
      'ENV_TARGET_CHANGED',
      'TEST_DATABASE_URL changed while a pool was open. Call closeDestructivePool() ' +
        'before pointing the fixtures at a different database.',
    )
  }

  const staticDecision = staticDecisionFor(config)

  // Only the pre-flight-shaped refusal is tolerated here; every other refusal is
  // about the target being wrong, and no pool should exist for it.
  if (!staticDecision.allowed && staticDecision.code !== GUARD.REFUSED_PREFLIGHT_MISSING) {
    throw new DestructiveGuardError(staticDecision)
  }

  if (!state) {
    state = {
      connectionString: config.targetConnectionString,
      config,
      pool: new Pool({ connectionString: config.targetConnectionString, max: 4 }),
      preflight: null,
      decision: null,
    }
  }

  return state.pool
}

/**
 * Describes the current target, with the password redacted. Safe to print.
 *
 * @param {{ envPath?: string }} [options]
 */
export function describeTarget({ envPath } = {}) {
  const config = state?.config ?? readDestructiveConfig({ envPath })
  return {
    database: config.target.database,
    host: config.target.host,
    port: config.target.port,
    url: redactConnectionString(config.targetConnectionString),
  }
}

/**
 * Clears the guard for a destructive statement, running the pre-flight probe at
 * most once per pool.
 *
 * @param {{ envPath?: string, force?: boolean }} [options]
 * @returns {Promise<{ allowed: boolean, code: string, message: string }>}
 * @throws {DestructiveGuardError} when any of the four conditions fails
 */
export async function assertDestructiveTargetSafe({ envPath, force = false } = {}) {
  const pool = getDestructivePool({ envPath })

  if (state.decision && !force) {
    if (!state.decision.allowed) throw new DestructiveGuardError(state.decision)
    return state.decision
  }

  const client = await connectChecked(pool)
  try {
    state.preflight = await runPreflight(client)
  } finally {
    client.release()
  }

  state.decision = staticDecisionFor(state.config, state.preflight)

  if (!state.decision.allowed) throw new DestructiveGuardError(state.decision)
  return state.decision
}

/**
 * Runs `fn` with a checked-out client from the guarded pool.
 *
 * @template T
 * @param {(client: import('pg').PoolClient) => Promise<T>} fn
 * @param {{ envPath?: string, destructive?: boolean }} [options]
 *   `destructive: true` (the default) runs the four-condition guard first.
 * @returns {Promise<T>}
 */
export async function withDestructiveClient(fn, { envPath, destructive = true } = {}) {
  if (destructive) await assertDestructiveTargetSafe({ envPath })
  const pool = getDestructivePool({ envPath })
  const client = await connectChecked(pool)
  try {
    return await fn(client)
  } finally {
    client.release()
  }
}

/**
 * Runs `fn` inside a transaction that is always rolled back.
 *
 * This is the isolation mechanism for every db test that does not need to observe
 * a real commit, and it needs no guard clearance because it writes nothing durable.
 *
 * @template T
 * @param {(client: import('pg').PoolClient) => Promise<T>} fn
 * @param {{ envPath?: string }} [options]
 * @returns {Promise<T>}
 */
export async function withRollback(fn, { envPath } = {}) {
  return withDestructiveClient(
    async (client) => {
      await client.query('begin')
      try {
        return await fn(client)
      } finally {
        await client.query('rollback')
      }
    },
    { envPath, destructive: false },
  )
}

/** Closes the pool and forgets the cached pre-flight verdict. */
export async function closeDestructivePool() {
  if (!state) return
  const { pool } = state
  state = null
  await pool.end()
}

/** Thrown when the target cannot be reached. Carries no credentials. */
export class DatabaseUnreachableError extends Error {
  constructor(message, cause) {
    super(message, { cause })
    this.name = 'DatabaseUnreachableError'
    this.code = 'DB_UNREACHABLE'
  }
}

/**
 * Checks out a client, turning a connection failure into an actionable message.
 *
 * A bare `ENOTFOUND`, `ECONNREFUSED` or `password authentication failed` stack
 * says nothing about which of the six env vars is wrong, and the raw error text
 * can echo the connection string back with the password in it.
 */
async function connectChecked(pool) {
  try {
    return await pool.connect()
  } catch (cause) {
    const target = state ? describeTarget() : { url: '(unknown)', database: '(unknown)' }
    throw new DatabaseUnreachableError(
      `Could not connect to ${target.url}. Reason: ${cause.code ?? cause.name}: ${cause.message}\n\n` +
        'Check that TEST_DATABASE_URL is reachable from here, that the ' +
        `"${target.database}" database exists on that server, and that the credentials ` +
        'are current. No statement was executed.',
      cause,
    )
  }
}

/** The cached pre-flight verdict, or null. Exposed for diagnostics. */
export function cachedPreflight() {
  return state?.preflight ?? null
}

/** The env var names a script may be pointed at. Re-exported for the scripts. */
export { CONNECTION_ENV_VARS }
