/**
 * `src/lib/validate.js` — the registration field rules.
 *
 * WHY THESE ARE WORTH TESTING SEPARATELY FROM THE FORM. `validateRegistration`
 * is the only thing standing between a registrant and a GoTrue 500: an error
 * raised inside `register_member` runs in the trigger on `auth.users` and comes
 * back wrapped as a generic `unexpected_failure`, so a rule this function fails
 * to enforce is a rule the registrant meets as "something went wrong".
 *
 * Every assertion below therefore pairs with a CHECK constraint on
 * `public.members`, or with one of the three rules the browser owns outright
 * (the email shape, the account-number match, and the two declarations).
 *
 * `today` is injected into every age assertion rather than faked globally, so
 * these tests do not depend on when they are run.
 */

import { describe, expect, it } from 'vitest'

import {
  BANK_ACCOUNT_SHAPE,
  CHECKBOX_FIELDS,
  CLIENT_ONLY_FIELDS,
  EMPTY_REGISTRATION,
  GENDERS,
  IFSC_SHAPE,
  INDIAN_STATES,
  LEGS,
  MEMBER_CODE_SHAPE,
  MOBILE_SHAPE,
  NOMINEE_RELATIONS,
  PAN_SHAPE,
  REGISTRATION_FIELDS,
  REQUIRED_FIELDS,
  TERMS_VERSION,
  buildRegistrationPayload,
  latestAdultDob,
  maskMobile,
  normalise,
  toE164,
  validateRegistration,
} from '../../src/lib/validate.js'

/** A registration that passes every rule, as the baseline to perturb. */
function validValues(overrides = {}) {
  return {
    ...EMPTY_REGISTRATION,
    sponsor_code: 'JEE100001',
    intended_leg: 'left',
    full_name: 'Ananya Sharma',
    father_name: 'Rakesh Sharma',
    dob: '1995-04-12',
    gender: 'female',
    mobile: '9876543210',
    address: '12 MG Road, Kasturinagar',
    city: 'Rayagada',
    state: 'Odisha',
    pincode: '765001',
    pan: 'ABCDE1234F',
    accept_terms: true,
    accept_single_id: true,
    ...overrides,
  }
}

const TODAY = { today: new Date('2026-12-01T00:00:00Z') }

describe('the field table', () => {
  it('collects no password, and none of the three dropped profile fields', () => {
    // The password is gone from the product: the login is a mobile number plus a
    // six-digit SMS code. The other three were collected and never read.
    for (const gone of ['password', 'mother_name', 'marital_status', 'occupation']) {
      expect(REGISTRATION_FIELDS).not.toContain(gone)
      expect(REQUIRED_FIELDS).not.toContain(gone)
      expect(Object.keys(EMPTY_REGISTRATION)).not.toContain(gone)
    }
  })

  it('has an entry in EMPTY_REGISTRATION for every field, so no input is uncontrolled', () => {
    expect(Object.keys(EMPTY_REGISTRATION).sort()).toEqual([...REGISTRATION_FIELDS].sort())

    // Checkboxes start false; everything else starts as the empty string, which
    // is what the "empty means absent" convention throughout this module needs.
    for (const field of REGISTRATION_FIELDS) {
      expect(EMPTY_REGISTRATION[field]).toBe(CHECKBOX_FIELDS.includes(field) ? false : '')
    }
  })

  it('requires twelve fields plus the two declarations, and not the Placement ID', () => {
    expect([...REQUIRED_FIELDS].sort()).toEqual(
      [
        'accept_single_id',
        'accept_terms',
        'address',
        'city',
        'dob',
        'father_name',
        'full_name',
        'gender',
        'intended_leg',
        'mobile',
        'pan',
        'pincode',
        'sponsor_code',
        'state',
      ].sort(),
    )

    // The optional Placement ID is the whole point of the feature: blank means
    // "put me directly under my sponsor".
    expect(REQUIRED_FIELDS).not.toContain('placement_code')
    // And the email stopped being the login, so it stopped being required.
    expect(REQUIRED_FIELDS).not.toContain('email')
  })

  it('every required field is a real field', () => {
    for (const field of REQUIRED_FIELDS) {
      expect(REGISTRATION_FIELDS, `${field} is required but not collected`).toContain(field)
    }
  })
})

