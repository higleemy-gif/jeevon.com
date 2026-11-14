/**
 * The `?ref=` referral link — build it, and read it back.
 *
 * R2.5 and R19.7. A member's referral link is their own Member ID carried in a
 * query parameter on `/register`, which pre-fills the Sponsor ID field and
 * leaves it editable. Nothing is stored and nothing is tracked: the link is a
 * convenience, and the sponsor it names is validated by
 * `rpc('validate_sponsor')` exactly as a typed-in Member ID would be.
 *
 * Pure module: no I/O, no React. `window.location` is passed in rather than
 * read, so both functions are testable and neither can run only in a browser.
 */

import { MEMBER_CODE_SHAPE } from './validate'

/** The query parameter name. One spelling, in one place. */
export const REFERRAL_PARAM = 'ref'

/** The path a referral link points at. */
export const REGISTER_PATH = '/register'

/**
 * Build the absolute referral link for a Member ID.
 *
 * @param {string} memberCode  e.g. `JEE100002`.
 * @param {string} [origin]    Absolute origin, e.g. `https://jeevon.in`.
 *                             Defaults to the current page's origin.
 * @returns {string|null}      `null` when `memberCode` is not a Member ID, so a
 *                             caller cannot render a link that cannot work.
 */
export function buildReferralLink(memberCode, origin = globalThis.location?.origin) {
  const code = parseMemberCode(memberCode)
  if (!code) return null

  const path = `${REGISTER_PATH}?${REFERRAL_PARAM}=${code}`

  // A relative path is the honest answer when there is no origin to be absolute
  // about — in a test, or during server-side rendering. It is still a usable
  // href; it is just not something a member can paste into WhatsApp.
  return origin ? new URL(path, origin).toString() : path
}

/**
 * Read a referral code out of a query string.
 *
 * R2.5: the value counts only when it matches `JEE` followed by exactly six
 * digits. Anything else — absent, empty, misspelt, an injection attempt — is
 * treated as no referral at all, which leaves the Sponsor ID field empty and
 * shows no sponsor name. There is no error state: a bad referral link is not
 * the visitor's mistake to fix.
 *
 * Accepts lower case because a Member ID copied out of running prose often
 * arrives that way, and `validate_sponsor` upper-cases its argument anyway.
 *
 * @param {string|URLSearchParams} search  `location.search`, or the params
 *                                         object React Router hands over.
 * @returns {string|null}                  An upper-case Member ID, or `null`.
 */
export function parseReferral(search) {
  if (!search) return null

  const params =
    typeof search === 'string' ? new URLSearchParams(search) : search

  return parseMemberCode(params.get(REFERRAL_PARAM))
}

/**
 * Normalise and shape-check a Member ID.
 *
 * @param {unknown} value
 * @returns {string|null} Upper-case `JEE######`, or `null`.
 */
export function parseMemberCode(value) {
  if (value == null) return null

  const code = String(value).trim().toUpperCase()

  return MEMBER_CODE_SHAPE.test(code) ? code : null
}
