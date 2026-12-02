/**
 * Registration field rules.
 *
 * Same shape as `OrderForm`'s own `validate(values)`: one function, the whole
 * form at once, returning `{ field: message }` with no entry for a valid field.
 * A reader who knows the order form can read this without learning anything new.
 *
 * Every rule here mirrors a CHECK constraint on `public.members`, so that the
 * browser refuses exactly what the database would refuse. The field names are
 * the database's own payload keys — `full_name`, `intended_leg`, `bank_ifsc` —
 * because `register_member` reads the payload by those names and a camelCase
 * translation layer is one more place a key can be misspelled into silence.
 *
 * The constraints being mirrored, verbatim from the live database:
 *
 *   members_full_name_length   length(btrim(full_name)) >= 2
 *   members_mobile_format      mobile ~ '^[0-9]{7,15}$'
 *   members_pan_format         pan is null or pan ~ '^[A-Z]{5}[0-9]{4}[A-Z]$'
 *   members_pincode_format     pincode is null or pincode ~ '^[0-9]{6}$'
 *   members_bank_ifsc_format   bank_ifsc is null or bank_ifsc ~ '^[A-Z]{4}0[A-Z0-9]{6}$'
 *   members_dob_adult          dob is null or dob <= current_date - interval '18 years'
 *   members_gender_values      gender is null or gender in ('male','female','other')
 *   members_intended_leg_...   intended_leg is null or intended_leg in ('left','right')
 *   members_member_code_format member_code ~ '^JEE[0-9]{6}$'   (sponsor + placement)
 *   members_pan_unique         unique (pan) where pan is not null
 *
 * Four rules have no database counterpart and are the browser's alone: the email
 * shape, because `members.email` is plain `text` with only a UNIQUE index; the
 * password length, because the password never reaches `members` at all (GoTrue
 * owns it); the confirm-password and confirm-account-number matches, which exist
 * to catch a typo in a value nobody can read back; and the two declarations,
 * which the database records as evidence rather than enforcing as a gate.
 *
 * WHAT CHANGED IN v2, and why each one:
 *
 *   + placement_code         the immediate upline the applicant wants, optional,
 *                            defaulting to the sponsor
 *   + bank_account_holder    the bank bounces a transfer keyed on the wrong name
 *   + bank_account_confirm   an account number nobody can proofread
 *   + password_confirm       the same argument, for a value that locks them out
 *   + declaration_terms      required: Distributor Agreement / T&C / Plan
 *   + declaration_sponsor    required: not registered under another sponsor,
 *                            one ID per PAN
 *   - mother_name            dropped from the form (the column stays, and
 *   - marital_status         `register_member` still reads all three, so an
 *   - occupation             admin tool can set them later)
 *   ! father_name            now REQUIRED — "Father's / Spouse's name"
 *   ! state                  now a dropdown, so it must be one of the listed
 *                            states rather than any non-empty string
 *
 * Pure module: no I/O, no React, no Supabase. The sponsor's and placement's
 * EXISTENCE are server questions, answered by `rpc('validate_sponsor')` and
 * `rpc('validate_placement')`; this file only checks the shapes.
 */

import { INDIAN_STATES } from '../config/site'

/* -------------------------------------------------------------------------- */
/* The shapes                                                                 */
/* -------------------------------------------------------------------------- */

export const MEMBER_CODE_SHAPE = /^JEE[0-9]{6}$/
export const MOBILE_SHAPE = /^[0-9]{10}$/
export const PAN_SHAPE = /^[A-Z]{5}[0-9]{4}[A-Z]$/
export const PINCODE_SHAPE = /^[0-9]{6}$/
export const IFSC_SHAPE = /^[A-Z]{4}0[A-Z0-9]{6}$/
export const ACCOUNT_SHAPE = /^[0-9]{6,20}$/

/**
 * R14.10: a single `@`, a non-empty local part, and a dotted domain part.
 *
 * Deliberately not an RFC 5322 parser. The purpose of the rule is to catch a
 * typo before a confirmation email is sent into the void; the authoritative
 * check is whether the address can receive mail, which no regex can answer.
 */
export const EMAIL_SHAPE = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/

export const MINIMUM_PASSWORD_LENGTH = 8
export const MINIMUM_AGE_YEARS = 18

