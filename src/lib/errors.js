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
 * and `user_already_exists` is GoTrue's own refusal. Same remedy, same string.
 */
const EMAIL_TAKEN = 'That email address is already registered. Try signing in instead.'

/** `JV101` and `JV300` are the same mistake seen from two layers. */
const CHOOSE_A_LEG = 'Please choose Left or Right.'

const SUPPORT_HINT = 'Please contact Jeevon support.'

/**
 * The taxonomy. Frozen so a call site cannot mutate the message it just read.
 *
 * Grouped by the digit scheme the migration uses: `JV0xx` cross-cutting,
 * `JV10x` registration input, `JV1(1-4)x` invariant triggers, `JV2xx` E-PIN and
 * member state, `JV3xx` placement resolution, `JV4xx` weekly payouts.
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
  JV102: EMAIL_TAKEN,
  // JV103 and JV105 are raised by `register_member` inside the `auth.users`
  // trigger, so like the four around them they normally reach the browser as
  // GoTrue's `unexpected_failure`. The form's own pre-checks — the Placement ID
  // lookup through `validate_placement`, and the PAN format rule — are what a
  // real applicant hits instead. Mapped anyway, for the SQL tests and the log.
  JV103: 'That Placement ID is not in your sponsor’s team. Check it with the person who referred you.',
  JV104: 'We could not issue a Member ID just now. Please try again.',
  JV105: 'That PAN is already registered to a Jeevon member. Each member may hold only one ID per PAN.',

  /* ---- JV11x — one code per non-editable `members` column --------------- */
  // JV110 sponsor_id          JV114 activated_pin
  // JV111 placement_parent_id JV115 member_code
  // JV112 leg                 JV116 auth_user_id
  // JV113 status              JV117 email
  //                           JV118 intended_placement_id
  JV110: 'That field cannot be changed from your account.',
  JV111: 'That field cannot be changed from your account.',
  JV112: 'That field cannot be changed from your account.',
  JV113: 'That field cannot be changed from your account.',
  JV114: 'That field cannot be changed from your account.',
  JV115: 'That field cannot be changed from your account.',
  JV116: 'That field cannot be changed from your account.',
  JV117: 'That field cannot be changed from your account.',
  // The placement request, once activation has resolved it into a real slot.
  // Worded for the admin console, which is the only place it can be reached.
  JV118: 'This member has already been placed, so the placement they asked for can no longer be changed.',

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

  /* ---- JV4xx — the weekly payout run (Phase 2a) ------------------------ */
  // All four are administrator-facing: they are raised by the `admin_*` payout
  // functions and nothing a member can reach returns them. They are mapped here
  // anyway, and worded as instructions rather than diagnoses, because the admin
  // console renders them in the same panel every other error lands in.
  JV400: 'A payout week starts on a Monday. Please pick the Monday of the week you mean.',
  JV401:
    'That week has not finished yet. Payouts can only be created once the week has closed on Sunday night.',
  JV402: 'Only a pending payout can be cancelled.',
  JV410: 'Select at least one pending payout and enter the bank reference (UTR).',
  // Raised when a retry has nothing to do: no unresolved income error for that
  // member, or no activation at all. Pressing Retry twice lands here, and the
  // honest answer is that the first press already dealt with it.
  JV411: 'There is nothing to retry for that member. It may already have been credited.',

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

  /* ---- GoTrue ---------------------------------------------------------- */
  user_already_exists: EMAIL_TAKEN,
  email_exists: EMAIL_TAKEN,
  // Deliberately one message for every way a sign-in can fail: unknown Member
  // ID, unknown email, wrong password. Telling them apart would turn the form
  // into an account-enumeration oracle, and Member IDs are sequential — so
  // "no such Member ID" would let anyone walk the range and learn who exists.
  // The Worker's /api/login route returns this same code for all three.
  invalid_credentials: 'That Member ID or email address and password do not match.',
  weak_password: 'Please choose a password of at least 8 characters.',
  over_request_rate_limit: 'Too many attempts just now. Please wait a minute and try again.',
  email_not_confirmed: 'Please confirm your email address before signing in.',
  same_password: 'Please choose a password you have not used before.',
  // GoTrue wraps any exception out of `on_auth_user_created` in this one code,
  // which is why Decision 2 pre-checks every failure a real registrant can hit.
  unexpected_failure:
    'We could not complete your registration. Please check your details and try again.',
})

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
