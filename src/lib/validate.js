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
 *   members_pan_unique         one Jeevon ID per PAN           (20261201, JV105)
 *
 * WHERE THE FORM IS STRICTER THAN THE DATABASE, and why each one is deliberate.
 *
 * REQUIRED-NESS. Almost every column above is nullable, because `members` has to
 * hold rows that predate the current form. The form requires twelve of them
 * anyway: a distributor agreement needs a name, an address and a PAN, and
 * collecting them later never happens. The database stays permissive so old rows
 * remain legal; the form is where the business rule lives.
 *
 * THE MOBILE RULE. The column CHECK is `^[0-9]{7,15}$` — wide enough for any
 * country — but the form takes an Indian national number and prefixes `+91`
 * before handing it to GoTrue, so the only input that can produce a number
 * Twilio will deliver to is exactly ten digits. Accepting seven here would send
 * an OTP into the void and report success. The stored value is the twelve digits
 * of the E.164 number (`919876543210`), which the column CHECK is happy with.
 *
 * THREE RULES HAVE NO CONSTRAINT BEHIND THEM AT ALL and are the browser's alone:
 * the email shape (optional, but a present one must look like an address), the
 * `bank_account_confirm` match (a typo check on a number that is not verifiable
 * any other way, and which is never sent to the server), and the two
 * declarations (evidence the server records but does not gate on).
 *
 * WHAT IS NOT HERE ANY MORE. There is no `password`, because there is no
 * password: the login is a mobile number and a six-digit SMS code. There is no
 * `mother_name`, `marital_status` or `occupation` either — they were collected
 * and never read. THE COLUMNS STILL EXIST AND ARE STILL NULLABLE; only the form
 * stopped asking, so every stored answer is intact and `register_member` still
 * accepts all three if an older client sends them.
 *
 * Pure module: no I/O, no React, no Supabase. The existence of a sponsor or a
 * placement is a server question answered by `rpc('validate_sponsor')` and
 * `rpc('validate_placement')`; this file only checks that a Member ID is shaped
 * like one.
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

/** A bank account number: 9–18 digits, which covers every Indian bank. */
export const BANK_ACCOUNT_SHAPE = /^[0-9]{9,18}$/

/**
 * R14.10: a single `@`, a non-empty local part, and a dotted domain part.
 *
 * Deliberately not an RFC 5322 parser. The purpose of the rule is to catch a
 * typo before anything is sent to the address; the authoritative check is
 * whether it can receive mail, which no regex can answer.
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
 * country.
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

/**
 * Mask a ten-digit number for the "code sent to" line on the verify screen.
 *
 * `+91 98XXXXX210`. Shows enough for the applicant to recognise their own
 * number and catch a mistyped one, without printing it in full on a screen
 * somebody may be looking over their shoulder at.
 *
 * @param {string} mobile
 * @returns {string}
 */
export function maskMobile(mobile) {
  const digits = String(mobile ?? '').replace(/\D/g, '').slice(-10)
  if (digits.length < 10) return `${PHONE_COUNTRY_CODE} ${digits}`

  return `${PHONE_COUNTRY_CODE} ${digits.slice(0, 2)}XXXXX${digits.slice(7)}`
}

/* -------------------------------------------------------------------------- */
/* The enumerations                                                           */
/* -------------------------------------------------------------------------- */

export const MINIMUM_AGE_YEARS = 18

export const GENDERS = Object.freeze(['male', 'female', 'other'])
export const LEGS = Object.freeze(['left', 'right'])

/**
 * `marital_status` still has its column and its CHECK, and the form no longer
 * asks. Kept exported because `members_marital_status_values` is still live and
 * an admin screen that ever edits the field needs the same three values.
 */
export const MARITAL_STATUSES = Object.freeze(['single', 'married', 'other'])

/**
 * The 28 states and 8 union territories, as the Government of India lists them.
 *
 * A dropdown rather than a free-text box because `state` is what a payout
 * address and any future GST handling are keyed on, and "Odisha" / "Orissa" /
 * "ODISHA" / "odisa" are four rows that need reconciling by hand later. Stored
 * verbatim as the label — there is no code column on `members` and inventing one
 * here would mean a lookup table the database does not have.
 */
