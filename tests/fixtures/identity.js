/**
 * Run-scoped test identities.
 *
 * The non-destructive suite runs against the PRODUCTION Supabase, because
 * self-hosted GoTrue and PostgREST are wired to the `postgres` database and
 * physically cannot reach `jeevon_test`. That means every row those tests create
 * sits next to real data, so each one has to be identifiable and deletable by id
 * afterwards.
 *
 * Two rules make that safe:
 *
 *   - Every address ends in `.invalid`. RFC 2606 reserves that TLD, so the
 *     address can never resolve and a stray signup confirmation can never reach
 *     a real person.
 *   - Every address carries the run id, so a leftover row from a crashed run is
 *     recognisable as test residue rather than guesswork.
 *
 * Pure module: no I/O, no database, no `process.env`.
 */

/** RFC 2606 reserved TLD. Never deliverable. */
export const TEST_EMAIL_DOMAIN = 'example.invalid'

/** Prefix that marks an address as test residue. */
export const TEST_EMAIL_PREFIX = '__test_'

/** Run ids are lowercase base36 so `__test_<runid>__` parses unambiguously. */
const RUN_ID_PATTERN = '[0-9a-z]+'

/** `__test_<runid>__<n>@example.invalid` */
export const TEST_EMAIL_REGEX = new RegExp(
  `^${TEST_EMAIL_PREFIX}(${RUN_ID_PATTERN})__(\\d+)@${TEST_EMAIL_DOMAIN.replace('.', '\\.')}$`,
)

/**
 * A per-process run id: millisecond timestamp in base36 plus a random suffix.
 *
 * The timestamp makes residue sortable by age; the suffix keeps two runs started
 * in the same millisecond apart.
 *
 * @param {() => number} [now]
 * @param {() => number} [random]
 * @returns {string}
 */
export function createRunId(now = Date.now, random = Math.random) {
  const stamp = now().toString(36)
  const suffix = Math.floor(random() * 36 ** 4)
    .toString(36)
    .padStart(4, '0')
  return `${stamp}${suffix}`
}

/**
 * Builds the email for the nth member of a run.
 *
 * @param {string} runId
 * @param {number} n  1-based counter within the run
 * @returns {string}
 */
export function testEmail(runId, n) {
  if (typeof runId !== 'string' || !new RegExp(`^${RUN_ID_PATTERN}$`).test(runId)) {
    throw new TypeError(
      `Invalid run id ${JSON.stringify(runId)}: expected lowercase base36 from createRunId().`,
    )
  }
  if (!Number.isInteger(n) || n < 0) {
    throw new TypeError(`Invalid member counter ${JSON.stringify(n)}: expected a non-negative integer.`)
  }
  return `${TEST_EMAIL_PREFIX}${runId}__${n}@${TEST_EMAIL_DOMAIN}`
}

/**
 * True when an address was minted by `testEmail`.
 *
 * Used as the last line of defence in `cleanup()`: a recorded row whose email
 * does not match is never deleted.
 *
 * @param {unknown} email
 * @returns {boolean}
 */
export function isTestEmail(email) {
  return typeof email === 'string' && TEST_EMAIL_REGEX.test(email)
}

/**
 * Splits a test address back into its parts, or returns null.
 *
 * @param {unknown} email
 * @returns {{ runId: string, index: number } | null}
 */
export function parseTestEmail(email) {
  if (typeof email !== 'string') return null
  const match = TEST_EMAIL_REGEX.exec(email)
  return match ? { runId: match[1], index: Number(match[2]) } : null
}

/**
 * True when the address belongs to this specific run.
 *
 * @param {unknown} email
 * @param {string} runId
 * @returns {boolean}
 */
export function belongsToRun(email, runId) {
  const parsed = parseTestEmail(email)
  return parsed !== null && parsed.runId === runId
}

/**
 * A sequential email minter for one run.
 *
 * @param {string} runId
 * @returns {{ runId: string, next: () => string, count: () => number }}
 */
export function createEmailMinter(runId) {
  let issued = 0
  return {
    runId,
    next() {
      issued += 1
      return testEmail(runId, issued)
    },
    count() {
      return issued
    },
  }
}
