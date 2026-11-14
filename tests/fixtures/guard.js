/**
 * The destructive-database guard.
 *
 * The database is NOT local. It is a self-hosted Supabase on a VPS, and the
 * production database will hold real members. The original fixture plan checked
 * for a `127.0.0.1` host, which is worthless here — it would reject the only
 * database the tests can reach, and would not have stopped the mistake that
 * actually matters, which is a `TEST_DATABASE_URL` copy-pasted from
 * `DATABASE_URL`.
 *
 * So the guard checks four conditions instead, and all four must hold before any
 * destructive statement runs:
 *
 *   1. ALLOW_DESTRUCTIVE_DB_TESTS === 'yes', exactly.
 *   2. The target connection string is not DATABASE_URL, does not resolve to the
 *      same host/port/database as DATABASE_URL, and its database is not named
 *      `postgres`.
 *   3. A pre-flight query found zero activated members and zero used E-PINs.
 *   4. A missing `members`/`epins` table counts as empty-and-safe, because the
 *      migration may not have been applied yet — but the message says so.
 *
 * `evaluateDestructiveGuard` is pure: it takes the four conditions as plain
 * values and returns a decision. Every refusal path is unit-tested with no
 * database, which is the only way this code can be trusted before the VPS
 * connection exists.
 */

/** Decision codes. Stable strings, asserted by the unit tests. */
export const GUARD = Object.freeze({
  OK: 'GUARD_OK',
  OK_SCHEMA_ABSENT: 'GUARD_OK_SCHEMA_ABSENT',
  REFUSED_NO_TARGET: 'GUARD_REFUSED_NO_TARGET',
  REFUSED_FLAG_NOT_SET: 'GUARD_REFUSED_FLAG_NOT_SET',
  REFUSED_TARGET_IS_PRODUCTION_URL: 'GUARD_REFUSED_TARGET_IS_PRODUCTION_URL',
  REFUSED_TARGET_IS_PRODUCTION_SERVER: 'GUARD_REFUSED_TARGET_IS_PRODUCTION_SERVER',
  REFUSED_TARGET_DATABASE_IS_POSTGRES: 'GUARD_REFUSED_TARGET_DATABASE_IS_POSTGRES',
  REFUSED_TARGET_DATABASE_UNKNOWN: 'GUARD_REFUSED_TARGET_DATABASE_UNKNOWN',
  REFUSED_PREFLIGHT_MISSING: 'GUARD_REFUSED_PREFLIGHT_MISSING',
  REFUSED_TARGET_HOLDS_REAL_DATA: 'GUARD_REFUSED_TARGET_HOLDS_REAL_DATA',
})

/** The exact value `ALLOW_DESTRUCTIVE_DB_TESTS` must carry. */
export const ALLOW_FLAG_VALUE = 'yes'

/** The database name the guard will never allow a destructive statement against. */
export const FORBIDDEN_DATABASE_NAME = 'postgres'

/** Thrown when a destructive operation is refused. */
export class DestructiveGuardError extends Error {
  constructor(decision) {
    super(decision.message)
    this.name = 'DestructiveGuardError'
    this.code = decision.code
    this.decision = decision
  }
}

/**
 * Pure: decides whether a destructive statement may run.
 *
 * @param {object} conditions
 * @param {string | undefined | null} conditions.allowFlag
 *   Raw `ALLOW_DESTRUCTIVE_DB_TESTS`. Condition 1.
 * @param {string | undefined | null} conditions.targetConnectionString
 *   The connection string handed in. Condition 2.
 * @param {string | undefined | null} conditions.productionConnectionString
 *   Raw `DATABASE_URL`. Condition 2.
 * @param {string | undefined | null} conditions.targetDatabase
 *   Database name parsed off the target. Condition 2.
 * @param {string | undefined | null} [conditions.targetIdentity]
 *   `host:port/database` of the target, compared when both identities are given.
 * @param {string | undefined | null} [conditions.productionIdentity]
 *   `host:port/database` of `DATABASE_URL`.
 * @param {null | { activatedMembers?: number | null, usedEpins?: number | null,
 *   tablesPresent?: boolean, missingTables?: string[] }} conditions.preflight
 *   Result of the pre-flight probe, or `null` when it has not run. Conditions 3 and 4.
 * @returns {{ allowed: boolean, code: string, message: string }}
 */