describe('normalise', () => {
  it('applies exactly what register_member applies', () => {
    // Upper-cased: the two Member IDs, the PAN and the IFSC.
    expect(normalise('sponsor_code', ' jee100001 ')).toBe('JEE100001')
    expect(normalise('placement_code', 'jee100457')).toBe('JEE100457')
    expect(normalise('pan', ' abcde1234f ')).toBe('ABCDE1234F')
    expect(normalise('bank_ifsc', 'hdfc0001234')).toBe('HDFC0001234')

    // Lower-cased: the leg, the gender and the email.
    expect(normalise('intended_leg', 'LEFT')).toBe('left')
    expect(normalise('gender', 'Female')).toBe('female')
    expect(normalise('email', ' YOU@Example.COM ')).toBe('you@example.com')

    // Digits only, so a pasted "+91 98765 43210" survives.
    expect(normalise('mobile', '+91 98765 43210')).toBe('919876543210')
    expect(normalise('pincode', '765 001')).toBe('765001')
    expect(normalise('bank_account', '1234-5678-9012')).toBe('123456789012')

    // Everything else is trimmed and otherwise left alone — a name's case is the
    // registrant's business.
    expect(normalise('full_name', '  Ananya Sharma  ')).toBe('Ananya Sharma')
    expect(normalise('state', ' Odisha ')).toBe('Odisha')
  })

  it('maps a checkbox to the same empty/non-empty convention as a text field', () => {
    // So the required-field test, the payload builder and EMPTY_REGISTRATION all
    // keep working with one rule instead of two code paths.
    expect(normalise('accept_terms', true)).toBe('true')
    expect(normalise('accept_terms', 'true')).toBe('true')
    expect(normalise('accept_terms', false)).toBe('')
    expect(normalise('accept_terms', undefined)).toBe('')
  })
})

