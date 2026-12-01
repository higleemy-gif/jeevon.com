/**
 * The referral link — build it, and read it back.
 *
 * R2.5 and R19.7. A member's referral link carries their own Member ID on
 * `/register`, which pre-fills the Sponsor ID field and leaves it editable.
 * Nothing is stored and nothing is tracked: the link is a convenience, and every
 * value it carries is validated server-side exactly as a typed-in one would be.
 *
 * THREE PARAMETERS NOW, not one:
 *
 *   ?ref=JEE100002              who introduced the registrant. Pre-fills
 *                               Sponsor ID. Validated by `validate_sponsor`.
 *   &place=JEE100457            who the registrant should sit directly under.
 *                               Pre-fills Placement ID. Validated by
 *                               `validate_placement`, which refuses anything
 *                               outside the sponsor's own downline.
 *   &side=left                  which side of the placement member. Pre-selects
 *                               the Position radio.
 *
 * `place` AND `side` ARE A SUGGESTION, NOT AN INSTRUCTION, and the distinction is
 * the security of the whole feature. A link is a URL: anyone can edit one, so
 * neither parameter is trusted. They pre-fill three editable fields, and
 * `register_member` re-checks the confinement rule against the committed tree
 * before anything is written (JV103). A hand-crafted link naming a stranger's
 * Member ID as the placement gets a refusal, not a placement.
 *
 * A MALFORMED PARAMETER IS SILENTLY IGNORED, each one independently. `?ref=` is
 * good and `&place=` is junk -> the sponsor is pre-filled and the placement is
 * left blank. There is no error state for any of them, because a broken link is
 * not the visitor's mistake to fix and a red message about a query parameter
 * they cannot see is not something they can act on.
 *
 * Pure module: no I/O, no React. `window.location` is passed in rather than
 * read, so every function is testable and none of them can run only in a
 * browser.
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
 * The sponsor is the only required part. A placement and a side are added only
 * when BOTH are usable — see `appendPlacement` below for why they travel
 * together or not at all.
 *
 * @param {string} memberCode        The sponsor's Member ID, e.g. `JEE100002`.
 * @param {object} [options]
 * @param {string} [options.origin]  Absolute origin, e.g. `https://jeevon.shop`.
 *                                   Defaults to the current page's origin.
 * @param {string} [options.placement] Member ID of the intended placement.
 * @param {string} [options.side]      `'left'` or `'right'`.
 * @returns {string|null}            `null` when `memberCode` is not a Member ID,
 *                                   so a caller cannot render a link that cannot
 *                                   work.
 */
export function buildReferralLink(
  memberCode,
  { origin = globalThis.location?.origin, placement = null, side = null } = {},
) {
  const code = parseMemberCode(memberCode)
  if (!code) return null

  const params = new URLSearchParams({ [REFERRAL_PARAM]: code })

  const placementCode = parseMemberCode(placement)
  const leg = parseSide(side)

  // Both, or neither. A `place` with no `side` would pre-fill a Placement ID and
  // leave the required Position radio blank, which looks like a half-broken
  // form; a `side` with no `place` would pre-select a side of the SPONSOR, which
  // is a different placement from the one the link meant to describe.
  if (placementCode && leg) {
    params.set(PLACEMENT_PARAM, placementCode)
    params.set(SIDE_PARAM, leg)
  }

  const path = `${REGISTER_PATH}?${params.toString()}`

  // A relative path is the honest answer when there is no origin to be absolute
  // about — in a test, or during server-side rendering. It is still a usable
  // href; it is just not something a member can paste into WhatsApp.
  return origin ? new URL(path, origin).toString() : path
}

/**
 * Read every referral parameter out of a query string.
 *
 * Returns all three together because the registration form needs them together:
 * one `useEffect` pre-fills the whole sponsor-and-placement section, and a
 * caller that had to make three calls would be three chances to forget one.
 *
 * @param {string|URLSearchParams} search  `location.search`, or the params
 *                                         object React Router hands over.
 * @returns {{sponsor: string|null, placement: string|null, side: string|null}}
 *          Each key independently null when absent or malformed. Never throws.
 */
export function parseReferralParams(search) {
  if (!search) return { sponsor: null, placement: null, side: null }

  const params = typeof search === 'string' ? new URLSearchParams(search) : search

  const sponsor = parseMemberCode(params.get(REFERRAL_PARAM))
  const placement = parseMemberCode(params.get(PLACEMENT_PARAM))
  const side = parseSide(params.get(SIDE_PARAM))

  // A placement is meaningless without a sponsor to confine it to: the rule is
  // "inside THIS sponsor's downline", so with no sponsor there is nothing to
  // validate it against and `validate_placement` would be called with a null
  // first argument and answer zero rows. Dropped here rather than pre-filling a
  // field that is guaranteed to fail its check.
  if (!sponsor) return { sponsor: null, placement: null, side: null }

  // Same pairing rule as `buildReferralLink`, enforced on the way in as well as
  // on the way out, because the link may have been hand-edited in between.
  if (!placement || !side) return { sponsor, placement: null, side: null }

  return { sponsor, placement, side }
}

/**
 * Read just the sponsor out of a query string.
 *
 * Kept as its own export because that is what R2.5 is about and what every
 * caller before `place`/`side` existed was asking for.
 *
 * @param {string|URLSearchParams} search
 * @returns {string|null} An upper-case Member ID, or `null`.
 */
export function parseReferral(search) {
  return parseReferralParams(search).sponsor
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
 * Normalise and shape-check a side of the tree.
 *
 * Lower case, because `members_leg_values` stores `'left'` / `'right'` and
 * `register_member` lower-cases the payload value. Anything else is `null`.
 *
 * @param {unknown} value
 * @returns {'left'|'right'|null}
 */
export function parseSide(value) {
  if (value == null) return null

  const side = String(value).trim().toLowerCase()

  return LEGS.includes(side) ? side : null
}