export const INDIAN_STATES = Object.freeze([
  'Andhra Pradesh',
  'Arunachal Pradesh',
  'Assam',
  'Bihar',
  'Chhattisgarh',
  'Goa',
  'Gujarat',
  'Haryana',
  'Himachal Pradesh',
  'Jharkhand',
  'Karnataka',
  'Kerala',
  'Madhya Pradesh',
  'Maharashtra',
  'Manipur',
  'Meghalaya',
  'Mizoram',
  'Nagaland',
  'Odisha',
  'Punjab',
  'Rajasthan',
  'Sikkim',
  'Tamil Nadu',
  'Telangana',
  'Tripura',
  'Uttar Pradesh',
  'Uttarakhand',
  'West Bengal',
  'Andaman and Nicobar Islands',
  'Chandigarh',
  'Dadra and Nagar Haveli and Daman and Diu',
  'Delhi',
  'Jammu and Kashmir',
  'Ladakh',
  'Lakshadweep',
  'Puducherry',
])

/** Nominee relationships, same reasoning as the state list. */
export const NOMINEE_RELATIONS = Object.freeze([
  'Spouse',
  'Son',
  'Daughter',
  'Father',
  'Mother',
  'Brother',
  'Sister',
  'Other',
])

/**
 * The version of the Distributor Agreement the form currently shows.
 *
 * Sent with the payload and stored on the member row, so a dispute about what
 * somebody agreed to has an answer. BUMP THIS WHENEVER THE AGREEMENT CHANGES —
 * a stored version that does not match the document a member actually saw is
 * worse than no version at all, because it looks like evidence.
 */
export const TERMS_VERSION = '2026-12-01'

/* -------------------------------------------------------------------------- */
/* The field table                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Every field the registration form collects, in the DOM order it declares them.
 *
 * `focusFirstError` walks this list to decide where focus lands, so THE ORDER IS
 * BEHAVIOUR rather than documentation: a field in the wrong position here sends
 * focus to the wrong control on a failed submit. It is also what builds the empty
 * form state.
 *
 * There is no `password` and no `otp`. The password is gone from the product. The
 * OTP is not a registration field: it is collected on a second screen that only
 * exists after this one has been submitted and an SMS has been sent, so it has
 * its own validation.
 */
export const REGISTRATION_FIELDS = Object.freeze([
  // 1. Your sponsor & placement
  'sponsor_code',
  'placement_code',
  'intended_leg',
  // 2. About you
  'full_name',
  'father_name',
  'dob',
  'gender',
  // 3. Contact
  'mobile',
  'email',
  'address',
  'city',
  'state',
  'pincode',
  // 4. Tax
  'pan',
  // 5. Nominee
  'nominee_name',
  'nominee_relation',
  'nominee_dob',
  // 6. Bank details
  'bank_account_holder',
  'bank_name',
  'bank_account',
  'bank_account_confirm',
  'bank_ifsc',
  // 7. Declarations
  'accept_terms',
  'accept_single_id',
])

/**
 * The two checkboxes, which hold a boolean rather than a string.
 *
 * `normalise` maps them to `'true'` or `''` so that every other mechanism in
 * this file — the required-field test, the payload builder, `EMPTY_REGISTRATION`
 * — keeps treating "empty string means absent" as the only rule it needs to
 * know. The alternative was a second code path for two fields.
 */
export const CHECKBOX_FIELDS = Object.freeze(['accept_terms', 'accept_single_id'])

/**
 * R14.2: the fields a registration cannot be submitted without.
 *
 * TWELVE, PLUS THE TWO DECLARATIONS. `placement_code` is NOT on the list and
 * that is the point of the feature: leaving it blank means "put me directly
 * under my sponsor", which is what most registrants want and what every
 * registration did before the field existed.
 *
 * `email` is not on it either — it stopped being the login, nothing is sent to
 * it, and a distributor without one is a normal distributor. The bank section is
 * entirely optional, because it is not needed until the first payout.
 */
export const REQUIRED_FIELDS = Object.freeze([
  'sponsor_code',
  'intended_leg',
  'full_name',
  'father_name',
  'dob',
  'gender',
  'mobile',
  'address',
  'city',
  'state',
  'pincode',
  'pan',
  'accept_terms',
  'accept_single_id',
])

/**
 * Fields that never reach the server.
 *
 * `bank_account_confirm` is a typo check, not a fact: sending it would store the
 * account number twice with nothing keeping the copies in step. The two
 * declaration checkboxes are replaced in the payload by
 * `declarations_accepted` + `terms_version`, which is what `register_member`
 * reads — a boolean and a version string are evidence; two checkbox states are
 * UI.
 */
