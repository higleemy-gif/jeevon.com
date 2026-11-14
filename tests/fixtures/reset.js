/**
 * The truncate reset. Destructive, `jeevon_test` only.
 *
 * Every function here goes through `assertDestructiveTargetSafe()` first, so the
 * four guard conditions are re-checked before each statement. The verdict is
 * cached per pool, so the repeat cost is a function call, not a query.
 *
 * `tests/fixtures/sessions.js` — the production, HTTP-API half of the suite —
 * does not import this module and defines no truncate of its own.
 */

import { assertDestructiveTargetSafe, withDestructiveClient } from './db.js'

/**
 * Dependency order matters: `members.auth_user_id` is ON DELETE RESTRICT, so
 * `auth.users` cannot be truncated on its own. One statement with CASCADE over
 * the whole list is the only form that works.
 *
 * `public.products` and `public.orders` are absent on purpose. The storefront's
 * tables are never touched by this suite, which is the same discipline that makes
 * R3.12 true of the migration. A unit test asserts their absence, because a
 * future edit adding them is exactly the mistake worth catching.
 */
export const RESET_TABLES = Object.freeze([
  'public.members',
  'public.epins',
  'public.pin_history',
  'public.pin_requests',
  'public.wallet_transactions',
  'public.member_lookup_log',
  'auth.users',
])

/** Tables that must never appear in `RESET_TABLES`. */
export const PROTECTED_TABLES = Object.freeze(['public.products', 'public.orders'])

/** The truncate statement, built from the list so the two cannot drift. */
export const RESET_SQL = `truncate ${RESET_TABLES.join(', ')} cascade`

/**
 * Pure: the storefront tables are not in the reset list.
 *
 * @param {readonly string[]} [tables]
 * @returns {string[]} offending entries, empty when the list is clean
 */
export function protectedTablesInList(tables = RESET_TABLES) {
  const normalised = tables.map((table) => table.trim().toLowerCase())
  return PROTECTED_TABLES.filter((protectedTable) => {
    const bare = protectedTable.replace(/^public\./, '')
    return normalised.includes(protectedTable) || normalised.includes(bare)
  })
}

/** Thrown when the reset list has drifted into storefront territory. */
export class ResetListError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ResetListError'
    this.code = 'RESET_LIST_INVALID'
  }
}

function assertResetListClean() {
  const offenders = protectedTablesInList()
  if (offenders.length > 0) {
    throw new ResetListError(
      `RESET_TABLES must never include the storefront tables, found: ${offenders.join(', ')}.`,
    )
  }
}

/**
 * Truncates the Phase 1 tables plus `auth.users`.
 *
 * @param {{ envPath?: string }} [options]
 * @returns {Promise<{ tables: readonly string[], sql: string }>}
 */
export async function resetDatabase({ envPath } = {}) {
  assertResetListClean()
  await assertDestructiveTargetSafe({ envPath })

  await withDestructiveClient(
    async (client) => {
      await client.query(RESET_SQL)
    },
    { envPath, destructive: false },
  )

  return { tables: RESET_TABLES, sql: RESET_SQL }
}

/**
 * `beforeEach`/`beforeAll` helper: `beforeAll(resetHook())`.
 *
 * @param {{ envPath?: string }} [options]
 * @returns {() => Promise<void>}
 */
export function resetHook(options = {}) {
  return async () => {
    await resetDatabase(options)
  }
}
