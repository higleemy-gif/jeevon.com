/**
 * One place where an error becomes a sentence a member can act on.
 *
 * Every error the Phase 1 database raises deliberately carries a stable
 * five-character SQLSTATE in the custom `JV` class, because the code is the only
 * part of a Postgres error that does not move: message wording changes between
 * releases and is translated by `lc_messages`, while the SQLSTATE does not.
 *
 * So `messageFor` branches on `error.code` and never on `error.message`. The one
 * exception is `error.hint`, which `JV210` uses to distinguish its two faces —
 * a used E-PIN from a blocked one — because both are the same refusal with
 * different remedies.
 *
 * PostgREST forwards the PostgreSQL error structure as JSON and derives an HTTP
 * status from the SQLSTATE, assigning 400 to every class it does not know. A
 * `JV` code is in that bucket, so it arrives as a 400 whose body carries
 * `{ code, message, details, hint }`, and supabase-js surfaces it as a
 * `PostgrestError` whose `.code` is exactly the raised code.
 * See https://docs.postgrest.org/en/stable/references/errors.html
 */

/** Shown when nothing else matches, so no call site ever renders `undefined`. */
export const GENERIC_MESSAGE =
  'Something went wrong. Please try again, and contact Jeevon support if it keeps happening.'

/**
 * One message, two sources: `JV102` is our pre-check inside `register_member`
 * and `phone_exists` / `user_already_exists` is GoTrue's own refusal. Same
 * remedy, same string.
 */
const PHONE_TAKEN = 'That mobile number is already registered. Sign in instead.'

/**
 * The email is no longer a login, so this one does NOT say "try signing in
 * instead" — there is nothing to sign in with. The remedy is a different
 * address, or none at all, because the field is optional.
 */
const EMAIL_TAKEN =
  'That email address is already on another member’s account. Use a different one, or leave the field blank.'

/**
 * `JV102` covers both identities and arrives without telling us which.
 *
 * `register_member` raises it for a duplicate `mobile` and for a duplicate
 * `email`, distinguished by the error's `column` — which PostgREST does not
 * forward, and which GoTrue does not forward either, because both JV102s are
 * raised inside the `auth.users` trigger and come back wrapped as
 * `unexpected_failure`. So rather than guess, the message names both and gives
 * the remedy for each. Honest, and it reaches a browser roughly never: the
 * duplicate number is refused by `phone_exists` one layer earlier.
 */
const IDENTITY_TAKEN =
  'That mobile number or email address is already registered. Sign in with your number, or register with a different one.'

/** `JV101` and `JV300` are the same mistake seen from two layers. */
const CHOOSE_A_LEG = 'Please choose Left or Right.'

/**
 * `JV103` — the Placement ID names somebody who is not the sponsor and not
 * inside the sponsor's downline, or who is not in the tree at all, or who does
 * not exist.
 *
 * ONE MESSAGE FOR ALL FOUR, matching what `validate_placement` discloses: it
 * returns zero rows for every one of them, so the form cannot tell them apart
 * and must not pretend to. Saying "that member is not in your sponsor's team"
 * when the real answer is "no such Member ID" is a small inaccuracy; saying "no
 * such Member ID" when the real answer is "they exist but are in a different
 * team" would be an enumeration oracle for the whole company directory.
 */
const PLACEMENT_NOT_IN_TEAM =
  'This Placement ID is not in your sponsor’s team. Leave it blank to join directly under your sponsor.'

const SUPPORT_HINT = 'Please contact Jeevon support.'

/**
 * The taxonomy. Frozen so a call site cannot mutate the message it just read.
 *
 * Grouped by the digit scheme the migration uses: `JV0xx` cross-cutting,
 * `JV10x` registration input, `JV1(1-4)x` invariant triggers, `JV2xx` E-PIN and
 * member state, `JV3xx` placement resolution.
 */
