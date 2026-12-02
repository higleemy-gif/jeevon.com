/**
 * The referral link — build it, and read it back.
 *
 * A member's referral link carries their own Member ID on `/register`, which
 * pre-fills the Sponsor ID field and leaves it editable. Nothing is stored and
 * nothing is tracked: the link is a convenience, and the sponsor it names is
 * validated by `rpc('validate_sponsor')` exactly as a typed-in Member ID would
 * be.
 *
 * v2 adds two OPTIONAL parameters, so a member can hand somebody a link that
 * also fills in where in the team they should sit:
 *
 *   /register?ref=JEE100002                        sponsor only
 *   /register?ref=JEE100002&place=JEE100007&side=left
 *
 *   ref    the SPONSOR's Member ID
 *   place  the PLACEMENT member's Member ID — the immediate upline
 *   side   `left` or `right`, the position under that placement member
 *
 * EVERY PARAMETER IS A SUGGESTION. All three land in editable fields, all three
 * are re-validated server-side, and a parameter that is absent or misshapen is
 * treated as simply not supplied. There is no error state for a broken link: it
 * is not the visitor's mistake to fix, and refusing to render the form over a
 * bad query string would strand somebody who was sent one.
 *
 * `place` without `ref` is meaningless — a placement is only ever checked
 * against a sponsor — so it is dropped. `side` without `place` is NOT dropped:
 * it is the leg under the sponsor, which is exactly what it meant before this
 * change.
 *
 * Pure module: no I/O, no React. `window.location` is passed in rather than
 * read, so both functions are testable and neither can run only in a browser.
 */

import { LEGS, MEMBER_CODE_SHAPE } from './validate'

/** The query parameter names. One spelling each, in one place. */
export const REFERRAL_PARAM = 'ref'
export const PLACEMENT_PARAM = 'place'
export const SIDE_PARAM = 'side'

/** The path a referral link points at. */
export const REGISTER_PATH = '/register'

/**
 * Build the absolute referral link for a Member ID.
 *
 * @param {string} memberCode        The sponsor's Member ID, e.g. `JEE100002`.
 * @param {object} [options]
 * @param {string} [options.origin]  Absolute origin. Defaults to the current
 *                                   page's origin.
 * @param {string} [options.place]   The placement member's Member ID. Omitted
 *                                   when it is not a Member ID.
 * @param {string} [options.side]    `left` or `right`. Omitted when it is
 *                                   neither.
 * @returns {string|null}            `null` when `memberCode` is not a Member
 *                                   ID, so a caller cannot render a link that
 *                                   cannot work.
 */
export function buildReferralLink(
  memberCode,
  { origin = globalThis.location?.origin, place, side } = {},
) {
  const code = parseMemberCode(memberCode)
  if (!code) return null

  const params = new URLSearchParams({ [REFERRAL_PARAM]: code })

  const placementCode = parseMemberCode(place)
  if (placementCode) params.set(PLACEMENT_PARAM, placementCode)

  const leg = parseSide(side)
  if (leg) params.set(SIDE_PARAM, leg)

  const path = `${REGISTER_PATH}?${params.toString()}`

  // A relative path is the honest answer when there is no origin to be absolute
  // about — in a test, or during server-side rendering. It is still a usable
  // href; it is just not something a member can paste into WhatsApp.
  return origin ? new URL(path, origin).toString() : path
}

/**
 * Read the referral parameters out of a query string.
 *
 * @param {string|URLSearchParams} search  `location.search`, or the params
 *                                         object React Router hands over.
 * @returns {{ ref: string|null, place: string|null, side: string|null }}
 *          Always an object, so a caller can destructure without a null check.
 *          `place` is null unless `ref` is also valid.
 */
export function parseReferralParams(search) {
  const empty = { ref: null, place: null, side: null }
  if (!search) return empty

  const params = typeof search === 'string' ? new URLSearchParams(search) : search

  const ref = parseMemberCode(params.get(REFERRAL_PARAM))
  const side = parseSide(params.get(SIDE_PARAM))

  // A placement is only ever meaningful relative to a sponsor, so it is dropped
  // when there is no usable `ref`. The side is kept either way: without a
  // placement it is the leg under the sponsor.
  const place = ref ? parseMemberCode(params.get(PLACEMENT_PARAM)) : null

  return { ref, place, side }
}

/**
 * Just the sponsor code, for callers that want only that.
 *
 * Kept as its own export because every call site that existed before `place`
 * and `side` did wants exactly this and nothing more.
 *
 * @param {string|URLSearchParams} search
 * @returns {string|null}
 */
export function parseReferral(search) {
  return parseReferralParams(search).ref
}

/**
 * Normalise and shape-check a Member ID.
 *
 * Accepts lower case because a Member ID copied out of running prose often
 * arrives that way, and the server upper-cases its argument anyway.
 *
 * @param {unknown} value
 * @returns {string|null} Upper-case `JEE######`, or `null`.
 */
export function parseMemberCode(value) {
  if (value == null) return null

  const code = String(value).trim().toUpperCase()

  return MEMBER_CODE_SHAPE.test(code) ? code : null
}

/**
 * Normalise and check a side.
 *
 * @param {unknown} value
 * @returns {'left'|'right'|null}
 */
export function parseSide(value) {
  if (value == null) return null

  const side = String(value).trim().toLowerCase()

  return LEGS.includes(side) ? side : null
}
