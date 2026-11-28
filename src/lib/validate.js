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
 * Two rules do not mirror a constraint and are the browser's alone.
 *
 * THE MOBILE RULE IS STRICTER THAN THE DATABASE'S, deliberately. The column
 * CHECK is `^[0-9]{7,15}$` — wide enough for any country — but the form takes
 * an Indian national number and prefixes `+91` before handing it to GoTrue, so
 * the only input that can produce a number Twilio will deliver to is exactly
 * ten digits. Accepting seven here would send an OTP into the void and report
 * success. The stored value is the twelve digits of the E.164 number
 * (`919876543210`), which the column CHECK is happy with.
 *
 * THE EMAIL RULE IS A SHAPE CHECK ON AN OPTIONAL FIELD. Email is no longer a
 * login — the mobile number is the only identity, and nothing is ever sent to
 * the address — so a blank email is valid. A present one still has to look like
 * an address, because the one thing worse than no email is a misspelt one
 * stored as though it were reachable.
 *
 * Pure module: no I/O, no React, no Supabase. The sponsor's *existence* is a
 * server question answered by `rpc('validate_sponsor')`; this file only checks
 * that the Member ID is shaped like one.
 */

/* -------------------------------------------------------------------------- */
/* The shapes                                                                 */
/* -------------------------------------------------------------------------- */

export const MEMBER_CODE_SHAPE = /^JEE[0-9]{6}$/

/**
 * An Indian national mobile number: exactly ten digits.
 *
 * Stricter than `members_mobile_format` (`^[0-9]{7,15}$`) on purpose — see the
 * module comment. Ten digits is what `toE164` can turn into a number Twilio
 * will actually deliver an OTP to.
 */
export const MOBILE_SHAPE = /^[0-9]{10}$/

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

/* -------------------------------------------------------------------------- */
/* The phone identity                                                        */
/* -------------------------------------------------------------------------- */

/**
 * The dialling code every Jeevon number is assumed to carry.
 *
 * Jeevon is an Indian business and the form asks for an Indian mobile number,
 * so the country code is a constant rather than a field: one less thing to get
 * wrong on a phone keyboard, and one less way to send an OTP to the wrong
 * country. Named rather than inlined at the four call sites that build an E.164
 * number, because the day this needs a second country is the day it must be
 * changed in exactly one place.
 */
export const PHONE_COUNTRY_CODE = '+91'

/** GoTrue's default SMS OTP length, and what the verify field expects. */
export const OTP_LENGTH = 6

/** The OTP as typed: six digits, nothing else. */
export const OTP_SHAPE = /^[0-9]{6}$/

/**
 * Turn a ten-digit national number into the E.164 form GoTrue requires.
 *
 * `signInWithOtp` and `verifyOtp` both take `phone`, and both want
 * `+919876543210`. GoTrue matches an existing user on this exact string, so the
 * two calls MUST build it identically — a sign-in that spells the number
 * differently from the registration that created it looks, to GoTrue, like a
 * different person.
 *
 * Non-digits are stripped first, so a number pasted as `+91 98765 43210` or
 * `098765-43210` normalises to the same ten digits the form validated. A number
 * that already carries the country code, or a leading trunk `0`, has it removed
 * rather than doubled.
 *
 * @param {string} mobile
 * @returns {string} E.164, e.g. `+919876543210`.
 */
export function toE164(mobile) {
  let digits = String(mobile ?? '').replace(/\D/g, '')

  // `+91 98765 43210` pasted whole, or a number typed with the trunk prefix.
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2)
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1)

  return `${PHONE_COUNTRY_CODE}${digits}`
}

export const MINIMUM_AGE_YEARS = 18

export const GENDERS = Object.freeze(['male', 'female', 'other'])
export const MARITAL_STATUSES = Object.freeze(['single', 'married', 'other'])
export const LEGS = Object.freeze(['left', 'right'])