export const MESSAGES = Object.freeze({
  /* ---- JV0xx — authorisation, rate limiting, account state ------------- */
  JV002: 'You need administrator privileges to do that.',
  JV003: 'Too many lookups just now. Please wait a minute and try again.',
  JV004: `Your account has been blocked. ${SUPPORT_HINT}`,

  /* ---- JV10x — registration input validation --------------------------- */
  // These four are raised inside the `auth.users` trigger, so GoTrue wraps them
  // in its own 500 and they rarely reach the browser with their own code. They
  // are mapped anyway: the SQL tests assert on them directly, and a developer
  // reading the Postgres log needs the same string the UI would have shown.
  JV100: 'That Sponsor ID is not a valid active sponsor.',
  JV101: CHOOSE_A_LEG,
  JV102: IDENTITY_TAKEN,
  JV103: PLACEMENT_NOT_IN_TEAM,
  JV104: 'We could not issue a Member ID just now. Please try again.',
  JV105: 'That PAN is already registered to a Jeevon member. One Jeevon ID per PAN.',

  /* ---- JV11x — one code per non-editable `members` column --------------- */
  // JV110 sponsor_id          JV114 activated_pin
  // JV111 placement_parent_id JV115 member_code
  // JV112 leg                 JV116 auth_user_id
  // JV113 status              JV117 mobile
  //
  // JV118 intended_placement_id, added by
  //       20261201000000_registration_placement.sql. Frozen once activated, like
  //       JV111 and JV112 — by then the preference has been resolved into a slot.
  //
  // JV117 named `email` until 20261128010000_identity_fixes.sql, which swapped
  // the two: the mobile number became the login identity and was frozen, and
  // the email became an optional profile field a member may edit. One message
  // covers every code in this range, so nothing here had to move with it — but
  // the mapping above is what a developer reads to find the column.
  JV110: 'That field cannot be changed from your account.',
  JV111: 'That field cannot be changed from your account.',
  JV112: 'That field cannot be changed from your account.',
  JV113: 'That field cannot be changed from your account.',
  JV114: 'That field cannot be changed from your account.',
  JV115: 'That field cannot be changed from your account.',
  JV116: 'That field cannot be changed from your account.',
  JV117: 'That field cannot be changed from your account.',
  JV118: 'That field cannot be changed from your account.',

  /* ---- JV12x — the remaining invariant triggers ------------------------- */
  JV120: "An E-PIN's code and batch cannot be changed.",
  JV121: "That E-PIN's status cannot be changed.",
  JV122: 'PIN history cannot be edited.',
  JV123: 'That placement would create a loop in the tree.',
  JV124: 'A member cannot be activated without a consumed E-PIN.',

  /* ---- JV21x — E-PIN state --------------------------------------------- */
  // JV210 is resolved through `HINT`, below, not here.
  JV211: 'That E-PIN has expired. Please use another E-PIN or request a new one.',
  JV212: 'That E-PIN is not in your PIN Wallet.',
  JV213: 'We could not find that E-PIN.',

  /* ---- JV22x — member activation state --------------------------------- */
  JV220: 'Your account is already active.',
  JV221:
    'An unused E-PIN is required. None is available in this member’s wallet or in Admin Stock.',

  /* ---- JV23x — transfer ------------------------------------------------ */
  JV230: 'No member holds that Member ID.',
  JV231: 'You cannot transfer E-PINs to yourself.',
  JV232:
    'Some of the selected E-PINs are no longer available to transfer. Nothing was transferred.',

  /* ---- JV24x — PIN requests -------------------------------------------- */
  JV240: 'Please request between 1 and 100 E-PINs.',
  JV241: 'You already have a PIN request pending. Please wait for it to be handled.',
  JV242: 'That request has already been handled.',

  /* ---- JV25x — administrative E-PIN management ------------------------- */
  JV250: 'Only an unused E-PIN can be blocked.',
  JV251: 'Select at least one E-PIN to delete.',

  /* ---- JV26x — administrative member deletion -------------------------- */
  JV260: 'The network root cannot be deleted.',
  JV261:
    'This member still has people placed under or referred by them. Remove or reassign those first.',

  /* ---- JV3xx — placement resolution ------------------------------------ */
  JV300: CHOOSE_A_LEG,
  JV301: `This account has no sponsor, so a placement cannot be resolved. ${SUPPORT_HINT}`,
  JV310: `We could not resolve a placement in this leg. ${SUPPORT_HINT}`,
  JV311: 'Another member took that position while we were placing you. Please try activating again.',

  /* ---- Standard SQLSTATEs, where Postgres already says the right thing -- */
  // 42501 is Decision 5's column-privilege denial: a member naming a column the
  // `authenticated` role cannot update. 23505 and 23503 mean a backstop index or
  // an ON DELETE RESTRICT reference fired, which should not be reachable from
  // the UI — if one surfaces, a guard inside an RPC was bypassed.
  // Quoted, because a SQLSTATE is five characters from [0-9A-Z] and `42P17` is
  // not a legal bare identifier. Quoting all four keeps one spelling rule.
  '42501': 'That change is not allowed from your account.',
  '23505': 'That value is already taken. Please refresh and try again.',
  '23503': 'Something else in the system still refers to that record, so it cannot be changed.',
  '42P17': GENERIC_MESSAGE,

  /* ---- PostgREST ------------------------------------------------------- */
  PGRST301: 'Your session has expired. Please sign in again.',

  /* ---- GoTrue — phone OTP ---------------------------------------------- */
  // The login is a mobile number and a six-digit SMS code, so these are the
  // codes a member actually meets. Every one of them is a real GoTrue error
  // code, not a message match: see
  // https://supabase.com/docs/guides/auth/debugging/error-codes

  // The number already has an account. GoTrue refuses before our trigger runs.
  phone_exists: PHONE_TAKEN,
  user_already_exists: PHONE_TAKEN,

  // Kept although the email provider is disabled: `members_email_key` still
  // refuses a second member the same optional address, and a stack with the
  // email provider left on would surface the collision under this code.
  email_exists: EMAIL_TAKEN,

  // The code was wrong, or it was right an hour ago. GoTrue returns
  // `otp_expired` for both a stale code and a mistyped one, and that conflation
  // is helpful here rather than vague: either way the remedy is a fresh code.
  otp_expired: 'That code is wrong or has expired. Ask for a new one and try again.',

  // `signInWithOtp` with `shouldCreateUser: false` for a number that has no
  // account returns this code, as does an SMS provider that is switched off.
  // `LoginPage` handles the first meaning itself — it is the only caller that
  // can be in that situation — so this string covers the second.
  otp_disabled: `We could not send a code to that number just now. ${SUPPORT_HINT}`,
  phone_provider_disabled: `Phone sign-in is not available just now. ${SUPPORT_HINT}`,

  // Twilio refused the message or failed to accept it.
  sms_send_failed: `We could not send the code to that number. Check the number, then try again. ${SUPPORT_HINT}`,

  // The two rate limits, which are different problems with different waits: one
  // number asking repeatedly, versus one browser asking repeatedly.
  over_sms_send_rate_limit:
    'We have sent several codes to that number already. Please wait a few minutes before asking for another.',
  over_request_rate_limit: 'Too many attempts just now. Please wait a minute and try again.',

  // The phone was never confirmed, so the account is half-made: ask for a code
  // and verify it, which is the same thing as signing in.
  phone_not_confirmed: 'That number has not been confirmed yet. Ask for a code to finish signing in.',

  // A number GoTrue cannot parse. The form's own 10-digit rule catches this
  // first, so reaching it means the number got past `toE164` malformed.
  validation_failed: 'That mobile number does not look right. Enter 10 digits, without the +91.',

  signup_disabled: `New registrations are closed just now. ${SUPPORT_HINT}`,

  // GoTrue wraps any exception out of `on_auth_user_created` in this one code,
  // which is why Decision 2 pre-checks every failure a real registrant can hit.
  unexpected_failure:
    'We could not complete your registration. Please check your details and try again.',
})