export function evaluateDestructiveGuard({
  allowFlag,
  targetConnectionString,
  productionConnectionString,
  targetDatabase,
  targetIdentity = null,
  productionIdentity = null,
  preflight,
}) {
  const target = typeof targetConnectionString === 'string' ? targetConnectionString.trim() : ''
  const production =
    typeof productionConnectionString === 'string' ? productionConnectionString.trim() : ''

  if (target === '') {
    return refuse(
      GUARD.REFUSED_NO_TARGET,
      'No target connection string was supplied. Destructive fixtures run against ' +
        'TEST_DATABASE_URL and nothing else.',
    )
  }

  // Condition 1 — the opt-in flag.
  if (allowFlag !== ALLOW_FLAG_VALUE) {
    return refuse(
      GUARD.REFUSED_FLAG_NOT_SET,
      'ALLOW_DESTRUCTIVE_DB_TESTS is ' +
        `${describeValue(allowFlag)} and must be exactly "${ALLOW_FLAG_VALUE}". ` +
        'Set it in .env to opt in to destructive database tests.',
    )
  }

  // Condition 2 — the copy-paste protection.
  if (production !== '' && target === production) {
    return refuse(
      GUARD.REFUSED_TARGET_IS_PRODUCTION_URL,
      'REFUSING: the target connection string is identical to DATABASE_URL. ' +
        'TEST_DATABASE_URL looks like a copy-paste of the production URL. It must ' +
        'point at the jeevon_test database, which holds no real members.',
    )
  }

  if (
    typeof targetDatabase === 'string' &&
    targetDatabase.toLowerCase() === FORBIDDEN_DATABASE_NAME
  ) {
    return refuse(
      GUARD.REFUSED_TARGET_DATABASE_IS_POSTGRES,
      `REFUSING: the target database is named "${FORBIDDEN_DATABASE_NAME}", which is the ` +
        'production database that GoTrue and PostgREST serve. Destructive tests run ' +
        'against jeevon_test only.',
    )
  }

  if (typeof targetDatabase !== 'string' || targetDatabase.trim() === '') {
    return refuse(
      GUARD.REFUSED_TARGET_DATABASE_UNKNOWN,
      'REFUSING: the target connection string names no database, so the guard cannot ' +
        'prove it is not production. Append /jeevon_test to TEST_DATABASE_URL.',
    )
  }

  if (
    typeof targetIdentity === 'string' &&
    typeof productionIdentity === 'string' &&
    targetIdentity !== '' &&
    targetIdentity === productionIdentity
  ) {
    return refuse(
      GUARD.REFUSED_TARGET_IS_PRODUCTION_SERVER,
      'REFUSING: the target resolves to the same host, port and database as ' +
        `DATABASE_URL (${targetIdentity}). The two URLs are spelled differently but ` +
        'address the same physical database.',
    )
  }

  // Conditions 3 and 4 — the pre-flight evidence.
  if (!preflight) {
    return refuse(
      GUARD.REFUSED_PREFLIGHT_MISSING,
      'REFUSING: the pre-flight emptiness probe has not run, so there is no evidence ' +
        'the target holds no real data.',
    )
  }

  const tablesPresent = preflight.tablesPresent !== false

  if (!tablesPresent) {
    const missing = (preflight.missingTables ?? []).join(', ') || 'public.members, public.epins'
    return allow(
      GUARD.OK_SCHEMA_ABSENT,
      `Allowed: ${missing} ${
        (preflight.missingTables ?? []).length === 1 ? 'does' : 'do'
      } not exist on the target, so it is empty and safe. The Phase 1 migration has ` +
        'not been applied to this database yet.',
    )
  }

  const activatedMembers = preflight.activatedMembers
  const usedEpins = preflight.usedEpins

  if (!Number.isFinite(activatedMembers) || !Number.isFinite(usedEpins)) {
    return refuse(
      GUARD.REFUSED_PREFLIGHT_MISSING,
      'REFUSING: the pre-flight probe returned no counts, so there is no evidence the ' +
        'target holds no real data.',
    )
  }

  if (activatedMembers !== 0 || usedEpins !== 0) {
    return refuse(
      GUARD.REFUSED_TARGET_HOLDS_REAL_DATA,
      `REFUSING: the target holds ${activatedMembers} activated member(s) and ` +
        `${usedEpins} used E-PIN(s). Activated members and consumed E-PINs are real ` +
        'network data and are never recreatable. Truncating this database would destroy ' +
        'them, so the destructive fixtures will not run.',
    )
  }

  return allow(
    GUARD.OK,
    'Allowed: the target is not production, the opt-in flag is set, and the pre-flight ' +
      'probe found zero activated members and zero used E-PINs.',
  )
}

function allow(code, message) {
  return { allowed: true, code, message }
}

function refuse(code, message) {
  return { allowed: false, code, message }
}

function describeValue(value) {
  if (value === undefined) return 'unset'
  if (value === null) return 'null'
  return JSON.stringify(value)
}

/**
 * The pre-flight emptiness probe, as the two counts the guard needs.
 *
 * `to_regclass` returns null for a table that does not exist, which is how a
 * missing table is distinguished from an empty one without an exception.
 */
export const PREFLIGHT_SQL = `
select
  to_regclass('public.members') is not null as members_exists,
  to_regclass('public.epins')   is not null as epins_exists
`

export const PREFLIGHT_MEMBERS_SQL =
  'select count(*)::int as count from public.members where activated_pin is not null'

export const PREFLIGHT_EPINS_SQL =
  "select count(*)::int as count from public.epins where status = 'used'"

/**
 * Runs the pre-flight probe on an open client.
 *
 * Separated from `evaluateDestructiveGuard` so the decision stays pure and the
 * query stays the only part that needs a database.
 *
 * @param {{ query: (sql: string) => Promise<{ rows: any[] }> }} client
 * @returns {Promise<{ activatedMembers: number | null, usedEpins: number | null,
 *   tablesPresent: boolean, missingTables: string[] }>}
 */
export async function runPreflight(client) {
  const { rows } = await client.query(PREFLIGHT_SQL)
  const { members_exists: membersExists, epins_exists: epinsExists } = rows[0]

  const missingTables = []
  if (!membersExists) missingTables.push('public.members')
  if (!epinsExists) missingTables.push('public.epins')

  if (missingTables.length > 0) {
    return { activatedMembers: null, usedEpins: null, tablesPresent: false, missingTables }
  }

  const members = await client.query(PREFLIGHT_MEMBERS_SQL)
  const epins = await client.query(PREFLIGHT_EPINS_SQL)

  return {
    activatedMembers: Number(members.rows[0].count),
    usedEpins: Number(epins.rows[0].count),
    tablesPresent: true,
    missingTables: [],
  }
}
