/**
 * The v2 registration rules, and the referral link that feeds them.
 *
 * Two modules, one file, because they are two halves of the same journey: a
 * member builds a link with `buildReferralLink`, somebody opens it,
 * `parseReferralParams` reads it back, and `validateRegistration` judges what
 * they then type. A round-trip bug lives in the seam between them, so the seam
 * is tested here rather than in two files that each pass alone.
 *
 * WHAT IS WORTH ASSERTING. Not every message — those are prose and will be
 * reworded. What matters is the RULES, and specifically the ones that are new or
 * that changed, because a rule that silently stops firing is indistinguishable
 * from a rule that was never there:
 *
 *   * the three fields the form stopped collecting are genuinely gone, and the
 *     one that became required is genuinely required;
 *   * a blank Placement ID is NOT an error — it is the common case;
 *   * the confirmation fields catch a mismatch, and only demand an answer when
 *     there is something to confirm;
 *   * both declarations are required;
 *   * the payload omits the passwords, the email and the confirmations, and
 *     collapses the two checkboxes into the one key the database records.
 *
 * Pure modules, so this is a plain unit test: no DOM, no network, no clock
 * except the one injected.
 */

import { describe, expect, it } from 'vitest'

import {
  CHECKBOX_FIELDS,
  EMPTY_REGISTRATION,
  REGISTRATION_FIELDS,
  REQUIRED_FIELDS,
  STATES,
  buildRegistrationPayload,
  latestAdultDob,
  normalise,
  validateRegistration,
} from '../../src/lib/validate'
import {
  buildReferralLink,
  parseMemberCode,
  parseReferral,
  parseReferralParams,
  parseSide,
} from '../../src/lib/referral'

/** A complete, valid form. Each test spoils exactly one thing. */
function validForm(overrides = {}) {
  return {
    ...EMPTY_REGISTRATION,
    sponsor_code: 'JEE100001',
    intended_leg: 'left',
    full_name: 'Ananya Sharma',
    father_name: 'Rajesh Sharma',
    mobile: '9876543210',
    email: 'ananya@example.test',
    password: 'correct horse',
    password_confirm: 'correct horse',
    declaration_terms: true,
    declaration_sponsor: true,
    ...overrides,
  }
}

describe('the v2 field set', () => {
  it('no longer collects mother’s name, marital status or occupation', () => {
    // The COLUMNS still exist and `register_member` still reads them — this is
    // about what the form asks for. Asserted rather than left implicit, because
    // "we removed the field" and "the field fell out of the list by accident"
    // look the same in a diff.
    for (const gone of ['mother_name', 'marital_status', 'occupation']) {
      expect(REGISTRATION_FIELDS).not.toContain(gone)
    }
  })

  it('collects the five fields v2 added', () => {
    for (const added of [
      'placement_code',
      'bank_account_holder',
      'bank_account_confirm',
      'password_confirm',
    ]) {
      expect(REGISTRATION_FIELDS).toContain(added)
    }
    expect(CHECKBOX_FIELDS).toEqual(['declaration_terms', 'declaration_sponsor'])
  })

  it('requires the father’s or spouse’s name, and does not require the placement', () => {
    expect(REQUIRED_FIELDS).toContain('father_name')
    // Blank means "under my sponsor", which is the database's own default. A
    // required Placement ID would force every applicant to look up a Member ID
    // they usually have no reason to know.
    expect(REQUIRED_FIELDS).not.toContain('placement_code')
  })

  it('starts the checkboxes false and every other field empty', () => {
    expect(EMPTY_REGISTRATION.declaration_terms).toBe(false)
    expect(EMPTY_REGISTRATION.declaration_sponsor).toBe(false)
    expect(EMPTY_REGISTRATION.sponsor_code).toBe('')
    // Every field present, so no input is ever uncontrolled.
    expect(Object.keys(EMPTY_REGISTRATION).sort()).toEqual([...REGISTRATION_FIELDS].sort())
  })
})