/**
 * What `LoginPage` says when the number has no account.
 *
 * Exported rather than mapped onto `otp_disabled` in `MESSAGES`, because that
 * code has two meanings and only the caller knows which one applies: a page
 * that passed `shouldCreateUser: false` is being told "no such user", while any
 * other caller is being told "the SMS provider is off".
 *
 * NOTE, since R4.7 said the opposite for passwords: this message IS an account
 * enumeration oracle, and that is now a deliberate trade. With a password form,
 * one message for two failures cost nothing. With an OTP there is no second
 * secret to be vague about — the alternative is telling an unregistered visitor
 * that a code is on its way, then leaving them on a verify screen waiting for
 * an SMS that will never arrive, with no way to tell that from a slow network.
 * Naming the real problem is worth more than hiding which numbers are members.
 */
export const NUMBER_NOT_REGISTERED = 'This number is not registered.'

/** The two faces of `JV210`, told apart by the error's `HINT`. */
const JV210_BY_HINT = Object.freeze({
  used: 'That E-PIN has already been used. Please choose another one.',
  blocked: `That E-PIN has been blocked. ${SUPPORT_HINT}`,
})

/** Shown when the request never reached Supabase at all. */
export const NETWORK_MESSAGE =
  'We could not reach Jeevon just now. Please check your connection and try again.'

/** Shown when a `kyc` upload is refused by a storage policy. */
export const STORAGE_REFUSED_MESSAGE =
  'That upload was refused. Check the file is a JPEG, PNG or PDF under 5 MB, and that you have fewer than 10 documents stored.'

/**
 * Codes that end the session rather than the request. `onJvError` in
 * `AuthProvider` routes these into `signOut`; a form must not render them,
 * because the member is about to be moved to `/login`.
 */
export const SESSION_FATAL_CODES = Object.freeze(['JV004', 'PGRST301'])

/**
 * Codes that mean "not allowed", shown in place with the session kept rather
 * than redirecting anywhere. R2.4's requirement for `/admin`, and the right
 * behaviour everywhere else.
 */
export const AUTHORISATION_CODES = Object.freeze(['JV002', '42501'])

