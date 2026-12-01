/**
 * `src/lib/referral.js` — building and reading the three-parameter referral link.
 *
 * `?ref=` names the sponsor, `&place=` the intended placement member, and
 * `&side=` which side of them. The rule that shapes most of this file: a LINK IS
 * A URL, so none of the three is trusted. They pre-fill three editable fields,
 * and `register_member` re-checks the confinement rule against the committed
 * tree before anything is written. A hand-crafted link naming a stranger's
 * Member ID gets a refusal, not a placement.
 *
 * The other rule worth stating: a malformed parameter is SILENTLY IGNORED, each
 * one independently. There is no error state for a broken link, because it is
 * not the visitor's mistake to fix and a red message about a query parameter
 * they cannot see is not something they can act on.
 *
 * `origin` is always passed in rather than read off `window`, so every case here
 * is deterministic and none of them needs a browser.
 */

import { describe, expect, it } from 'vitest'

import {
  PLACEMENT_PARAM,
  REFERRAL_PARAM,
  REGISTER_PATH,
  SIDE_PARAM,
  buildReferralLink,
  parseMemberCode,
  parseReferral,
  parseReferralParams,
  parseSide,
} from '../../src/lib/referral.js'

const ORIGIN = 'https://jeevon.shop'

/** The query string of a built link, so assertions do not depend on key order. */
function paramsOf(link) {
  return new URL(link).searchParams
}

describe('buildReferralLink', () => {
  it('builds a sponsor-only link by default', () => {
    const link = buildReferralLink('JEE100002', { origin: ORIGIN })

    expect(link).toBe(`${ORIGIN}${REGISTER_PATH}?${REFERRAL_PARAM}=JEE100002`)
    expect(paramsOf(link).get(PLACEMENT_PARAM)).toBeNull()
    expect(paramsOf(link).get(SIDE_PARAM)).toBeNull()
  })

  it('adds the placement and the side when both are usable', () => {
    const link = buildReferralLink('JEE100002', {
      origin: ORIGIN,
      placement: 'JEE100457',
      side: 'right',
    })

    const params = paramsOf(link)
    expect(params.get(REFERRAL_PARAM)).toBe('JEE100002')
    expect(params.get(PLACEMENT_PARAM)).toBe('JEE100457')
    expect(params.get(SIDE_PARAM)).toBe('right')
  })

  it('normalises a lower-case code and a lower-case side', () => {
    const params = paramsOf(
      buildReferralLink('jee100002', { origin: ORIGIN, placement: ' jee100457 ', side: 'LEFT' }),
    )

    expect(params.get(REFERRAL_PARAM)).toBe('JEE100002')
    expect(params.get(PLACEMENT_PARAM)).toBe('JEE100457')
    expect(params.get(SIDE_PARAM)).toBe('left')
  })

  it('emits the placement and the side together, or neither', () => {
    // A `place` with no `side` would pre-fill a Placement ID and leave the
    // required Position radio blank, which reads as a half-broken form. A `side`
    // with no `place` would pre-select a side of the SPONSOR, which is a
    // different placement from the one the link meant to describe.
    const noSide = paramsOf(buildReferralLink('JEE100002', { origin: ORIGIN, placement: 'JEE100457' }))
    expect(noSide.has(PLACEMENT_PARAM)).toBe(false)
    expect(noSide.has(SIDE_PARAM)).toBe(false)

    const noPlace = paramsOf(buildReferralLink('JEE100002', { origin: ORIGIN, side: 'left' }))
    expect(noPlace.has(PLACEMENT_PARAM)).toBe(false)
    expect(noPlace.has(SIDE_PARAM)).toBe(false)
  })

  it('drops a malformed placement or side rather than emitting it', () => {
    for (const bad of [{ placement: 'NOTACODE', side: 'left' }, { placement: 'JEE100457', side: 'up' }]) {
      const params = paramsOf(buildReferralLink('JEE100002', { origin: ORIGIN, ...bad }))
      expect(params.get(REFERRAL_PARAM)).toBe('JEE100002')
      expect(params.has(PLACEMENT_PARAM)).toBe(false)
      expect(params.has(SIDE_PARAM)).toBe(false)
    }
  })

  it('returns null when the sponsor code is not a Member ID', () => {
    // So a caller cannot render a link that cannot work.
    for (const bad of [null, undefined, '', 'NOTACODE', 'JEE1234']) {
      expect(buildReferralLink(bad, { origin: ORIGIN })).toBeNull()
    }
  })

  it('falls back to a relative path when there is no origin', () => {
    // The honest answer in a test or during server-side rendering. Still a
    // usable href; just not something a member can paste into WhatsApp.
    expect(buildReferralLink('JEE100002', { origin: undefined })).toBe(
      `${REGISTER_PATH}?${REFERRAL_PARAM}=JEE100002`,
    )
  })

  it('keeps working for the single-argument call every existing caller makes', () => {
    // `Overview.jsx` and `TreeView.jsx` both called `buildReferralLink(code)`
    // before the placement parameters existed, and must keep working unchanged.
    expect(buildReferralLink('JEE100002')).toContain(`${REFERRAL_PARAM}=JEE100002`)
  })
})