describe('validateRegistration', () => {
  it('accepts a complete form', () => {
    expect(validateRegistration(validForm())).toEqual({})
  })

  /* ---- sponsor, placement, position ----------------------------------- */

  it('insists on a well-shaped Sponsor ID', () => {
    expect(validateRegistration(validForm({ sponsor_code: '' })).sponsor_code).toBeTruthy()
    expect(validateRegistration(validForm({ sponsor_code: 'NOPE' })).sponsor_code).toBeTruthy()
    // Lower case is accepted: `normalise` upper-cases it, which is what the
    // database stores, so rejecting it would refuse a value that works.
    expect(validateRegistration(validForm({ sponsor_code: 'jee100001' })).sponsor_code)
      .toBeUndefined()
  })

  it('treats a blank Placement ID as valid, and a malformed one as not', () => {
    expect(validateRegistration(validForm({ placement_code: '' })).placement_code).toBeUndefined()
    expect(validateRegistration(validForm({ placement_code: 'JEE12' })).placement_code).toBeTruthy()
    expect(validateRegistration(validForm({ placement_code: 'JEE100007' })).placement_code)
      .toBeUndefined()
  })

  it('accepts the sponsor named explicitly as the placement', () => {
    // Naming your own sponsor is the same as leaving it blank, and the database
    // accepts it, so the form must not invent a rule the server does not have.
    const errors = validateRegistration(
      validForm({ sponsor_code: 'JEE100001', placement_code: 'JEE100001' }),
    )
    expect(errors.placement_code).toBeUndefined()
  })

  it('requires a position', () => {
    expect(validateRegistration(validForm({ intended_leg: '' })).intended_leg).toBeTruthy()
    expect(validateRegistration(validForm({ intended_leg: 'sideways' })).intended_leg).toBeTruthy()
    expect(validateRegistration(validForm({ intended_leg: 'right' })).intended_leg).toBeUndefined()
  })

  /* ---- the newly required name ---------------------------------------- */

  it('requires the father’s or spouse’s name', () => {
    expect(validateRegistration(validForm({ father_name: '' })).father_name).toBeTruthy()
    expect(validateRegistration(validForm({ father_name: 'R' })).father_name).toBeTruthy()
  })

  /* ---- mobile and state ------------------------------------------------ */

  it('wants exactly ten mobile digits, however they were typed', () => {
    expect(validateRegistration(validForm({ mobile: '98765 43210' })).mobile).toBeUndefined()
    expect(validateRegistration(validForm({ mobile: '+91 98765 43210' })).mobile).toBeTruthy()
    expect(validateRegistration(validForm({ mobile: '987654321' })).mobile).toBeTruthy()
    expect(validateRegistration(validForm({ mobile: '' })).mobile).toBeTruthy()
  })

  it('accepts a state from the list and refuses one that is not', () => {
    expect(validateRegistration(validForm({ state: 'Odisha' })).state).toBeUndefined()
    expect(validateRegistration(validForm({ state: 'Orissa' })).state).toBeTruthy()
    // Optional, so blank is fine.
    expect(validateRegistration(validForm({ state: '' })).state).toBeUndefined()
    expect(STATES).toContain('Odisha')
  })

  /* ---- the confirmations ---------------------------------------------- */

  it('catches a mistyped password confirmation', () => {
    expect(
      validateRegistration(validForm({ password_confirm: 'correct hose' })).password_confirm,
    ).toBeTruthy()
    expect(validateRegistration(validForm({ password_confirm: '' })).password_confirm).toBeTruthy()
  })

  it('only asks for the account number twice once one has been entered', () => {
    // The whole bank block is optional, so demanding a confirmation of a field
    // somebody left blank is nonsense.
    expect(validateRegistration(validForm()).bank_account_confirm).toBeUndefined()

    const mismatch = validateRegistration(
      validForm({ bank_account: '001122334455', bank_account_confirm: '001122334456' }),
    )
    expect(mismatch.bank_account_confirm).toBeTruthy()

    const missing = validateRegistration(validForm({ bank_account: '001122334455' }))
    expect(missing.bank_account_confirm).toBeTruthy()

    const matched = validateRegistration(
      validForm({ bank_account: '001122334455', bank_account_confirm: '001122334455' }),
    )
    expect(matched.bank_account_confirm).toBeUndefined()
  })

  /* ---- the declarations ----------------------------------------------- */

  it('requires both declarations', () => {
    expect(validateRegistration(validForm({ declaration_terms: false })).declaration_terms)
      .toBeTruthy()
    expect(validateRegistration(validForm({ declaration_sponsor: false })).declaration_sponsor)
      .toBeTruthy()

    const neither = validateRegistration(
      validForm({ declaration_terms: false, declaration_sponsor: false }),
    )
    expect(Object.keys(neither).sort()).toEqual(['declaration_sponsor', 'declaration_terms'])
  })

  /* ---- the 18-year rule, with an injected clock ----------------------- */

  it('refuses a date of birth under eighteen', () => {
    const today = new Date('2026-12-03T00:00:00Z')

    expect(validateRegistration(validForm({ dob: '2008-12-03' }), { today }).dob).toBeUndefined()
    expect(validateRegistration(validForm({ dob: '2008-12-04' }), { today }).dob).toBeTruthy()
    expect(latestAdultDob(today)).toBe('2008-12-03')
  })
})