/**
 * Every field the registration form collects, in the DOM order it declares them.
 *
 * `focusFirstError` walks this list to decide where focus lands, so the order is
 * behaviour rather than documentation. Also used to build the empty form state.
 *
 * There is no `password` in it any more, and no `otp` either. The password is
 * gone from the product. The OTP is not a registration field: it is collected on
 * a second screen that only exists after the first one has been submitted and an
 * SMS has been sent, so it has its own field order and its own validation.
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
])

/**
 * R14.2: exactly these four are required; every other field is optional.
 *
 * `email` left this list when it stopped being the login. `mobile` is on it
 * twice over — once because the member has to be reachable, and once because it
 * IS the login, so a registration without one cannot produce an account at all.
 */
export const REQUIRED_FIELDS = Object.freeze([
  'sponsor_code',
  'intended_leg',
  'full_name',
  'mobile',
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

  // THE LOGIN. Validated on the digits alone, so `+91 98765 43210` and
  // `09876543210` both pass: `normalise` strips the punctuation and `toE164`
  // strips a country code or trunk prefix before GoTrue sees it. Ten digits,
  // because that is the only length `+91` can be prefixed to and still address
  // a real handset — a seven-digit number would be accepted by the column CHECK
  // and then silently fail to receive an SMS.
  const mobile = value('mobile')
  if (!mobile) {
    errors.mobile = 'Please enter your mobile number — it is how you will sign in.'
  } else if (!MOBILE_SHAPE.test(mobile)) {
    errors.mobile = 'Enter a 10-digit Indian mobile number, without the +91.'
  }

  /* ---- Optional, but shaped when supplied ------------------------------ */

  // Optional since the move to phone sign-in: nothing is sent to this address
  // and nothing authenticates against it. A present one still has to look like
  // an address.
  const email = value('email')
  if (email && !EMAIL_SHAPE.test(email)) {
    errors.email = 'Enter an email address like name@example.com, or leave it blank.'
  }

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
 * This becomes `options.data` on `signInWithOtp`, which GoTrue writes to
 * `auth.users.raw_user_meta_data`, which the `on_auth_user_created` trigger
 * passes straight to `register_member`. So the keys here are the database's own
 * payload keys and nothing in between renames them.
 *
 * **`email` IS in the payload now**, and that reversal is the whole of the move
 * to phone sign-in. It used to be excluded because `register_member` read the
 * address from the auth user — GoTrue owned the login identity. The identity is
 * now the phone number, which `register_member` still reads from the auth user
 * (`auth.users.phone`), and the email has been demoted to an ordinary optional
 * profile field, which means it has to travel the same way every other profile
 * field does.
 *
 * **`mobile` is in the payload too, and `register_member` ignores it.** That is
 * not an oversight worth tidying: the stored mobile is derived from the number
 * GoTrue actually sent the OTP to, never from what the form submitted, because
 * the form is not the authority on which handset answered. It is sent anyway so
 * that `raw_user_meta_data` records what the registrant typed, which is what a
 * support conversation about a mistyped number starts from.
 *
 * Two things are still deliberately absent. There is no **password** because
 * there is no password. And there is no **`status`, `member_code`,
 * `placement_parent_id` or `leg`**, because registration never places and never
 * activates (Property 17); a payload that carried them would be silently
 * ignored, which is worse than not sending them.
 *
 * Empty optional fields are omitted rather than sent as `''`, so the database
 * stores NULL by `nullif(btrim(...), '')` agreeing with us rather than by
 * cleaning up after us. That is also what makes a blank email arrive as a
 * missing key, which is the case `register_member`'s `nullif` turns into NULL
 * and skips the duplicate check for.
 *
 * @param {Record<string, string>} values
 * @returns {Record<string, string>}
 */
export function buildRegistrationPayload(values = {}) {
  const payload = {}

  for (const field of REGISTRATION_FIELDS) {
    const normalised = normalise(field, values[field])
    if (normalised !== '') payload[field] = normalised
  }

  return payload
}