export const CLIENT_ONLY_FIELDS = Object.freeze([
  'bank_account_confirm',
  'accept_terms',
  'accept_single_id',
])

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
 * `register_member` upper-cases the sponsor code, the placement code, the PAN
 * and the IFSC, lower-cases the leg, gender and email, strips every non-digit
 * from the mobile, and trims everything else. Validating the raw input instead
 * would reject `jee100002` and ` ABCDE1234F `, both of which the database
 * accepts.
 *
 * @param {string} field
 * @param {unknown} value
 * @returns {string} Always a string — `'true'` / `''` for a checkbox.
 */
export function normalise(field, value) {
  if (CHECKBOX_FIELDS.includes(field)) {
    return value === true || value === 'true' ? 'true' : ''
  }

  const text = value == null ? '' : String(value)

  switch (field) {
    case 'mobile':
    case 'pincode':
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
 * @param {Record<string, unknown>} values Raw field values, straight from state.
 * @param {{ today?: Date }} [options]     Injected clock, so the 18-year rule is
 *                                         testable without faking global time.
 * @returns {Record<string, string>}       field -> message; empty when valid.
 */
export function validateRegistration(values = {}, { today = new Date() } = {}) {
  const errors = {}
  const value = (field) => normalise(field, values[field])

  /* ---- 1. Sponsor and placement --------------------------------------- */

  const sponsorCode = value('sponsor_code')
  if (!sponsorCode) {
    errors.sponsor_code = 'Please enter your sponsor’s Member ID.'
  } else if (!MEMBER_CODE_SHAPE.test(sponsorCode)) {
    errors.sponsor_code = 'A Member ID looks like JEE100001 — JEE followed by six digits.'
  }

  // OPTIONAL, but shaped when given. Whether it is actually inside the sponsor's
  // downline is a server question — `validate_placement` — because it is a
  // question about the tree and not about the string.
  //
  // Naming the sponsor as the placement is legal and `placement_is_eligible`
  // accepts it, so there is no rule against it here either.
  const placementCode = value('placement_code')
  if (placementCode && !MEMBER_CODE_SHAPE.test(placementCode)) {
    errors.placement_code = 'A Member ID looks like JEE100001 — JEE followed by six digits.'
  }

  const leg = value('intended_leg')
  if (!leg || !LEGS.includes(leg)) {
    errors.intended_leg = 'Please choose Left or Right.'
  }

  /* ---- 2. About you ---------------------------------------------------- */

  const fullName = value('full_name')
  if (!fullName) {
    errors.full_name = 'Please enter your full name, exactly as it appears on your PAN.'
  } else if (fullName.length < 2) {
    errors.full_name = 'That name looks too short.'
  }

  if (!value('father_name')) {
    errors.father_name = 'Please enter your father’s or spouse’s name.'
  }

  const dob = value('dob')
  if (!dob) {
    errors.dob = 'Please enter your date of birth.'
  } else if (!isCalendarDate(dob)) {
    errors.dob = 'Enter a date as YYYY-MM-DD.'
  } else if (dob > latestAdultDob(today)) {
    errors.dob = `You must be at least ${MINIMUM_AGE_YEARS} years old to register.`
  }

  const gender = value('gender')
  if (!gender) {
    errors.gender = 'Please choose an option.'
  } else if (!GENDERS.includes(gender)) {
    errors.gender = 'Please choose one of the listed options.'
  }

  /* ---- 3. Contact ------------------------------------------------------ */

  // THE LOGIN. Validated on the digits alone, so `+91 98765 43210` and
  // `09876543210` both pass: `normalise` strips the punctuation and `toE164`
  // strips a country code or trunk prefix before GoTrue sees it.
  const mobile = value('mobile')
  if (!mobile) {
    errors.mobile = 'Please enter your mobile number — it is how you will sign in.'
  } else if (!MOBILE_SHAPE.test(mobile)) {
    errors.mobile = 'Enter a 10-digit Indian mobile number, without the +91.'
  }

  const email = value('email')
  if (email && !EMAIL_SHAPE.test(email)) {
    errors.email = 'Enter an email address like name@example.com, or leave it blank.'
  }

  if (!value('address')) {
    errors.address = 'Please enter your address.'
  }

  if (!value('city')) {
    errors.city = 'Please enter your city or town.'
  }

  const state = value('state')
  if (!state) {
    errors.state = 'Please choose your state.'
  } else if (!INDIAN_STATES.includes(state)) {
    errors.state = 'Please choose one of the listed states.'
  }

  const pincode = value('pincode')
  if (!pincode) {
    errors.pincode = 'Please enter your PIN code.'
  } else if (!PINCODE_SHAPE.test(pincode)) {
    errors.pincode = 'A PIN code is exactly 6 digits.'
  }

  /* ---- 4. Tax ---------------------------------------------------------- */

  const pan = value('pan')
  if (!pan) {
    errors.pan = 'Please enter your PAN.'
  } else if (!PAN_SHAPE.test(pan)) {
    errors.pan = 'A PAN looks like ABCDE1234F — five letters, four digits, one letter.'
  }

  /* ---- 5. Nominee — all optional --------------------------------------- */

  const nomineeRelation = value('nominee_relation')
  if (nomineeRelation && !NOMINEE_RELATIONS.includes(nomineeRelation)) {
    errors.nominee_relation = 'Please choose one of the listed options.'
  }

  // No age rule: a nominee is routinely a child, and `members` has no CHECK on
  // `nominee_dob`. Only the format.
  const nomineeDob = value('nominee_dob')
  if (nomineeDob && !isCalendarDate(nomineeDob)) {
    errors.nominee_dob = 'Enter a date as YYYY-MM-DD.'
  }

  /* ---- 6. Bank — optional, but coherent when started ------------------- */

  const account = value('bank_account')
  const accountConfirm = value('bank_account_confirm')

  if (account && !BANK_ACCOUNT_SHAPE.test(account)) {
    errors.bank_account = 'An account number is between 9 and 18 digits.'
  }

  // The match is checked whenever EITHER box has something in it, so clearing
  // one of a matching pair is caught rather than silently accepted.
  if ((account || accountConfirm) && account !== accountConfirm) {
    errors.bank_account_confirm = 'The two account numbers do not match.'
  }

  const ifsc = value('bank_ifsc')
  if (ifsc && !IFSC_SHAPE.test(ifsc)) {
    errors.bank_ifsc = 'An IFSC is 11 characters, like HDFC0001234.'
  }

  /* ---- 7. Declarations ------------------------------------------------- */

  if (value('accept_terms') !== 'true') {
    errors.accept_terms =
      'Please confirm you have read and agree to the Distributor Agreement, Terms & Conditions and Business Plan.'
  }

  if (value('accept_single_id') !== 'true') {
    errors.accept_single_id = 'Please confirm you hold only one Jeevon ID.'
  }

  return errors
}

/* -------------------------------------------------------------------------- */
/* The payload                                                                */
/* -------------------------------------------------------------------------- */

/**
 * The payload `register_member` reads, built from validated form values.
 *
 * This becomes `options.data` on `signInWithOtp`, which GoTrue writes to
 * `auth.users.raw_user_meta_data`, which the `on_auth_user_created` trigger
 * passes straight to `register_member`. So the keys here are the database's own
 * payload keys and nothing in between renames them.
 *
 * THE THREE KEYS THAT ARE NOT FORM FIELDS:
 *
 *   declarations_accepted  `'true'` only when BOTH checkboxes are ticked.
 *                          `register_member` turns it into
 *                          `declarations_accepted_at = now()`, so the timestamp
 *                          is the server's rather than the browser's — a clock
 *                          the registrant can set is not evidence.
 *   terms_version          the constant this build rendered the links with.
 *   placement_code         a form field, but worth naming here: it is omitted
 *                          when blank, and `register_member` stores NULL, which
 *                          is what makes the walk start at the sponsor.
 *
 * `mobile` is in the payload and `register_member` IGNORES it, deriving the
 * stored number from `auth.users.phone` instead. That is not an oversight worth
 * tidying: the form is not the authority on which handset answered the OTP. It
 * is sent so `raw_user_meta_data` records what the registrant typed, which is
 * where a support conversation about a mistyped number starts.
 *
 * Empty optional fields are OMITTED rather than sent as `''`, so the database
 * stores NULL by `nullif(btrim(...), '')` agreeing with us rather than by
 * cleaning up after us.
 *
 * @param {Record<string, unknown>} values
 * @returns {Record<string, string>}
 */
export function buildRegistrationPayload(values = {}) {
  const payload = {}

  for (const field of REGISTRATION_FIELDS) {
    if (CLIENT_ONLY_FIELDS.includes(field)) continue

    const normalised = normalise(field, values[field])
    if (normalised !== '') payload[field] = normalised
  }

  const accepted =
    normalise('accept_terms', values.accept_terms) === 'true' &&
    normalise('accept_single_id', values.accept_single_id) === 'true'

  if (accepted) {
    payload.declarations_accepted = 'true'
    payload.terms_version = TERMS_VERSION
  }

  return payload
}