describe('buildRegistrationPayload', () => {
  it('omits the secrets, the email and the confirmations', () => {
    const payload = buildRegistrationPayload(
      validForm({ bank_account: '001122334455', bank_account_confirm: '001122334455' }),
      { termsVersion: '2026-12-03' },
    )

    // The password would otherwise sit in `raw_user_meta_data` — a readable
    // column — forever. The email comes from the auth user, not the payload.
    // The confirmations exist only to catch a typo.
    for (const absent of [
      'password',
      'password_confirm',
      'email',
      'bank_account_confirm',
      'declaration_terms',
      'declaration_sponsor',
    ]) {
      expect(payload).not.toHaveProperty(absent)
    }
  })

  it('collapses the two checkboxes into the one key the database records', () => {
    const accepted = buildRegistrationPayload(validForm(), { termsVersion: '2026-12-03' })
    expect(accepted.declarations_accepted).toBe('true')
    expect(accepted.terms_version).toBe('2026-12-03')

    // One unticked is not a partial acceptance: the database stores a single
    // timestamp for the pair, so there is nothing for "half accepted" to mean.
    const partial = buildRegistrationPayload(
      validForm({ declaration_sponsor: false }),
      { termsVersion: '2026-12-03' },
    )
    expect(partial).not.toHaveProperty('declarations_accepted')
    expect(partial).not.toHaveProperty('terms_version')
  })

  it('sends normalised values and omits empty optionals', () => {
    const payload = buildRegistrationPayload(
      validForm({
        sponsor_code: 'jee100001',
        placement_code: ' jee100007 ',
        pan: ' abcde1234f ',
        mobile: '98765 43210',
        city: '',
      }),
    )

    expect(payload.sponsor_code).toBe('JEE100001')
    expect(payload.placement_code).toBe('JEE100007')
    expect(payload.pan).toBe('ABCDE1234F')
    expect(payload.mobile).toBe('9876543210')
    // Omitted rather than sent as '', so the database stores NULL by agreeing
    // with us rather than by cleaning up after us.
    expect(payload).not.toHaveProperty('city')
  })

  it('never carries a placement when the field was left blank', () => {
    const payload = buildRegistrationPayload(validForm({ placement_code: '' }))
    expect(payload).not.toHaveProperty('placement_code')
  })
})

describe('normalise', () => {
  it('leaves a password exactly as typed', () => {
    // A leading or trailing space is a legitimate character, and trimming it
    // would lock the member out of the account they just created.
    expect(normalise('password', ' spaced ')).toBe(' spaced ')
  })

  it('turns a checkbox into a real boolean', () => {
    expect(normalise('declaration_terms', true)).toBe(true)
    expect(normalise('declaration_terms', 'true')).toBe(true)
    expect(normalise('declaration_terms', false)).toBe(false)
    expect(normalise('declaration_terms', undefined)).toBe(false)
  })

  it('strips non-digits from the account number as well as the mobile', () => {
    expect(normalise('bank_account', '0011-2233 4455')).toBe('001122334455')
    expect(normalise('bank_account_confirm', '0011 2233 4455')).toBe('001122334455')
  })
})