describe('parseReferralParams', () => {
  it('reads all three back out of a query string', () => {
    expect(parseReferralParams('?ref=JEE100002&place=JEE100457&side=right')).toEqual({
      sponsor: 'JEE100002',
      placement: 'JEE100457',
      side: 'right',
    })
  })

  it('accepts a URLSearchParams, which is what React Router hands over', () => {
    const params = new URLSearchParams('ref=jee100002&place=jee100457&side=LEFT')

    expect(parseReferralParams(params)).toEqual({
      sponsor: 'JEE100002',
      placement: 'JEE100457',
      side: 'left',
    })
  })

  it('round-trips whatever buildReferralLink produced', () => {
    const link = buildReferralLink('JEE100002', {
      origin: ORIGIN,
      placement: 'JEE100457',
      side: 'left',
    })

    expect(parseReferralParams(new URL(link).search)).toEqual({
      sponsor: 'JEE100002',
      placement: 'JEE100457',
      side: 'left',
    })
  })

  it('returns three nulls for an absent or empty query string', () => {
    const empty = { sponsor: null, placement: null, side: null }

    expect(parseReferralParams('')).toEqual(empty)
    expect(parseReferralParams(null)).toEqual(empty)
    expect(parseReferralParams(undefined)).toEqual(empty)
    expect(parseReferralParams('?foo=bar')).toEqual(empty)
  })

  it('drops everything when the sponsor is missing or malformed', () => {
    // A placement is meaningless without a sponsor to confine it to: the rule is
    // "inside THIS sponsor's downline", so with no sponsor there is nothing to
    // validate it against and `validate_placement` would answer zero rows.
    expect(parseReferralParams('?place=JEE100457&side=left')).toEqual({
      sponsor: null,
      placement: null,
      side: null,
    })
    expect(parseReferralParams('?ref=NOTACODE&place=JEE100457&side=left')).toEqual({
      sponsor: null,
      placement: null,
      side: null,
    })
  })

  it('keeps a good sponsor when the placement half is unusable', () => {
    // Each parameter is judged independently, so one broken value does not cost
    // the visitor the one that worked.
    for (const query of [
      '?ref=JEE100002&place=JEE100457',
      '?ref=JEE100002&side=left',
      '?ref=JEE100002&place=NOTACODE&side=left',
      '?ref=JEE100002&place=JEE100457&side=sideways',
    ]) {
      expect(parseReferralParams(query), query).toEqual({
        sponsor: 'JEE100002',
        placement: null,
        side: null,
      })
    }
  })

  it('ignores an injection attempt in any of the three', () => {
    const params = parseReferralParams(
      "?ref=JEE100002&place=' or 1=1 --&side=<script>alert(1)</script>",
    )

    expect(params).toEqual({ sponsor: 'JEE100002', placement: null, side: null })
  })
})

describe('parseReferral', () => {
  it('returns just the sponsor, which is what R2.5 is about', () => {
    expect(parseReferral('?ref=JEE100002&place=JEE100457&side=left')).toBe('JEE100002')
    expect(parseReferral('?ref=NOTACODE')).toBeNull()
    expect(parseReferral('')).toBeNull()
  })
})

describe('parseMemberCode and parseSide', () => {
  it('normalises a Member ID, or answers null', () => {
    expect(parseMemberCode(' jee100002 ')).toBe('JEE100002')
    expect(parseMemberCode('JEE100002')).toBe('JEE100002')

    for (const bad of [null, undefined, '', 'JEE10000', 'JEE1000021', 'ABC100002', 'JEE10000X']) {
      expect(parseMemberCode(bad), String(bad)).toBeNull()
    }
  })

  it('normalises a side to the database’s own spelling, or answers null', () => {
    expect(parseSide('LEFT')).toBe('left')
    expect(parseSide(' Right ')).toBe('right')

    for (const bad of [null, undefined, '', 'up', 'l', 'leftish', '0']) {
      expect(parseSide(bad), String(bad)).toBeNull()
    }
  })
})