/**
 * Codes where repeating the identical request can succeed. Nothing in Phase 1
 * retries automatically — an activation is the one operation where a silent
 * retry loop is the worst behaviour if the diagnosis is wrong, because the
 * member cannot tell how many PINs they just spent. The list exists so a message
 * can honestly say "try again".
 */
export const RETRYABLE_CODES = Object.freeze(['JV003', 'JV104', 'JV311'])

/** `true` when `error` should take the session down. */
export function isSessionFatal(error) {
  return SESSION_FATAL_CODES.includes(codeOf(error))
}

/** `true` when `error` is a refusal to be rendered in place, with no redirect. */
export function isAuthorisationError(error) {
  return AUTHORISATION_CODES.includes(codeOf(error))
}

/** `true` when repeating the identical request can succeed. */
export function isRetryable(error) {
  return RETRYABLE_CODES.includes(codeOf(error))
}

/**
 * Which REGISTRATION FORM FIELD a server error belongs under.
 *
 * The values are `validate.js` field names — the keys the form's state, its
 * `name` attributes and `focusFirstError` all use — and NOT the `members` column
 * names the database raises `column` with. The two differ exactly where the form
 * collects a Member ID and the table stores a uuid:
 *
 *   database column         form field
 *   sponsor_id              sponsor_code
 *   intended_placement_id   placement_code
 *
 * KEYED ON THE CODE AND NOT ON `error.column`, which is the whole reason this
 * table exists. Postgres attaches `column` to every field-scoped raise, but
 * PostgREST does not forward it and GoTrue does not either — so by the time an
 * error reaches the browser the five-character SQLSTATE is the only part of it
 * that still identifies the field. See this module's header.
 *
 * `JV102` IS DELIBERATELY ABSENT. It is raised for a duplicate mobile AND for a
 * duplicate email, distinguished only by the `column` that does not survive the
 * trip, so there is no honest single field to put it under. `IDENTITY_TAKEN`
 * names both instead, and the form shows it at the top rather than against a
 * field it might be guessing wrong.
 *
 * @param {unknown} error
 * @returns {string|null} A `validate.js` field name, or null when the error is
 *                        not field-scoped (or is scoped ambiguously).
 */
export const FIELD_FOR_CODE = Object.freeze({
  JV100: 'sponsor_code',
  JV101: 'intended_leg',
  JV103: 'placement_code',
  JV105: 'pan',

  // JV3xx are raised by `resolve_placement` at ACTIVATION, not at registration,
  // so they reach a logged-in member on the dashboard rather than this form.
  // Mapped anyway: the fields exist on the activation panel too, and an
  // unmapped code there would render at the top with no field highlighted.
  JV300: 'intended_leg',
  JV301: 'sponsor_code',
})

export function fieldFor(error) {
  const code = codeOf(error)
  return Object.hasOwn(FIELD_FOR_CODE, code) ? FIELD_FOR_CODE[code] : null
}

/**
 * The code this error should be looked up by, as a string.
 *
 * supabase-js spells it `code` on a `PostgrestError`, `code` on an `AuthError`
 * and `status`/`statusCode` on a `StorageError`, and a thrown `TypeError` from
 * `fetch` has none of them. Normalised to a string because the standard
 * SQLSTATEs are numeric-looking (`42501`) while the `JV` ones are not.
 */
function codeOf(error) {
  if (!error) return ''
  const code = error.code ?? error.error_code ?? error.errorCode
  return code == null ? '' : String(code)
}

/** `true` when the request never got an answer, so retrying is worthwhile. */
function isNetworkFailure(error) {
  if (!error) return false
  // supabase-js wraps a failed `fetch` as `AuthRetryableFetchError`, and
  // postgrest-js rethrows the `TypeError` with no code at all.
  if (error.name === 'AuthRetryableFetchError' || error.name === 'TypeError') return true
  return codeOf(error) === '' && error.status === 0
}

/**
 * Turn any error from any layer into one sentence for a member to read.
 *
 * @param {unknown} error        A `PostgrestError`, `AuthError`, `StorageError`,
 *                               a thrown `TypeError` from `fetch`, or null.
 * @returns {string}             Never empty, never `undefined`.
 */
export function messageFor(error) {
  if (!error) return GENERIC_MESSAGE

  const code = codeOf(error)

  // The only error whose text depends on more than its code.
  if (code === 'JV210') {
    return JV210_BY_HINT[error.hint] ?? JV210_BY_HINT.used
  }

  if (Object.hasOwn(MESSAGES, code)) return MESSAGES[code]

  if (isNetworkFailure(error)) return NETWORK_MESSAGE

  // A storage policy refusal arrives as a bare 403 with no code of its own.
  if (Number(error.status ?? error.statusCode) === 403) return STORAGE_REFUSED_MESSAGE

  return GENERIC_MESSAGE
}