/* -------------------------------------------------------------------------- */
/* The referral link                                                          */
/* -------------------------------------------------------------------------- */

describe('the referral link', () => {
  const ORIGIN = 'https://jeevon.shop'

  it('builds a sponsor-only link', () => {
    expect(buildReferralLink('JEE100002', { origin: ORIGIN })).toBe(
      'https://jeevon.shop/register?ref=JEE100002',
    )
  })

  it('builds a link carrying the placement and the side', () => {
    const link = buildReferralLink('JEE100002', {
      origin: ORIGIN,
      place: 'JEE100007',
      side: 'left',
    })

    const url = new URL(link)
    expect(url.pathname).toBe('/register')
    expect(url.searchParams.get('ref')).toBe('JEE100002')
    expect(url.searchParams.get('place')).toBe('JEE100007')
    expect(url.searchParams.get('side')).toBe('left')
  })

  it('drops a placement or side it cannot use rather than emitting rubbish', () => {
    const link = buildReferralLink('JEE100002', {
      origin: ORIGIN,
      place: 'not-a-code',
      side: 'sideways',
    })

    expect(link).toBe('https://jeevon.shop/register?ref=JEE100002')
  })

  it('returns null when the sponsor code is not a Member ID', () => {
    // So a caller cannot render a link that cannot work.
    expect(buildReferralLink('', { origin: ORIGIN })).toBeNull()
    expect(buildReferralLink('NOPE', { origin: ORIGIN })).toBeNull()
    expect(buildReferralLink(null, { origin: ORIGIN })).toBeNull()
  })

  it('round-trips through the parser', () => {
    const link = buildReferralLink('JEE100002', {
      origin: ORIGIN,
      place: 'JEE100007',
      side: 'right',
    })

    expect(parseReferralParams(new URL(link).search)).toEqual({
      ref: 'JEE100002',
      place: 'JEE100007',
      side: 'right',
    })
  })

  it('reads a lower-case link, because that is how they arrive in prose', () => {
    expect(parseReferralParams('?ref=jee100002&place=jee100007&side=LEFT')).toEqual({
      ref: 'JEE100002',
      place: 'JEE100007',
      side: 'left',
    })
  })

  it('treats every malformed parameter as simply not supplied', () => {
    // A broken referral link is not the visitor's mistake to fix, so there is no
    // error state for it — the fields are left empty and the form still works.
    expect(parseReferralParams('?ref=NOTACODE&place=NOPE&side=up')).toEqual({
      ref: null,
      place: null,
      side: null,
    })
    expect(parseReferralParams('')).toEqual({ ref: null, place: null, side: null })
    expect(parseReferralParams(null)).toEqual({ ref: null, place: null, side: null })
  })

  it('drops a placement with no sponsor, but keeps a side', () => {
    // A placement is only ever checked against a sponsor, so one without a
    // sponsor is meaningless. A side without a placement still means something:
    // the leg under the sponsor, which is what it meant before v2.
    expect(parseReferralParams('?place=JEE100007&side=left')).toEqual({
      ref: null,
      place: null,
      side: 'left',
    })
  })

  it('keeps parseReferral as the sponsor-only shorthand', () => {
    expect(parseReferral('?ref=JEE100002&place=JEE100007')).toBe('JEE100002')
    expect(parseReferral('?ref=bad')).toBeNull()
  })

  it('accepts a URLSearchParams as well as a string', () => {
    const params = new URLSearchParams({ ref: 'JEE100002', side: 'right' })
    expect(parseReferralParams(params)).toEqual({ ref: 'JEE100002', place: null, side: 'right' })
  })

  it('exposes the two shape helpers it is built from', () => {
    expect(parseMemberCode(' jee100002 ')).toBe('JEE100002')
    expect(parseMemberCode('JEE1000022')).toBeNull()
    expect(parseSide(' RIGHT ')).toBe('right')
    expect(parseSide('middle')).toBeNull()
  })
})
