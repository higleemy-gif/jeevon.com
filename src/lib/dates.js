/**
 * Date display, in one place.
 *
 * `src/lib/format.js` is deliberately left untouched — it belongs to the
 * landing page and the storefront's price formatting, and R2.2 freezes that
 * page's rendered output. Dates are a dashboard concern, so they get their own
 * module rather than growing the one the storefront imports.
 *
 * The locale follows the same `VITE_LOCALE` the price formatter reads, so a
 * member sees one convention across the whole application.
 *
 * Pure module: no I/O, no React. Every function takes the value to format and
 * returns a string, and none of them throws on rubbish input — a dashboard that
 * crashes because one row has a malformed timestamp is worse than one that
 * prints an em dash.
 */

const LOCALE = import.meta.env.VITE_LOCALE?.trim() || 'en-IN'

/** What an absent or unparseable date renders as. */
export const DATE_PLACEHOLDER = '—'

/**
 * Parse anything Supabase can hand back into a `Date`, or `null`.
 *
 * PostgREST returns `timestamptz` as an ISO 8601 string and `date` as
 * `YYYY-MM-DD`. The second form is parsed as UTC midnight by `new Date`, which
 * is why a plain date is formatted in UTC below: formatting it locally would
 * show the previous day for anybody west of Greenwich.
 */
function parse(value) {
  if (value == null || value === '') return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

/** `true` when the value is a bare `YYYY-MM-DD` with no time part. */
function isPlainDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
}

/**
 * A join date, an expiry date, a date of birth: `15 Jun 2026`.
 *
 * @param {string|Date|null|undefined} value
 * @returns {string}
 */
export function formatDate(value) {
  const date = parse(value)
  if (!date) return DATE_PLACEHOLDER

  return new Intl.DateTimeFormat(LOCALE, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: isPlainDate(value) ? 'UTC' : undefined,
  }).format(date)
}

/**
 * An activation timestamp or a transfer time: `15 Jun 2026, 3:30 pm`.
 *
 * Used where the time of day carries meaning — an activation, a PIN history
 * event, a request being handled — and nowhere else.
 *
 * @param {string|Date|null|undefined} value
 * @returns {string}
 */
export function formatDateTime(value) {
  const date = parse(value)
  if (!date) return DATE_PLACEHOLDER

  return new Intl.DateTimeFormat(LOCALE, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date)
}

/**
 * `YYYY-MM-DD` for a date input's `value`, in local calendar terms.
 *
 * @param {string|Date|null|undefined} value
 * @returns {string} Empty string when there is nothing to show, because an
 *                   `<input type="date">` with `value={undefined}` is
 *                   uncontrolled and React complains about it.
 */
export function toDateInputValue(value) {
  if (isPlainDate(value)) return value

  const date = parse(value)
  if (!date) return ''

  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')

  return `${year}-${month}-${day}`
}

/** `true` when a `YYYY-MM-DD` expiry date is earlier than today. */
export function isExpired(expiryDate, today = new Date()) {
  const date = parse(expiryDate)
  if (!date) return false

  return toDateInputValue(date) < toDateInputValue(today)
}