export const GENDERS = Object.freeze(['male', 'female', 'other'])
export const LEGS = Object.freeze(['left', 'right'])

/** Re-exported so the form has one import for its option lists. */
export const STATES = INDIAN_STATES

/**
 * Every field the registration form collects, in the DOM order it declares them.
 *
 * `focusFirstError` walks this list to decide where focus lands, so the order is
 * behaviour rather than documentation. Also used to build the empty form state,
 * which is why the passwords and the two declarations are in it even though they
 * are not part of the payload in that shape.
 */
export const REGISTRATION_FIELDS = Object.freeze([
  'sponsor_code',
  'placement_code',
  'intended_leg',
  'full_name',
  'father_name',
  'gender',
  'dob',
  'mobile',
  'email',
  'address',
  'city',
  'state',
  'pincode',
  'pan',
  'bank_name',
  'bank_account_holder',
  'bank_account',
  'bank_account_confirm',
  'bank_ifsc',
  'nominee_name',
  'nominee_relation',
  'nominee_dob',
  'password',
  'password_confirm',
  'declaration_terms',
  'declaration_sponsor',
])

/**
 * The fields that must be filled in.
 *
 * `placement_code` is NOT here: blank means "place me under my sponsor", which
 * is the common case and the database's default. `father_name` IS here, which is
 * the one newly-required text field.
 */
export const REQUIRED_FIELDS = Object.freeze([
  'sponsor_code',
  'intended_leg',
  'full_name',
  'father_name',
  'mobile',
  'email',
  'password',
  'password_confirm',
  'declaration_terms',
  'declaration_sponsor',
])

/** The two checkboxes, which are booleans rather than strings. */
export const CHECKBOX_FIELDS = Object.freeze(['declaration_terms', 'declaration_sponsor'])

/** A blank form, with every field present so no input is ever uncontrolled. */
export const EMPTY_REGISTRATION = Object.freeze(
  Object.fromEntries(
    REGISTRATION_FIELDS.map((field) => [field, CHECKBOX_FIELDS.includes(field) ? false : '']),
  ),
)

/* -------------------------------------------------------------------------- */
/* Normalisation                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Apply the same normalisation `register_member` applies, so the browser
 * validates the value the database will actually store.
 *
 * `register_member` upper-cases the sponsor code, placement code, PAN and IFSC,
 * lower-cases the leg, gender and email, strips every non-digit from the mobile,
 * and trims everything else. Validating the raw input instead would reject
 * `jee100002` and ` ABCDE1234F `, both of which the database accepts.
 *
 * @param {string} field
 * @param {unknown} value
 * @returns {string|boolean}
 */
export function normalise(field, value) {
  if (CHECKBOX_FIELDS.includes(field)) return value === true || value === 'true'

  const text = value == null ? '' : String(value)

  switch (field) {
    case 'mobile':
    case 'bank_account':
    case 'bank_account_confirm':
      return text.replace(/\D/g, '')
    case 'sponsor_code':
    case 'placement_code':
    case 'pan':
    case 'bank_ifsc':
      return text.trim().toUpperCase()
    case 'intended_leg':
    case 'gender':
    case 'email':
      return text.trim().toLowerCase()
    case 'password':
    case 'password_confirm':
      // Never trimmed: a leading or trailing space is a legitimate character in
      // a password, and silently removing it would lock the member out of the
      // account they just created.
      return text
    default:
      return text.trim()
  }
}

/** Every field normalised at once. */
export function normaliseAll(values) {
  return Object.fromEntries(
    Object.keys(values).map((field) => [field, normalise(field, values[field])]),
  )
}

/* -------------------------------------------------------------------------- */
/* Age                                                                        */
/* -------------------------------------------------------------------------- */

/**
 * The latest date of birth that is at least 18 years old, as `YYYY-MM-DD`.
 *
 * Mirrors `current_date - interval '18 years'`. Computed with the local-calendar
 * parts rather than by subtracting milliseconds, so it lands on the same
 * calendar date Postgres picks and a leap-day birthday is not off by one.
 *
 * @param {Date} [today]
 * @returns {string}
 */