describe('validateRegistration', () => {
  it('accepts a fully valid registration', () => {
    expect(validateRegistration(validValues(), TODAY)).toEqual({})
  })

  it('accepts a valid registration with a Placement ID, and one without', () => {
    expect(validateRegistration(validValues({ placement_code: 'JEE100457' }), TODAY)).toEqual({})
    expect(validateRegistration(validValues({ placement_code: '' }), TODAY)).toEqual({})

    // Naming your own sponsor is legal — `placement_is_eligible` accepts it —
    // so there is no rule against it here either.
    expect(validateRegistration(validValues({ placement_code: 'JEE100001' }), TODAY)).toEqual({})
  })

  it('rejects a malformed Placement ID without requiring one', () => {
    const errors = validateRegistration(validValues({ placement_code: 'NOTACODE' }), TODAY)
    expect(errors.placement_code).toMatch(/JEE followed by six digits/)

    // Whether it is actually in the sponsor's team is a server question —
    // `validate_placement` — because it is a question about the tree, not the
    // string. This module must not pretend to answer it.
    expect(validateRegistration(validValues({ placement_code: 'JEE999999' }), TODAY)).toEqual({})
  })

  it('names every missing required field', () => {
    const errors = validateRegistration(EMPTY_REGISTRATION, TODAY)

    for (const field of REQUIRED_FIELDS) {
      expect(errors[field], `${field} reported no error when blank`).toBeTruthy()
    }

    // ...and nothing else, because every other field is optional when blank.
    expect(Object.keys(errors).sort()).toEqual([...REQUIRED_FIELDS].sort())
  })

  it('enforces the shapes that mirror a CHECK constraint', () => {
    const cases = [
      ['sponsor_code', 'JEE1', /six digits/],
      ['full_name', 'A', /too short/],
      ['mobile', '98765', /10-digit/],
      ['pincode', '7650', /exactly 6 digits/],
      ['pan', 'ABCDE1234', /five letters, four digits/],
      ['state', 'Nowhere', /one of the listed states/],
      ['gender', 'unspecified', /one of the listed options/],
      ['intended_leg', 'sideways', /Left or Right/],
    ]

    for (const [field, value, message] of cases) {
      const errors = validateRegistration(validValues({ [field]: value }), TODAY)
      expect(errors[field], `${field} accepted ${value}`).toMatch(message)
    }
  })

  it('keeps the mobile rule stricter than the column CHECK, deliberately', () => {
    // `members_mobile_format` allows 7 to 15 digits, wide enough for any
    // country. The form prefixes +91, so only ten digits can address a real
    // Indian handset — accepting seven would send an OTP into the void and
    // report success.
    expect(MOBILE_SHAPE.test('9876543')).toBe(false)
    expect(validateRegistration(validValues({ mobile: '9876543' }), TODAY).mobile).toBeTruthy()
    expect(validateRegistration(validValues({ mobile: '9876543210' }), TODAY).mobile).toBeUndefined()
  })

  it('treats the email as optional but shape-checked', () => {
    expect(validateRegistration(validValues({ email: '' }), TODAY).email).toBeUndefined()
    expect(validateRegistration(validValues({ email: 'you@example.com' }), TODAY).email).toBeUndefined()
    expect(validateRegistration(validValues({ email: 'not-an-address' }), TODAY).email).toMatch(
      /name@example\.com/,
    )
  })

  it('enforces the 18-year rule against an injected clock', () => {
    const boundary = latestAdultDob(TODAY.today)
    expect(boundary).toBe('2008-12-01')

    // Exactly 18 today is old enough; one day younger is not.
    expect(validateRegistration(validValues({ dob: boundary }), TODAY).dob).toBeUndefined()
    expect(validateRegistration(validValues({ dob: '2008-12-02' }), TODAY).dob).toMatch(
      /at least 18 years old/,
    )
  })

  it('rejects a date that looks valid but is not a real calendar day', () => {
    // `new Date('2026-02-30')` rolls over to 2 March rather than throwing, which
    // is why the parse is checked by reading the parts back out.
    expect(validateRegistration(validValues({ dob: '1995-02-30' }), TODAY).dob).toMatch(
      /YYYY-MM-DD/,
    )
    expect(validateRegistration(validValues({ dob: '1995-13-01' }), TODAY).dob).toMatch(
      /YYYY-MM-DD/,
    )
  })

  it('puts no age rule on the nominee, who is routinely a child', () => {
    expect(
      validateRegistration(validValues({ nominee_dob: '2024-01-01' }), TODAY).nominee_dob,
    ).toBeUndefined()
    expect(
      validateRegistration(validValues({ nominee_dob: 'yesterday' }), TODAY).nominee_dob,
    ).toMatch(/YYYY-MM-DD/)
  })

  describe('the bank section', () => {
    it('is valid when left entirely blank', () => {
      expect(validateRegistration(validValues(), TODAY)).toEqual({})
    })

    it('requires the two account numbers to match', () => {
      const mismatch = validateRegistration(
        validValues({ bank_account: '123456789012', bank_account_confirm: '123456789013' }),
        TODAY,
      )
      expect(mismatch.bank_account_confirm).toMatch(/do not match/)

      const matching = validateRegistration(
        validValues({ bank_account: '123456789012', bank_account_confirm: '123456789012' }),
        TODAY,
      )
      expect(matching).toEqual({})
    })

    it('catches a cleared confirmation as well as a mistyped one', () => {
      // Checked whenever EITHER box has something in it, so emptying one of a
      // matching pair is caught rather than silently accepted.
      const cleared = validateRegistration(
        validValues({ bank_account: '123456789012', bank_account_confirm: '' }),
        TODAY,
      )
      expect(cleared.bank_account_confirm).toMatch(/do not match/)

      const onlyConfirm = validateRegistration(
        validValues({ bank_account: '', bank_account_confirm: '123456789012' }),
        TODAY,
      )
      expect(onlyConfirm.bank_account_confirm).toMatch(/do not match/)
    })

    it('shapes the account number and the IFSC when they are given', () => {
      expect(
        validateRegistration(validValues({ bank_account: '123', bank_account_confirm: '123' }), TODAY)
          .bank_account,
      ).toMatch(/9 and 18 digits/)

      expect(validateRegistration(validValues({ bank_ifsc: 'HDFC1' }), TODAY).bank_ifsc).toMatch(
        /11 characters/,
      )
      expect(
        validateRegistration(validValues({ bank_ifsc: 'HDFC0001234' }), TODAY).bank_ifsc,
      ).toBeUndefined()
    })
  })

  describe('the declarations', () => {
    it('requires both checkboxes', () => {
      const neither = validateRegistration(
        validValues({ accept_terms: false, accept_single_id: false }),
        TODAY,
      )
      expect(neither.accept_terms).toMatch(/Distributor Agreement/)
      expect(neither.accept_single_id).toMatch(/only one Jeevon ID/)

      // One is not enough.
      expect(
        validateRegistration(validValues({ accept_single_id: false }), TODAY).accept_single_id,
      ).toBeTruthy()
      expect(
        validateRegistration(validValues({ accept_terms: false }), TODAY).accept_terms,
      ).toBeTruthy()
    })
  })
})

