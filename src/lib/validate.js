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
 *   members_marital_status_... marital_status is null or in ('single','married','other')
 *   members_intended_leg_...   intended_leg is null or intended_leg in ('left','right')
 *   members_member_code_format member_code ~ '^JEE[0-9]{6}$'   (the sponsor's shape)
 *
 * Two rules have no database counterpart and are the browser's alone:
 * the email shape, because `members.email` is plain `text` with only a UNIQUE
 * index, and the password length, because the password never reaches `members`
 * at all — GoTrue owns it and enforces its own 8-character minimum.
 *
 * Pure module: no I/O, no React, no Supabase. The sponsor's *existence* is a
 * server question answered by `rpc('validate_sponsor')`; this file only checks
 * that the Member ID is shaped like one.
 */

/* -------------------------------------------------------------------------- */
/* The shapes                                                                 */
/* -------------------------------------------------------------------------- */

export const MEMBER_CODE_SHAPE = /^JEE[0-9]{6}$/
export const MOBILE_SHAPE = /^[0-9]{7,15}$/
export const PAN_SHAPE = /^[A-Z]{5}[0-9]{4}[A-Z]$/
export const PINCODE_SHAPE = /^[0-9]{6}$/
export const IFSC_SHAPE = /^[A-Z]{4}0[A-Z0-9]{6}$/

/**
 * R14.10: a single `@`, a non-empty local part, and a dotted domain part.
 *
 * Deliberately not an RFC 5322 parser. The purpose of the rule is to catch a
 * typo before a confirmation email is sent into the void; the authoritative
 * check is whether the address can receive mail, which no regex can answer.
 * Spelt out rather than compressed into one expression so each clause is
 * readable: no `@` in either part, at least one dot in the domain, and no dot
 * at either end of the domain or doubled inside it.
 */
export const EMAIL_SHAPE = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/

export const MINIMUM_PASSWORD_LENGTH = 8
export const MINIMUM_AGE_YEARS = 18

export const GENDERS = Object.freeze(['male', 'female', 'other'])
export const MARITAL_STATUSES = Object.freeze(['single', 'married', 'other'])
export const LEGS = Object.freeze(['left', 'right'])

/**
 * Every field the registration form collects, in the DOM order it declares them.
 *
 * `focusFirstError` walks this list to decide where focus lands, so the order is
 * behaviour rather than documentation. Also used to build the empty form state,
 * which is why the password is in it even though it is never part of the payload.
 */
export const REGISTRATION_FIELDS = Object.freeze([
  'sponsor_code',
  'intended_leg',
  'full_name',
  'father_name',
  'mother_name',
  'gender',
  'dob',
  'marital_status',
  'mobile',
  'email',
  'address',
  'city',
  'state',
  'pincode',
  'pan',
  'occupation',
  'bank_name',
  'bank_account',
  'bank_ifsc',
  'nominee_name',
  'nominee_relation',
  'nominee_dob',
  'password',
])

/** R14.2: exactly these six are required; every other field is optional. */
export const REQUIRED_FIELDS = Object.freeze([
  'sponsor_code',
  'intended_leg',
  'full_name',
  'mobile',
  'email',
  'password',
])

/** A blank form, with every field present so no input is ever uncontrolled. */
export const EMPTY_REGISTRATION = Object.freeze(
  Object.fromEntries(REGISTRATION_FIELDS.map((field) => [field, ''])),
)

/* -------------------------------------------------------------------------- */
/* Normalisation                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Apply the same normalisation `register_member` applies, so the browser
 * validates the value the database will actually store.
 *
 * `register_member` upper-cases the sponsor code, PAN and IFSC, lower-cases the
 * leg, gender, marital status and email, strips every non-digit from the mobile,
 * and trims everything else. Validating the raw input instead would reject
 * `jee100002` and ` ABCDE1234F `, both of which the database accepts.
 *
 * @param {string} field
 * @param {unknown} value
 * @returns {string}
 */
export function normalise(field, value) {
  const text = value == null ? '' : String(value)

  switch (field) {
    case 'mobile':
      return text.replace(/\D/g, '')
    case 'sponsor_code':
    case 'pan':
    case 'bank_ifsc':
      return text.trim().toUpperCase()
    case 'intended_leg':
    case 'gender':
    case 'marital_status':
    case 'email':
      return text.trim().toLowerCase()
    case 'password':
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
 * Exported because the form also feeds it to the date input's `max` attribute,
 * which puts the rule in the native picker rather than only in the error text.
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
 * parse is checked by reading the parts back out. A date input gives us this
 * format; a keyboard user typing into an unsupported browser might not.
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
 * @param {Record<string, string>} values Raw field values, straight from state.
 * @param {{ today?: Date }} [options]    Injected clock, so the 18-year rule is
 *                                        testable without faking global time.
 * @returns {Record<string, string>}      field -> message; empty when valid.
 */
export function validateRegistration(values = {}, { today = new Date() } = {}) {
  const errors = {}
  const value = (field) => normalise(field, values[field])

  /* ---- Required, and shaped ------------------------------------------- */

  const sponsorCode = value('sponsor_code')
  if (!sponsorCode) {
    errors.sponsor_code = 'Please enter your sponsor’s Member ID.'
  } else if (!MEMBER_CODE_SHAPE.test(sponsorCode)) {
    errors.sponsor_code = 'A Member ID looks like JEE100001 — JEE followed by six digits.'
  }

  const leg = value('intended_leg')
  if (!leg) {
    errors.intended_leg = 'Please choose Left or Right.'
  } else if (!LEGS.includes(leg)) {
    errors.intended_leg = 'Please choose Left or Right.'
  }

  const fullName = value('full_name')
  if (!fullName) {
    errors.full_name = 'Please enter your full name.'
  } else if (fullName.length < 2) {
    errors.full_name = 'That name looks too short.'
  }

  // Validated on the digits alone, so +91 98765 43210 passes and reaches the
  // database as 919876543210 — which is exactly what `register_member` stores.
  const mobile = value('mobile')
  if (!mobile) {
    errors.mobile = 'Please enter a mobile number so we can reach you.'
  } else if (!MOBILE_SHAPE.test(mobile)) {
    errors.mobile = 'Enter a mobile number with 7 to 15 digits.'
  }

  const email = value('email')
  if (!email) {
    errors.email = 'Please enter your email address.'
  } else if (!EMAIL_SHAPE.test(email)) {
    errors.email = 'Enter an email address like name@example.com.'
  }

  const password = value('password')
  if (!password) {
    errors.password = 'Please choose a password for your new login.'
  } else if (password.length < MINIMUM_PASSWORD_LENGTH) {
    errors.password = `Please choose a password of at least ${MINIMUM_PASSWORD_LENGTH} characters.`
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

  const gender = value('gender')
  if (gender && !GENDERS.includes(gender)) {
    errors.gender = 'Please choose one of the listed options.'
  }

  const maritalStatus = value('marital_status')
  if (maritalStatus && !MARITAL_STATUSES.includes(maritalStatus)) {
    errors.marital_status = 'Please choose one of the listed options.'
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

  return errors
}

/**
 * The payload `register_member` reads, built from validated form values.
 *
 * Three things are deliberately absent. The **password**, because GoTrue takes
 * it as its own argument and a password in `raw_user_meta_data` would be stored
 * in a readable column forever. The **email**, because `register_member` takes
 * it from the auth user rather than the payload — GoTrue owns the login
 * identity. And **`status`, `member_code`, `placement_parent_id` and `leg`**,
 * because registration never places and never activates (Property 17); a
 * payload that carried them would be silently ignored, which is worse than not
 * sending them.
 *
 * Empty optional fields are omitted rather than sent as `''`, so the database
 * stores NULL by `nullif(btrim(...), '')` agreeing with us rather than by
 * cleaning up after us.
 *
 * @param {Record<string, string>} values
 * @returns {Record<string, string>}
 */
export function buildRegistrationPayload(values = {}) {
  const payload = {}

  for (const field of REGISTRATION_FIELDS) {
    if (field === 'password' || field === 'email') continue
    const normalised = normalise(field, values[field])
    if (normalised !== '') payload[field] = normalised
  }

  return payload
}