export function latestAdultDob(today = new Date()) {
  const year = today.getFullYear() - MINIMUM_AGE_YEARS
  const month = String(today.getMonth() + 1).padStart(2, '0')
  const day = String(today.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/**
 * `true` when `text` is a real `YYYY-MM-DD` date.
 *
 * `new Date('2026-02-30')` does not throw — it rolls over to 2 March — so the
 * parse is checked by reading the parts back out.
 */
function isCalendarDate(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (!match) return false

  const [, year, month, day] = match.map(Number)
  const parsed = new Date(Date.UTC(year, month - 1, day))

  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  )
}

/* -------------------------------------------------------------------------- */
/* The validator                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Validate the whole registration form at once.
 *
 * @param {Record<string, string|boolean>} values Raw field values, from state.
 * @param {{ today?: Date }} [options]            Injected clock, so the 18-year
 *                                                rule is testable without
 *                                                faking global time.
 * @returns {Record<string, string>}              field -> message; empty when valid.
 */
export function validateRegistration(values = {}, { today = new Date() } = {}) {
  const errors = {}
  const value = (field) => normalise(field, values[field])

  /* ---- Sponsor, placement and position -------------------------------- */

  const sponsorCode = value('sponsor_code')
  if (!sponsorCode) {
    errors.sponsor_code = 'Please enter your sponsor’s Member ID.'
  } else if (!MEMBER_CODE_SHAPE.test(sponsorCode)) {
    errors.sponsor_code = 'A Member ID looks like JEE100001 — JEE followed by six digits.'
  }

  // Optional. Blank means "under my sponsor", which is what the database does
  // with a null placement, so an empty field is never an error.
  const placementCode = value('placement_code')
  if (placementCode) {
    if (!MEMBER_CODE_SHAPE.test(placementCode)) {
      errors.placement_code = 'A Member ID looks like JEE100001 — JEE followed by six digits.'
    } else if (placementCode === sponsorCode) {
      // Not an error: naming your sponsor explicitly is the same as leaving it
      // blank, and the database accepts it. Deliberately no message.
    }
  }

  const leg = value('intended_leg')
  if (!leg || !LEGS.includes(leg)) {
    errors.intended_leg = 'Please choose Left or Right.'
  }

  /* ---- About you ------------------------------------------------------ */

  const fullName = value('full_name')
  if (!fullName) {
    errors.full_name = 'Please enter your full name.'
  } else if (fullName.length < 2) {
    errors.full_name = 'That name looks too short.'
  }

  // Newly required. One field for two relationships, because the form asks for
  // whichever applies rather than making an unmarried applicant leave a
  // "spouse" box empty or a married one choose.
  const fatherName = value('father_name')
  if (!fatherName) {
    errors.father_name = 'Please enter your father’s or spouse’s name.'
  } else if (fatherName.length < 2) {
    errors.father_name = 'That name looks too short.'
  }

  /* ---- Contact -------------------------------------------------------- */

  // Exactly ten digits. The column allows 7–15 for international numbers, but
  // every distributor is in India and a 9-digit mobile is a typo, not a
  // shorter country's format.
  const mobile = value('mobile')
  if (!mobile) {
    errors.mobile = 'Please enter your mobile number.'
  } else if (!MOBILE_SHAPE.test(mobile)) {
    errors.mobile = 'Enter a 10-digit mobile number.'
  }

  const email = value('email')
  if (!email) {
    errors.email = 'Please enter your email address.'
  } else if (!EMAIL_SHAPE.test(email)) {
    errors.email = 'Enter an email address like name@example.com.'
  }

  const state = value('state')
  if (state && !STATES.includes(state)) {
    errors.state = 'Please choose your state from the list.'
  }

  /* ---- The login ------------------------------------------------------ */

  const password = value('password')
  if (!password) {
    errors.password = 'Please choose a password for your new login.'
  } else if (password.length < MINIMUM_PASSWORD_LENGTH) {
    errors.password = `Please choose a password of at least ${MINIMUM_PASSWORD_LENGTH} characters.`
  }

  const passwordConfirm = value('password_confirm')
  if (!passwordConfirm) {
    errors.password_confirm = 'Please re-enter your password.'
  } else if (password && passwordConfirm !== password) {
    errors.password_confirm = 'The two passwords do not match.'
  }

  /* ---- Optional, but shaped when supplied ------------------------------ */

  const pan = value('pan')
  if (pan && !PAN_SHAPE.test(pan)) {
    errors.pan = 'A PAN looks like ABCDE1234F — five letters, four digits, one letter.'
  }

  const pincode = value('pincode')
  if (pincode && !PINCODE_SHAPE.test(pincode)) {
    errors.pincode = 'A pincode is exactly 6 digits.'
  }

  const ifsc = value('bank_ifsc')
  if (ifsc && !IFSC_SHAPE.test(ifsc)) {
    errors.bank_ifsc = 'An IFSC looks like HDFC0001234 — four letters, a zero, then six characters.'
  }

  const account = value('bank_account')
  if (account && !ACCOUNT_SHAPE.test(account)) {
    errors.bank_account = 'An account number is 6 to 20 digits.'
  }

  // Only demanded once an account number has been entered: the whole bank block
  // is optional, and asking somebody to confirm a field they left blank is
  // nonsense.
  const accountConfirm = value('bank_account_confirm')
  if (account && !accountConfirm) {
    errors.bank_account_confirm = 'Please re-enter your account number.'
  } else if (account && accountConfirm !== account) {
    errors.bank_account_confirm = 'The two account numbers do not match.'
  }

  const gender = value('gender')
  if (gender && !GENDERS.includes(gender)) {
    errors.gender = 'Please choose one of the listed options.'
  }

  const dob = value('dob')
  if (dob) {
    if (!isCalendarDate(dob)) {
      errors.dob = 'Enter a date as YYYY-MM-DD.'
    } else if (dob > latestAdultDob(today)) {
      errors.dob = `You must be at least ${MINIMUM_AGE_YEARS} years old to register.`
    }
  }

  // The nominee's date of birth carries no age rule: a nominee is routinely a
  // child, and `members` has no CHECK on `nominee_dob`. Only the format.
  const nomineeDob = value('nominee_dob')
  if (nomineeDob && !isCalendarDate(nomineeDob)) {
    errors.nominee_dob = 'Enter a date as YYYY-MM-DD.'
  }

  /* ---- The declarations ----------------------------------------------- */

  if (!value('declaration_terms')) {
    errors.declaration_terms =
      'Please confirm you have read and accept the Distributor Agreement, Terms and Conditions and Business Plan.'
  }

  if (!value('declaration_sponsor')) {
    errors.declaration_sponsor =
      'Please confirm you are not already registered under another sponsor and hold only one ID per PAN.'
  }

  return errors
}

/**
 * The payload `register_member` reads, built from validated form values.
 *
 * Deliberately absent: the **passwords**, because GoTrue takes the password as
 * its own argument and a password in `raw_user_meta_data` would sit in a
 * readable column forever; the **email**, because `register_member` takes it
 * from the auth user rather than the payload; the **confirmation fields**, which
 * exist only to catch a typo; and **`status`, `member_code`,
 * `placement_parent_id` and `leg`**, because registration never places and never
 * activates.
 *
 * The two declaration checkboxes collapse into ONE payload key,
 * `declarations_accepted`, because the database records a single
 * `declarations_accepted_at` timestamp. Both must be ticked for it to be true —
 * which the validator has already insisted on, so by the time this runs it is a
 * formality rather than a second gate.
 *
 * Empty optional fields are omitted rather than sent as `''`, so the database
 * stores NULL by `nullif(btrim(...), '')` agreeing with us rather than by
 * cleaning up after us.
 *
 * @param {Record<string, string|boolean>} values
 * @param {{ termsVersion?: string }} [options]
 * @returns {Record<string, string>}
 */
export function buildRegistrationPayload(values = {}, { termsVersion } = {}) {
  const omit = new Set([
    'password',
    'password_confirm',
    'email',
    'bank_account_confirm',
    'declaration_terms',
    'declaration_sponsor',
  ])

  const payload = {}

  for (const field of REGISTRATION_FIELDS) {
    if (omit.has(field)) continue
    const normalised = normalise(field, values[field])
    if (normalised !== '') payload[field] = normalised
  }

  if (normalise('declaration_terms', values.declaration_terms) &&
      normalise('declaration_sponsor', values.declaration_sponsor)) {
    payload.declarations_accepted = 'true'
    if (termsVersion) payload.terms_version = termsVersion
  }

  return payload
}