describe('buildRegistrationPayload', () => {
  it('sends the database’s own payload keys, with blanks omitted', () => {
    const payload = buildRegistrationPayload(validValues())

    expect(payload.sponsor_code).toBe('JEE100001')
    expect(payload.intended_leg).toBe('left')
    expect(payload.full_name).toBe('Ananya Sharma')
    expect(payload.pan).toBe('ABCDE1234F')

    // Omitted rather than sent as '', so the database stores NULL by its own
    // `nullif(btrim(...), '')` agreeing with us rather than cleaning up after us.
    expect(payload).not.toHaveProperty('email')
    expect(payload).not.toHaveProperty('placement_code')
    expect(payload).not.toHaveProperty('bank_name')
  })

  it('includes the Placement ID when one is given', () => {
    const payload = buildRegistrationPayload(validValues({ placement_code: 'jee100457' }))
    expect(payload.placement_code).toBe('JEE100457')
  })

  it('never sends a password, nor any of the dropped fields', () => {
    const payload = buildRegistrationPayload(
      validValues({ password: 'hunter2', mother_name: 'X', occupation: 'Y' }),
    )

    // Not because they were filtered out, but because they are not fields: the
    // builder walks REGISTRATION_FIELDS, so anything not on that list cannot
    // reach the server even if it is sitting in state.
    for (const gone of ['password', 'mother_name', 'marital_status', 'occupation']) {
      expect(payload).not.toHaveProperty(gone)
    }
  })

  it('never sends the three client-only fields', () => {
    const payload = buildRegistrationPayload(
      validValues({ bank_account: '123456789012', bank_account_confirm: '123456789012' }),
    )

    // The confirmation is a typo check, not a fact: sending it would store the
    // account number twice with nothing keeping the copies in step.
    expect(payload).not.toHaveProperty('bank_account_confirm')
    expect(payload.bank_account).toBe('123456789012')

    for (const field of CLIENT_ONLY_FIELDS) {
      expect(payload).not.toHaveProperty(field)
    }
  })

  it('replaces the two checkboxes with a single acceptance plus the terms version', () => {
    const accepted = buildRegistrationPayload(validValues())
    expect(accepted.declarations_accepted).toBe('true')
    expect(accepted.terms_version).toBe(TERMS_VERSION)
    expect(accepted).not.toHaveProperty('accept_terms')

    // Both or neither: a half-accepted form claims nothing, and
    // `register_member` then leaves `declarations_accepted_at` null rather than
    // recording an acceptance that did not happen.
    const partial = buildRegistrationPayload(validValues({ accept_single_id: false }))
    expect(partial).not.toHaveProperty('declarations_accepted')
    expect(partial).not.toHaveProperty('terms_version')
  })

  it('sends the mobile even though register_member ignores it', () => {
    // The stored number is derived from `auth.users.phone` — the number GoTrue
    // actually texted — never from the form. It travels anyway so
    // `raw_user_meta_data` records what the registrant typed, which is where a
    // support conversation about a mistyped number starts.
    expect(buildRegistrationPayload(validValues()).mobile).toBe('9876543210')
  })
})

describe('toE164 and maskMobile', () => {
  it('builds the same string from every way a number can be typed', () => {
    for (const input of ['9876543210', '+91 98765 43210', '919876543210', '09876543210']) {
      expect(toE164(input), `${input} did not normalise`).toBe('+919876543210')
    }
  })

  it('masks the middle, keeping enough to recognise your own number', () => {
    // `+91 98XXXXX210` — enough to catch a mistyped number, not enough to read
    // off a shoulder.
    expect(maskMobile('9876543210')).toBe('+91 98XXXXX210')
    expect(maskMobile('+91 98765 43210')).toBe('+91 98XXXXX210')
  })
})

describe('the enumerations', () => {
  it('lists all 36 states and union territories', () => {
    expect(INDIAN_STATES).toHaveLength(36)
    expect(INDIAN_STATES).toContain('Odisha')
    expect(INDIAN_STATES).toContain('Ladakh')
    // Frozen, so a call site cannot mutate the list it just read.
    expect(Object.isFrozen(INDIAN_STATES)).toBe(true)
  })

  it('freezes every exported table', () => {
    for (const table of [GENDERS, LEGS, NOMINEE_RELATIONS, REQUIRED_FIELDS, REGISTRATION_FIELDS]) {
      expect(Object.isFrozen(table)).toBe(true)
    }
  })

  it('keeps the shapes the database CHECKs use', () => {
    expect(MEMBER_CODE_SHAPE.test('JEE100001')).toBe(true)
    expect(MEMBER_CODE_SHAPE.test('JEE10001')).toBe(false)
    expect(PAN_SHAPE.test('ABCDE1234F')).toBe(true)
    expect(PAN_SHAPE.test('ABCDE12345')).toBe(false)
    expect(IFSC_SHAPE.test('HDFC0001234')).toBe(true)
    expect(IFSC_SHAPE.test('HDFCX001234')).toBe(false)
    expect(BANK_ACCOUNT_SHAPE.test('123456789')).toBe(true)
    expect(BANK_ACCOUNT_SHAPE.test('12345678')).toBe(false)
  })
})
