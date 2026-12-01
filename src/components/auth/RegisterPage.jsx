import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { supabase, isSupabaseConfigured } from '../../lib/supabase'
import { useAuth } from '../../hooks/useAuth'
import { LEGAL_DOCUMENTS } from '../../config/site'
import {
  EMPTY_REGISTRATION,
  GENDERS,
  INDIAN_STATES,
  LEGS,
  NOMINEE_RELATIONS,
  OTP_LENGTH,
  OTP_SHAPE,
  REGISTRATION_FIELDS,
  REQUIRED_FIELDS,
  buildRegistrationPayload,
  latestAdultDob,
  maskMobile,
  normalise,
  toE164,
  validateRegistration,
} from '../../lib/validate'
import { fieldFor, messageFor } from '../../lib/errors'
import { parseReferralParams } from '../../lib/referral'
import Field, { describedBy } from '../form/Field'
import {
  CONTROL_CLASSES,
  SELECT_CHEVRON_STYLE,
  SELECT_CLASSES,
  borderClasses,
} from '../form/controls'
import StatusRegion, { ErrorPanel, SuccessPanel } from '../form/StatusRegion'
import { focusFirstError } from '../form/focusFirstError'
import { AlertIcon, CheckCircleIcon, SpinnerIcon } from '../icons'
import AuthShell from './AuthShell'

/**
 * The public registration form.
 *
 * Registration writes a *lead*, not a member of the tree. It allocates a Member
 * ID, records the sponsor, the placement and the side the applicant asked for,
 * and stops there: `status` is `inactive`, there is no placement in the tree, and
 * no E-PIN has been spent. Placement happens at activation and nowhere else.
 * That is why there is no E-PIN field on this page and why the form says, in as
 * many words, that registering is free.
 *
 * The submit path is `supabase.auth.signInWithOtp()`, not an RPC.
 * `register_member` is not client-callable — `EXECUTE` is granted to no role —
 * because the auth user and the `members` row have to be created as one
 * all-or-nothing unit (R4.2). The only transaction that can hold both is
 * GoTrue's own insert into `auth.users`, so a trigger on that table calls
 * `register_member`, and this form's job is to put the sponsor, the placement,
 * the side and the profile into `options.data` where the trigger will find them.
 *
 * ── TWO STEPS, AND THE SECOND ONE IS NOT WHERE THE REGISTRATION HAPPENS ──────
 *
 * This is the one thing to understand before changing anything here.
 *
 * `signInWithOtp` with `shouldCreateUser: true` does not merely send a message.
 * For a number GoTrue has not confirmed, it runs its own sign-up internally:
 * `auth.users` is inserted, with `phone` and with `options.data` as
 * `raw_user_meta_data`, and THEN the OTP is sent. So the trigger fires — and the
 * Member ID is issued, and the `members` row exists — at step one, before anyone
 * has typed a code. Step two confirms the number and issues the session.
 *
 * That ordering is a gift rather than a problem, and the form is built around
 * it: EVERY WAY A REGISTRATION CAN BE REFUSED aborts GoTrue's insert and comes
 * back from step one, BEFORE an SMS has been paid for and before the applicant
 * has been moved to a screen that implies success. An ineligible sponsor, a
 * Placement ID outside the sponsor's team, a number or an email or a PAN already
 * registered — all of them fail here. By the time the code field appears, the
 * only thing that can still go wrong is the code.
 *
 * It is also why the form is not editable on step two. The values have already
 * been written. Leaving the fields live would let somebody change an answer that
 * is in the database and watch nothing happen to it.
 *
 * ── WHY THERE ARE THREE SERVER PRE-CHECKS AND NOT ONE ───────────────────────
 *
 * An error raised inside `register_member` is wrapped by GoTrue as a generic
 * `unexpected_failure`, so JV100, JV101, JV103 and JV105 never reach the browser
 * carrying their own code. The database is the authority and the pre-checks are
 * the usable message: `validate_sponsor` for the Sponsor ID, and
 * `validate_placement` for the Placement ID AND the free/taken state of both
 * slots under it. Submission is blocked until both answer.
 *
 * `fieldFor` exists for the residual case — a code that does survive the trip —
 * so a server refusal lands against the field it is about rather than only at
 * the top of the page.
 *
 * The submit handler has the same five steps as `OrderForm`'s, in the same
 * order: validate the whole form, `setErrors`, `focusFirstError` on failure, a
 * disabled `aria-busy` submit while in flight, and the outcome in the
 * `aria-live` region.
 */

/* -------------------------------------------------------------------------- */
/* The field table                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Every text, date, select and textarea control on the page, in DOM order.
 *
 * A table rather than two dozen hand-written blocks, because the thing that
 * matters about these fields is that they are wired up *identically* — the same
 * `aria-describedby` rule, the same `aria-invalid`, the same border states. Hand
 * writing them is a chance for one to be subtly different, and the one that is
 * different is the one a screen reader reads wrong.
 *
 * The order here must match `REGISTRATION_FIELDS` in `lib/validate.js`, because
 * that list is what `focusFirstError` walks.
 *
 * `autoComplete` is set per field because a long form that does not cooperate
 * with the browser's autofill is a form people abandon.
 *
 * Three controls are NOT in this table and are rendered by their own components,
 * because none of them is a single labelled input: the Position radio group
 * (`PositionChoice`, which also reports which slots are free), and the two
 * declaration checkboxes (`Declarations`).
 */
const SECTIONS = [
  {
    key: 'placement',
    title: 'Your sponsor & placement',
    blurb:
      'Who introduced you, and where in their team you will sit. If you are not sure about the Placement ID, leave it blank — you will join directly under your sponsor.',
    fields: [
      {
        name: 'sponsor_code',
        label: 'Sponsor ID',
        type: 'text',
        placeholder: 'JEE100001',
        autoComplete: 'off',
        hint: 'The Member ID of the person who introduced you. They earn the referral bonus.',
        uppercase: true,
      },
      {
        name: 'placement_code',
        label: 'Placement ID',
        type: 'text',
        placeholder: 'Same as sponsor',
        autoComplete: 'off',
        hint: 'The member you will sit directly under. Must be your sponsor or someone in their team.',
        uppercase: true,
      },
    ],
  },
  {
    key: 'about',
    title: 'About you',
    fields: [
      {
        name: 'full_name',
        label: 'Full name',
        type: 'text',
        placeholder: 'Ananya Sharma',
        autoComplete: 'name',
        hint: 'Exactly as it appears on your PAN.',
        span: true,
      },
      {
        name: 'father_name',
        label: 'Father’s / spouse’s name',
        type: 'text',
        autoComplete: 'off',
        span: true,
      },
      {
        name: 'dob',
        label: 'Date of birth',
        type: 'date',
        autoComplete: 'bday',
        hint: 'You must be at least 18 years old.',
        maxIsAdultDob: true,
      },
      {
        name: 'gender',
        label: 'Gender',
        type: 'select',
        placeholder: 'Select…',
        options: GENDERS,
        titleCaseOptions: true,
      },
    ],
  },
  {
    key: 'contact',
    title: 'Contact',
    fields: [
      {
        name: 'mobile',
        label: 'Mobile number',
        type: 'tel',
        placeholder: '98765 43210',
        // `tel-national`, not `tel`: the +91 is a fixed prefix outside the
        // input, so the browser must not autofill a full international number
        // into a field that would then carry the country code twice.
        autoComplete: 'tel-national',
        hint: 'This is your login. We’ll text a 6-digit code to it.',
        prefix: '+91',
        maxLength: 10,
        inputMode: 'numeric',
      },
      {
        name: 'email',
        label: 'Email address',
        type: 'email',
        placeholder: 'you@example.com',
        autoComplete: 'email',
        hint: 'Optional. You sign in with your mobile number, never with this.',
      },
      {
        name: 'address',
        label: 'Address',
        type: 'textarea',
        placeholder: 'Flat / house no, street, landmark',
        autoComplete: 'street-address',
        span: true,
      },
      { name: 'city', label: 'City', type: 'text', autoComplete: 'address-level2' },
      {
        name: 'state',
        label: 'State',
        type: 'select',
        placeholder: 'Select…',
        options: INDIAN_STATES,
      },
      {
        name: 'pincode',
        label: 'PIN code',
        type: 'text',
        placeholder: '560043',
        autoComplete: 'postal-code',
        inputMode: 'numeric',
        maxLength: 6,
      },
    ],
  },
  {
    key: 'tax',
    title: 'Tax',
    blurb: 'Jeevon can hold only one distributor ID per PAN.',
    fields: [
      {
        name: 'pan',
        label: 'PAN',
        type: 'text',
        placeholder: 'ABCDE1234F',
        autoComplete: 'off',
        uppercase: true,
        maxLength: 10,
        span: true,
      },
    ],
  },
  {
    key: 'nominee',
    title: 'Nominee',
    blurb: 'Optional. Who should receive anything owed to you.',
    fields: [
      { name: 'nominee_name', label: 'Nominee name', type: 'text', autoComplete: 'off' },
      {
        name: 'nominee_relation',
        label: 'Relationship to you',
        type: 'select',
        placeholder: 'Select…',
        options: NOMINEE_RELATIONS,
      },
      {
        name: 'nominee_dob',
        label: 'Nominee date of birth',
        type: 'date',
        autoComplete: 'off',
        span: true,
      },
    ],
  },
  {
    key: 'bank',
    // Collapsed by default — see `BANK_SECTION_KEY` below.
    collapsible: true,
    title: 'Bank details',
    blurb: 'Optional now, and needed before your first payout. Nothing is ever withdrawn from this account.',
    fields: [
      {
        name: 'bank_account_holder',
        label: 'Account holder name',
        type: 'text',
        autoComplete: 'off',
        hint: 'The name on the account, if it is not yours.',
      },
      { name: 'bank_name', label: 'Bank name', type: 'text', autoComplete: 'off' },
      {
        name: 'bank_account',
        label: 'Account number',
        type: 'text',
        autoComplete: 'off',
        inputMode: 'numeric',
        maxLength: 18,
      },
      {
        name: 'bank_account_confirm',
        label: 'Re-enter account number',
        type: 'text',
        autoComplete: 'off',
        inputMode: 'numeric',
        maxLength: 18,
        // Pasting defeats the point of asking twice.
        noPaste: true,
      },
      {
        name: 'bank_ifsc',
        label: 'IFSC',
        type: 'text',
        placeholder: 'HDFC0001234',
        autoComplete: 'off',
        uppercase: true,
        maxLength: 11,
        span: true,
      },
    ],
  },
]

/** The section that starts closed, and the fields that force it open. */
const BANK_SECTION_KEY = 'bank'
const BANK_FIELDS = Object.freeze(
  SECTIONS.find((section) => section.key === BANK_SECTION_KEY).fields.map((field) => field.name),
)

/** Human-readable side labels, so the markup never shows the database's `left`. */
const SIDE_LABELS = Object.freeze({ left: 'Left', right: 'Right' })

/** Sentence-case an enum value for display without adding a lookup table. */
function titleCase(value) {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

/* -------------------------------------------------------------------------- */
/* The page                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * The resend cooldown, in seconds.
 *
 * ⚠️ THIS MUST NOT BE SHORTER THAN GoTrue's `SMS_MAX_FREQUENCY`, which defaults
 * to 60 seconds on a self-hosted stack. If the server is still on that default,
 * a resend at 31 seconds is refused with `over_sms_send_rate_limit` and the
 * applicant sees a rate-limit message instead of a new code — the countdown
 * would be promising something the server will not do.
 *
 * Set to 30 as specified. If resends start failing, either raise this to 60 or
 * lower `GOTRUE_SMS_MAX_FREQUENCY` to `30s` in the Supabase stack's environment;
 * the two numbers have to agree.
 */
const RESEND_COOLDOWN_S = 30

export default function RegisterPage() {
  const uid = useId()
  const fieldId = (name) => `${uid}-${name}`
  const formRef = useRef(null)

  const [searchParams] = useSearchParams()
  const { requestOtp, verifyOtp } = useAuth()

  const [values, setValues] = useState(() => ({ ...EMPTY_REGISTRATION }))
  const [touched, setTouched] = useState({})
  const [submitAttempted, setSubmitAttempted] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState(null)
  const [serverFieldError, setServerFieldError] = useState(null)
  const [result, setResult] = useState(null)
  const [bankOpen, setBankOpen] = useState(false)

  /**
   * `'form'` while the fields are being filled in, `'code'` once GoTrue has
   * created the account and sent an OTP.
   *
   * By the time this reads `'code'` the `members` row already exists — see the
   * module comment. That is why `sentTo` is kept rather than re-derived.
   */
  const [step, setStep] = useState('form')

  /** The exact E.164 string GoTrue was given, and must be given again. */
  const [sentTo, setSentTo] = useState(null)

  const [otp, setOtp] = useState('')
  const [otpError, setOtpError] = useState(null)
  const [cooldown, setCooldown] = useState(0)
  const [resending, setResending] = useState(false)

  /**
   * The sponsor check. `phase` is `'empty' | 'checking' | 'valid' | 'invalid'`,
   * and submission is blocked unless it reads `'valid'` (R14.6).
   */
  const [sponsor, setSponsor] = useState({ phase: 'empty', name: null, code: null })

  /**
   * The placement check, which answers two questions in one call: is this
   * Placement ID inside the sponsor's team, and which of its two slots are free.
   *
   * `explicit` records whether the registrant typed a Placement ID or left the
   * field blank. Both are checked — a blank field is checked AS THE SPONSOR, so
   * the Position radio can report free/taken either way — but only an explicit
   * one can block submission. `phase: 'invalid'` with `explicit: false` would
   * mean the sponsor failed a check they had already passed, which cannot
   * happen; the distinction is what stops a blank optional field from ever
   * refusing a form.
   */
  const [placement, setPlacement] = useState({
    phase: 'empty',
    explicit: false,
    name: null,
    code: null,
    leftFree: null,
    rightFree: null,
  })

  // The last pair we asked the server about, so re-blurring an unchanged field
  // does not spend another request against the lookup rate limit.
  const checkedSponsorRef = useRef(null)
  const checkedPlacementRef = useRef(null)

  /* ---- Validation state ------------------------------------------------ */

  // Live, over the whole form, so the submit button can honour R14.7. Only the
  // *display* of a message waits for a blur or a submit attempt — a pristine
  // form that greets you with a dozen red errors is a form people close.
  const errors = useMemo(() => validateRegistration(values), [values])

  const visibleErrors = useMemo(() => {
    const base = submitAttempted
      ? errors
      : Object.fromEntries(Object.entries(errors).filter(([name]) => touched[name]))

    // A field-scoped server refusal outranks the local rules: the value passed
    // every check this browser knows about, and the server still said no.
    if (serverFieldError) {
      return { ...base, [serverFieldError.field]: serverFieldError.message }
    }

    return base
  }, [errors, touched, submitAttempted, serverFieldError])

  const requiredFilled = REQUIRED_FIELDS.every((name) => normalise(name, values[name]) !== '')
  const hasErrors = Object.keys(errors).length > 0

  // An explicitly entered Placement ID has to have been confirmed. A blank one
  // never blocks, which is what makes the field genuinely optional.
  const placementSettled =
    normalise('placement_code', values.placement_code) === '' || placement.phase === 'valid'

  // R14.7 and R14.6 together: every required field present, nothing failing
  // validation, and both server checks satisfied.
  const canSubmit =
    requiredFilled &&
    !hasErrors &&
    sponsor.phase === 'valid' &&
    placementSettled &&
    !submitting &&
    !result

  // Any error inside the collapsed bank section has to open it, or the form
  // refuses to submit and points at nothing the applicant can see.
  const bankHasError = BANK_FIELDS.some((name) => visibleErrors[name])
  const bankExpanded = bankOpen || bankHasError

  /* ---- The referral link (R2.5) ---------------------------------------- */

  const referral = useMemo(() => parseReferralParams(searchParams), [searchParams])

  /* ---- The two server checks ------------------------------------------- */

  /**
   * Ask the server whether this Member ID belongs to an eligible sponsor.
   *
   * `validate_sponsor` is `SECURITY DEFINER` and granted to `anon`, which is
   * what lets an unauthenticated visitor use it. It returns **one row or none** —
   * an ineligible sponsor is zero rows, not an error — and exposes only the
   * Member ID and the full name, never the status, the number or anything else
   * about a member a stranger has no business reading.
   *
   * Rate limited server-side at 30 lookups a minute, which is why this fires on
   * blur rather than on every keystroke, and why an unchanged value is not
   * re-checked.
   */
  const checkSponsor = useCallback(async (raw) => {
    const code = normalise('sponsor_code', raw)

    if (!code) {
      checkedSponsorRef.current = null
      setSponsor({ phase: 'empty', name: null, code: null })
      return null
    }

    // A malformed code cannot match anything, so spending a rate-limited lookup
    // on it would be rude to the member who typed it and to the next one.
    if (validateRegistration({ ...EMPTY_REGISTRATION, sponsor_code: code }).sponsor_code) {
      checkedSponsorRef.current = null
      setSponsor({ phase: 'empty', name: null, code: null })
      return null
    }

    if (checkedSponsorRef.current === code) return null
    checkedSponsorRef.current = code

    if (!isSupabaseConfigured) {
      setSponsor({ phase: 'invalid', name: null, code })
      return null
    }

    setSponsor({ phase: 'checking', name: null, code })

    try {
      const { data, error } = await supabase.rpc('validate_sponsor', { p_member_code: code })
      if (error) throw error

      const row = Array.isArray(data) ? data[0] : data

      if (!row) {
        setSponsor({ phase: 'invalid', name: null, code })
        return null
      }

      // R14.5: display the sponsor's name, so the applicant can see they are
      // joining under the person they think they are.
      setSponsor({ phase: 'valid', name: row.full_name, code: row.member_code })
      return row.member_code
    } catch (error) {
      // `JV003` is the lookup rate limit, and it is the one error here worth
      // naming: "try again in a minute" is actionable, "invalid sponsor" would
      // be a lie. Allow a retry by forgetting what we checked.
      checkedSponsorRef.current = null
      setSponsor({ phase: 'empty', name: null, code })
      setSubmitError(messageFor(error))
      return null
    }
  }, [])

  /**
   * Ask the server about the placement: is it in the sponsor's team, and which
   * of its two slots are open.
   *
   * CALLED WITH THE SPONSOR'S CODE WHEN THE PLACEMENT FIELD IS BLANK, which is
   * the trick that makes one function serve both cases. A blank Placement ID
   * means "put me under my sponsor", so the node the registrant will sit under
   * is the sponsor — and `validate_placement(sponsor, sponsor)` is a legal,
   * eligible query (`is_in_subtree(x, x)` is true, and the seeded network root
   * is exempted by `sponsor_is_eligible` exactly as it is for sponsorship). So
   * the Position radio can say "Left spot is free" either way, rather than going
   * quiet whenever the optional field is empty.
   *
   * @param {string} sponsorCode    Already confirmed by `checkSponsor`.
   * @param {string} placementRaw   The Placement ID field, possibly blank.
   */
  const checkPlacement = useCallback(async (sponsorCode, placementRaw) => {
    const typed = normalise('placement_code', placementRaw)
    const explicit = typed !== ''
    const code = explicit ? typed : normalise('sponsor_code', sponsorCode)

    if (!code) {
      checkedPlacementRef.current = null
      setPlacement({
        phase: 'empty',
        explicit,
        name: null,
        code: null,
        leftFree: null,
        rightFree: null,
      })
      return
    }

    if (explicit && validateRegistration({ ...EMPTY_REGISTRATION, placement_code: code }).placement_code) {
      checkedPlacementRef.current = null
      setPlacement({
        phase: 'empty',
        explicit,
        name: null,
        code: null,
        leftFree: null,
        rightFree: null,
      })
      return
    }

    const key = `${sponsorCode}>${code}`
    if (checkedPlacementRef.current === key) return
    checkedPlacementRef.current = key

    if (!isSupabaseConfigured) {
      setPlacement({
        phase: explicit ? 'invalid' : 'empty',
        explicit,
        name: null,
        code,
        leftFree: null,
        rightFree: null,
      })
      return
    }

    setPlacement((previous) => ({ ...previous, phase: 'checking', explicit, code }))

    try {
      const { data, error } = await supabase.rpc('validate_placement', {
        p_sponsor_code: sponsorCode,
        p_placement_code: code,
      })
      if (error) throw error

      const row = Array.isArray(data) ? data[0] : data

      if (!row) {
        setPlacement({
          phase: 'invalid',
          explicit,
          name: null,
          code,
          leftFree: null,
          rightFree: null,
        })
        return
      }

      setPlacement({
        phase: 'valid',
        explicit,
        name: row.full_name,
        code: row.member_code,
        leftFree: row.left_free,
        rightFree: row.right_free,
      })
    } catch (error) {
      checkedPlacementRef.current = null
      setPlacement({
        phase: 'empty',
        explicit,
        name: null,
        code,
        leftFree: null,
        rightFree: null,
      })
      setSubmitError(messageFor(error))
    }
  }, [])

  /**
   * R2.5 and the `?ref=`/`&place=`/`&side=` link: pre-fill all three, leave all
   * three editable, and apply the same validation a typed-in value gets.
   *
   * `parseReferralParams` has already dropped anything malformed, and has
   * already dropped a placement that arrived without a sponsor or without a
   * side — so whatever survives to here is worth pre-filling. A broken link is
   * not the visitor's mistake to fix, so there is no error state for one.
   *
   * The `previous.sponsor_code ? previous : …` guard means the link loses to
   * anything the visitor has already typed.
   */
  useEffect(() => {
    if (!referral.sponsor) return

    setValues((previous) =>
      previous.sponsor_code
        ? previous
        : {
            ...previous,
            sponsor_code: referral.sponsor,
            placement_code: referral.placement ?? previous.placement_code,
            intended_leg: referral.side ?? previous.intended_leg,
          },
    )

    let cancelled = false
    ;(async () => {
      const confirmed = await checkSponsor(referral.sponsor)
      if (cancelled || !confirmed) return
      await checkPlacement(confirmed, referral.placement ?? '')
    })()

    return () => {
      cancelled = true
    }
  }, [referral, checkSponsor, checkPlacement])

  /* ---- The resend countdown -------------------------------------------- */

  // Counting down and disabling the button says so before the applicant spends
  // an attempt — and every attempt is a message Jeevon pays Twilio for.
  useEffect(() => {
    if (cooldown <= 0) return
    const timer = setTimeout(() => setCooldown((seconds) => seconds - 1), 1000)
    return () => clearTimeout(timer)
  }, [cooldown])

  /* ---- Handlers -------------------------------------------------------- */

  function handleChange(event) {
    const { name, value, type, checked } = event.target
    const next = type === 'checkbox' ? checked : value

    setValues((previous) => ({ ...previous, [name]: next }))
    setSubmitError(null)

    // A field the server refused is no longer refused once it changes.
    if (serverFieldError?.field === name) setServerFieldError(null)

    if (name === 'sponsor_code') {
      // The displayed name belongs to the code that was checked; editing the
      // code invalidates it — and the placement with it, because the
      // confinement rule is relative to this sponsor.
      checkedSponsorRef.current = null
      checkedPlacementRef.current = null
      setSponsor({ phase: 'empty', name: null, code: null })
      setPlacement({
        phase: 'empty',
        explicit: false,
        name: null,
        code: null,
        leftFree: null,
        rightFree: null,
      })
    }

    if (name === 'placement_code') {
      checkedPlacementRef.current = null
      setPlacement((previous) => ({
        ...previous,
        phase: 'empty',
        explicit: normalise('placement_code', next) !== '',
        name: null,
        leftFree: null,
        rightFree: null,
      }))
    }
  }

  // R14.8: the reason appears beneath the field when it loses focus.
  async function handleBlur(event) {
    const { name, value } = event.target

    setTouched((previous) => ({ ...previous, [name]: true }))

    if (name === 'sponsor_code') {
      const confirmed = await checkSponsor(value)
      if (confirmed) await checkPlacement(confirmed, values.placement_code)
      return
    }

    if (name === 'placement_code') {
      if (sponsor.phase === 'valid') await checkPlacement(sponsor.code, value)
    }
  }

  /**
   * Step one: register, and send a code to the number given.
   *
   * One call does both, because that is what `signInWithOtp` with
   * `shouldCreateUser: true` is — GoTrue signs the number up and then texts it.
   * So an error here is a REGISTRATION error, not a messaging one: the trigger
   * refused the sponsor or the placement, or the number, email or PAN is already
   * a member's, and GoTrue's insert was rolled back with nothing sent and
   * nothing created.
   */
  async function handleSubmit(event) {
    event.preventDefault()
    setSubmitError(null)
    setServerFieldError(null)
    setSubmitAttempted(true)

    /* 1 & 2. Validate the whole form, and record the result. */
    const nextErrors = validateRegistration(values)

    if (Object.keys(nextErrors).length > 0) {
      /* 3. Focus the topmost invalid field, opening the bank section first if
            that is where the problem is — focusing a control inside a collapsed
            section moves focus somewhere nobody can see. */
      if (BANK_FIELDS.some((name) => nextErrors[name])) setBankOpen(true)
      focusFirstError(formRef.current, nextErrors, REGISTRATION_FIELDS)
      return
    }

    if (sponsor.phase !== 'valid') {
      focusFirstError(formRef.current, { sponsor_code: true }, REGISTRATION_FIELDS)
      return
    }

    if (!placementSettled) {
      focusFirstError(formRef.current, { placement_code: true }, REGISTRATION_FIELDS)
      return
    }

    if (!isSupabaseConfigured) {
      setSubmitError('Registration is not available in this build: Supabase is not configured.')
      return
    }

    /* 4. In flight. */
    setSubmitting(true)

    // The payload carries the profile, the sponsor, the placement, the side and
    // the declarations. It does NOT carry a password, because there is no
    // password, and it carries no `status`, `member_code`, `placement_parent_id`
    // or `leg`: registration never places and never activates.
    const payload = buildRegistrationPayload(values)
    const phone = toE164(values.mobile)

    const { error } = await requestOtp(phone, { shouldCreateUser: true, data: payload })

    setSubmitting(false)

    if (error) {
      console.error('[Jeevon] Registration failed:', error)

      // R14.16: display the reason and retain every entered value, so the
      // applicant fixes one field rather than refilling the form.
      const field = fieldFor(error)
      const message = messageFor(error)

      if (field) {
        setServerFieldError({ field, message })
        if (BANK_FIELDS.includes(field)) setBankOpen(true)
        focusFirstError(formRef.current, { [field]: true }, REGISTRATION_FIELDS)
      }

      setSubmitError(message)
      return
    }

    setSentTo(phone)
    setCooldown(RESEND_COOLDOWN_S)
    setStep('code')
  }

  /**
   * Step two: confirm the number and collect the Member ID.
   *
   * The registration is already done. This proves the handset is the
   * applicant's, which is what turns the account from "created" into "usable",
   * and the session it produces is what lets `session_state()` be read for the
   * Member ID.
   */
  async function handleVerify(event) {
    event.preventDefault()
    setSubmitError(null)

    const code = otp.trim()

    if (!code) {
      setOtpError('Please enter the code we sent you.')
      return
    }
    if (!OTP_SHAPE.test(code)) {
      setOtpError(`The code is ${OTP_LENGTH} digits.`)
      return
    }

    setOtpError(null)
    setSubmitting(true)

    const { error } = await verifyOtp(sentTo, code)

    if (error) {
      console.error('[Jeevon] Could not verify the registration code:', error)
      setSubmitError(messageFor(error))
      setOtp('')
      setSubmitting(false)
      return
    }

    // There is a session now, so the Member ID can always be read back. `null`
    // here means the read was slow or failed, not that the registration did not
    // happen.
    const memberCode = await readBackMemberCode()

    setResult({
      memberCode,
      mobile: normalise('mobile', values.mobile),
      email: normalise('email', values.email),
      sponsorCode: sponsor.code,
      sponsorName: sponsor.name,
      placementCode: placement.code,
      placementName: placement.name,
      placementExplicit: placement.explicit,
      side: normalise('intended_leg', values.intended_leg),
    })

    setSubmitting(false)
  }

  /** Send another code to the same number. */
  async function handleResend() {
    if (cooldown > 0 || resending) return

    setSubmitError(null)
    setResending(true)

    // `shouldCreateUser: true` again, and harmlessly so: GoTrue finds the
    // existing unconfirmed user and re-sends rather than inserting a second
    // one, so the trigger does not run twice and no second Member ID is issued.
    const { error } = await requestOtp(sentTo, { shouldCreateUser: true })

    setResending(false)

    if (error) {
      console.error('[Jeevon] Could not resend the registration code:', error)
      setSubmitError(messageFor(error))
      return
    }

    setOtp('')
    setCooldown(RESEND_COOLDOWN_S)
  }

  /** Back to the form, to change the number. */
  function handleChangeNumber() {
    setStep('form')
    setSentTo(null)
    setOtp('')
    setOtpError(null)
    setCooldown(0)
    setSubmitError(null)
    setTouched((previous) => ({ ...previous, mobile: false }))
  }

  /* ---- Rendering ------------------------------------------------------- */

  if (result) {
    return <RegistrationComplete result={result} />
  }

  if (step === 'code') {
    return (
      <VerifyStep
        uid={uid}
        mobile={normalise('mobile', values.mobile)}
        otp={otp}
        otpError={otpError}
        submitError={submitError}
        submitting={submitting}
        resending={resending}
        cooldown={cooldown}
        onOtpChange={(next) => {
          setOtp(next.replace(/\D/g, ''))
          setOtpError(null)
          setSubmitError(null)
        }}
        onVerify={handleVerify}
        onResend={handleResend}
        onChangeNumber={handleChangeNumber}
      />
    )
  }

  return (
    <AuthShell
      width="lg"
      eyebrow="Join Jeevon"
      title="Register as a distributor"
      intro="Registration is free. We text a code to your mobile number to confirm it, you get a Member ID straight away, and you can activate your account later with an E-PIN."
      footer={
        <p>
          Already have a Member ID?{' '}
          <Link to="/login" className="font-semibold text-sage-700 underline hover:text-sage-800">
            Sign in
          </Link>
        </p>
      }
    >
      {/* R14.4, said plainly rather than implied by the absence of a PIN field. */}
      <div className="mb-8 rounded-2xl border border-sage-200 bg-sage-50 px-4 py-4 text-sm">
        <div className="flex items-start gap-3">
          <CheckCircleIcon className="mt-0.5 size-5 shrink-0 text-sage-600" />
          <p className="text-sage-800">
            <strong className="font-semibold">Registering is free.</strong> No E-PIN and no payment
            is needed on this form. Your account starts as{' '}
            <em className="font-semibold not-italic">pending activation</em> and you activate it
            later from your dashboard, using an E-PIN from your sponsor or from Jeevon.
          </p>
        </div>
      </div>

      <StatusRegion>{submitError && <ErrorPanel>{submitError}</ErrorPanel>}</StatusRegion>

      <form ref={formRef} onSubmit={handleSubmit} noValidate>
        {SECTIONS.map((section, index) => {
          const expanded = section.key === BANK_SECTION_KEY ? bankExpanded : true

          return (
            <fieldset key={section.key} className={index === 0 ? '' : 'mt-10'}>
              {section.collapsible ? (
                <>
                  <legend className="sr-only">{section.title}</legend>
                  <button
                    type="button"
                    onClick={() => setBankOpen((open) => !open)}
                    aria-expanded={expanded}
                    aria-controls={`${uid}-${section.key}-panel`}
                    className="flex w-full items-center justify-between gap-4 rounded-2xl border border-sand/80 bg-cream/40 px-4 py-3.5 text-left transition-colors hover:border-sage-300"
                  >
                    <span>
                      <span className="block text-xs font-semibold tracking-[0.18em] text-sage-600 uppercase">
                        {section.title}
                      </span>
                      <span className="mt-1 block text-sm text-muted">{section.blurb}</span>
                    </span>
                    <span aria-hidden="true" className="shrink-0 text-sm font-medium text-sage-700">
                      {expanded ? 'Hide' : 'Add'}
                    </span>
                  </button>
                </>
              ) : (
                <>
                  <legend className="text-xs font-semibold tracking-[0.18em] text-sage-600 uppercase">
                    {section.title}
                  </legend>
                  {section.blurb && (
                    <p className="mt-2 text-sm leading-relaxed text-muted">{section.blurb}</p>
                  )}
                </>
              )}

              <div
                id={section.collapsible ? `${uid}-${section.key}-panel` : undefined}
                hidden={!expanded}
                className="mt-5 grid gap-5 sm:grid-cols-2"
              >
                {section.fields.map((field) => (
                  <RegistrationField
                    key={field.name}
                    field={field}
                    id={fieldId(field.name)}
                    value={values[field.name]}
                    error={visibleErrors[field.name]}
                    onChange={handleChange}
                    onBlur={handleBlur}
                  />
                ))}

                {/* The sponsor's name, the placement's name, and the Position
                    radio — all inside the first section, directly under the two
                    Member ID fields they are about. */}
                {section.key === 'placement' && (
                  <>
                    <SponsorStatus sponsor={sponsor} />
                    <PlacementStatus placement={placement} />
                    <PositionChoice
                      uid={uid}
                      value={values.intended_leg}
                      error={visibleErrors.intended_leg}
                      placement={placement}
                      onChange={handleChange}
                      onBlur={handleBlur}
                    />
                  </>
                )}
              </div>
            </fieldset>
          )
        })}

        <Declarations
          uid={uid}
          values={values}
          errors={visibleErrors}
          onChange={handleChange}
          onBlur={handleBlur}
        />

        {/* ---- Submit --------------------------------------------------- */}
        <div className="mt-10 flex flex-col gap-4 border-t border-sand/60 pt-8 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-xs leading-relaxed text-muted sm:max-w-sm">
            By registering you agree to be contacted about your Jeevon account. Fields marked{' '}
            <span className="text-sage-600">*</span> are required; everything else can be added
            later from your dashboard.
          </p>

          <button
            type="submit"
            disabled={!canSubmit}
            aria-busy={submitting}
            className="inline-flex items-center justify-center gap-2 rounded-full bg-sage-600 px-8 py-3.5 text-base font-semibold text-ivory shadow-soft transition-all duration-300 hover:-translate-y-0.5 hover:bg-sage-700 hover:shadow-lift disabled:translate-y-0 disabled:cursor-not-allowed disabled:bg-sage-400 disabled:shadow-none"
          >
            {submitting ? (
              <>
                <SpinnerIcon className="size-5" />
                Sending code…
              </>
            ) : (
              'Send OTP'
            )}
          </button>
        </div>
      </form>
    </AuthShell>
  )
}

/* -------------------------------------------------------------------------- */
/* Reading the Member ID back                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Read the issued Member ID with `session_state()`.
 *
 * The OTP verify cannot return it: the Member ID is allocated by a trigger
 * inside GoTrue's insert, and GoTrue's response carries only the auth user. So
 * it is read back, and through `session_state()` rather than by selecting from
 * `members`, because that is the one function the `authenticated` role may call
 * for this and it returns the status alongside.
 *
 * Returns `null` rather than throwing: a registration that succeeded must not be
 * reported as a failure because a follow-up read was slow.
 */
async function readBackMemberCode() {
  try {
    const { data, error } = await supabase.rpc('session_state')
    if (error) throw error

    const row = Array.isArray(data) ? data[0] : data
    return row?.member_code ?? null
  } catch (error) {
    console.error('[Jeevon] Registered, but could not read the Member ID back:', error)
    return null
  }
}

/* -------------------------------------------------------------------------- */
/* Pieces                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * One control from the field table, wrapped in `Field`.
 *
 * Every control gets the same three attributes, computed the same way, which is
 * the entire reason the table exists.
 */
function RegistrationField({ field, id, value, error, onChange, onBlur }) {
  const required = REQUIRED_FIELDS.includes(field.name)
  const hint = field.hint
  const shared = {
    id,
    name: field.name,
    value,
    onChange,
    onBlur,
    required,
    'aria-invalid': Boolean(error),
    'aria-describedby': describedBy(id, error, hint),
    className: `${CONTROL_CLASSES} ${borderClasses(error)}`,
  }

  return (
    <Field
      id={id}
      label={field.label}
      error={error}
      hint={hint}
      optional={!required}
      className={field.span ? 'sm:col-span-2' : ''}
    >
      {field.type === 'select' ? (
        <select
          {...shared}
          className={`${shared.className} ${SELECT_CLASSES}`}
          style={SELECT_CHEVRON_STYLE}
        >
          <option value="">{field.placeholder ?? 'Select…'}</option>
          {field.options.map((option) => (
            <option key={option} value={option}>
              {field.titleCaseOptions ? titleCase(option) : option}
            </option>
          ))}
        </select>
      ) : field.type === 'textarea' ? (
        <textarea
          {...shared}
          rows={3}
          placeholder={field.placeholder}
          autoComplete={field.autoComplete}
          className={`${shared.className} resize-y`}
        />
      ) : (
        <div className={field.prefix ? 'flex items-stretch gap-2' : undefined}>
          {field.prefix && (
            // Rendered as text, not as an editable field: the country code is a
            // constant (`PHONE_COUNTRY_CODE`), and a prefix a registrant can
            // type into is a prefix they can type twice.
            <span
              aria-hidden="true"
              className="inline-flex shrink-0 items-center rounded-2xl border border-sand bg-cream/60 px-3.5 text-base text-ink-soft"
            >
              {field.prefix}
            </span>
          )}
          <input
            {...shared}
            type={field.type}
            inputMode={field.inputMode}
            maxLength={field.maxLength}
            placeholder={field.placeholder}
            autoComplete={field.autoComplete}
            // Pasting into "re-enter your account number" defeats the only thing
            // the second box is for.
            onPaste={field.noPaste ? (event) => event.preventDefault() : undefined}
            // The 18-year rule in the native picker as well as in the error text,
            // so the invalid dates are not offered in the first place.
            max={field.maxIsAdultDob ? latestAdultDob() : undefined}
            // `style` rather than a Tailwind class because `text-transform` on an
            // input is presentation only — the value in state is normalised by
            // `lib/validate.js`, which is what the database sees.
            style={field.uppercase ? { textTransform: 'uppercase' } : undefined}
          />
        </div>
      )}
    </Field>
  )
}

/**
 * R14.5 and R14.6: the sponsor's name, or why the Member ID cannot be used.
 *
 * Each state announces itself — `aria-live="polite"` for progress and
 * confirmation, `role="alert"` for the refusal — rather than being wired into
 * the Sponsor ID field's `aria-describedby`. The answer arrives asynchronously,
 * after the field has been left, so a description on a control nobody is focused
 * on would never be read out.
 */
function SponsorStatus({ sponsor }) {
  if (sponsor.phase === 'empty') return null

  if (sponsor.phase === 'checking') {
    return (
      <p aria-live="polite" className="flex items-center gap-2 text-sm text-muted sm:col-span-2">
        <SpinnerIcon className="size-4" />
        Checking that Sponsor ID…
      </p>
    )
  }

  if (sponsor.phase === 'invalid') {
    return (
      <p
        role="alert"
        className="flex items-start gap-2 rounded-2xl border border-blush-200 bg-blush-50 px-4 py-3 text-sm text-ink-soft sm:col-span-2"
      >
        <AlertIcon className="mt-0.5 size-4 shrink-0 text-blush-500" />
        That Sponsor ID is not a valid active sponsor. Check it with the person who referred you.
      </p>
    )
  }

  return (
    <p
      aria-live="polite"
      className="flex items-start gap-2 rounded-2xl border border-sage-200 bg-sage-50 px-4 py-3 text-sm text-sage-800 sm:col-span-2"
    >
      <CheckCircleIcon className="mt-0.5 size-4 shrink-0 text-sage-600" />
      <span>
        Sponsor: <strong className="font-semibold">{sponsor.name}</strong> ({sponsor.code}).
      </span>
    </p>
  )
}

/**
 * Where the registrant will actually sit, once the server has confirmed it.
 *
 * SILENT WHEN THE FIELD IS BLANK. A blank Placement ID is still checked — as the
 * sponsor, so `PositionChoice` can report the free slots — but repeating
 * "Placing under: <the sponsor you were just shown>" directly beneath the
 * sponsor line would be noise. The confirmation appears only when the registrant
 * typed something, which is when they need to see whether it was understood.
 */
function PlacementStatus({ placement }) {
  if (!placement.explicit || placement.phase === 'empty') return null

  if (placement.phase === 'checking') {
    return (
      <p aria-live="polite" className="flex items-center gap-2 text-sm text-muted sm:col-span-2">
        <SpinnerIcon className="size-4" />
        Checking that Placement ID…
      </p>
    )
  }

  if (placement.phase === 'invalid') {
    return (
      <p
        role="alert"
        className="flex items-start gap-2 rounded-2xl border border-blush-200 bg-blush-50 px-4 py-3 text-sm text-ink-soft sm:col-span-2"
      >
        <AlertIcon className="mt-0.5 size-4 shrink-0 text-blush-500" />
        This Placement ID is not in your sponsor’s team. Leave it blank to join directly under your
        sponsor.
      </p>
    )
  }

  return (
    <p
      aria-live="polite"
      className="flex items-start gap-2 rounded-2xl border border-sage-200 bg-sage-50 px-4 py-3 text-sm text-sage-800 sm:col-span-2"
    >
      <CheckCircleIcon className="mt-0.5 size-4 shrink-0 text-sage-600" />
      <span>
        Placing under <strong className="font-semibold">{placement.name}</strong> (
        {placement.code}).
      </span>
    </p>
  )
}

/**
 * Left or Right, under the placement member, with no preselected value.
 *
 * A radio group rather than a `<select>`, because a select always shows
 * *something* and the something it shows is a default the applicant did not
 * choose. Two radios with neither checked is the only control that can honestly
 * represent "not yet answered".
 *
 * ── THE HINT TEXT IS THE POINT OF THIS COMPONENT ────────────────────────────
 *
 * It used to say the member would be placed in "the first free slot" down the
 * chosen side. That was wrong, and wrong in a way that makes the tree look
 * broken to the person it happens to: `resolve_placement` does not search for
 * the nearest vacancy. It walks the OUTER EDGE — into the occupant of the chosen
 * slot, then into *their* occupant of the same side, and so on — and stops at
 * the first node whose chosen side is empty. A member told "first free slot" and
 * then seated eleven levels down a chain reasonably concludes something went
 * wrong.
 *
 * So the text below describes the two real cases, in the order they happen, and
 * the per-side badges say which case this registrant is actually in.
 */
function PositionChoice({ uid, value, error, placement, onChange, onBlur }) {
  const groupId = `${uid}-intended_leg`
  const known = placement.phase === 'valid'
  const free = { left: placement.leftFree, right: placement.rightFree }

  return (
    <fieldset
      // `radiogroup` rather than the fieldset's implicit `group`, so a screen
      // reader announces "one of two" and reads the legend as the question.
      role="radiogroup"
      className="sm:col-span-2"
      aria-invalid={Boolean(error)}
      aria-describedby={error ? `${groupId}-error` : `${groupId}-hint`}
    >
      <legend className="mb-1.5 flex items-baseline gap-2 text-sm font-medium text-ink">
        Position
        <span className="text-sage-600" aria-hidden="true">
          *
        </span>
      </legend>

      <div className="flex flex-wrap gap-3">
        {LEGS.map((side) => (
          <label
            key={side}
            className={`flex flex-1 cursor-pointer items-center gap-3 rounded-2xl border bg-ivory px-4 py-3 text-base transition-colors duration-200 ${
              value === side
                ? 'border-sage-500 bg-sage-50 text-ink'
                : `${borderClasses(error)} text-ink-soft`
            }`}
          >
            <input
              type="radio"
              name="intended_leg"
              value={side}
              checked={value === side}
              onChange={onChange}
              onBlur={onBlur}
              required
              className="size-4 accent-sage-600"
            />
            <span>
              {SIDE_LABELS[side]}
              {known && (
                <span
                  className={`ml-2 text-xs font-medium ${
                    free[side] ? 'text-sage-600' : 'text-muted'
                  }`}
                >
                  {free[side] ? 'spot is free' : 'spot is taken'}
                </span>
              )}
            </span>
          </label>
        ))}
      </div>

      {error ? (
        <p
          id={`${groupId}-error`}
          className="mt-1.5 flex items-center gap-1.5 text-xs text-blush-500"
        >
          <AlertIcon className="size-3.5 shrink-0" />
          {error}
        </p>
      ) : (
        <p id={`${groupId}-hint`} className="mt-1.5 text-xs leading-relaxed text-muted">
          {known && value && free[value] === true ? (
            <>
              <strong className="font-semibold text-sage-700">
                {SIDE_LABELS[value]} spot is free.
              </strong>{' '}
              When you activate, you are placed exactly there.
            </>
          ) : known && value && free[value] === false ? (
            <>
              <strong className="font-semibold text-ink">
                {SIDE_LABELS[value]} spot is taken.
              </strong>{' '}
              You will go to the next free spot below it on the {SIDE_LABELS[value].toLowerCase()} —
              under the member in that spot, then under theirs, until a {SIDE_LABELS[
                value
              ].toLowerCase()}{' '}
              spot is empty.
            </>
          ) : (
            <>
              Which side of your placement member you join. If that spot is free you are placed
              exactly there; if it is taken you move down that same side to the first free spot.
            </>
          )}
        </p>
      )}
    </fieldset>
  )
}

/**
 * The two declarations, both required.
 *
 * Checkboxes rather than a single "I agree to everything" box, because they are
 * two different statements with two different consequences: one is accepting a
 * contract, the other is asserting a fact about the registrant's own existing
 * accounts. A member who later disputes holding two IDs should be shown the box
 * they ticked about that specifically.
 *
 * Not built from the `SECTIONS` table because a checkbox inverts `Field`'s
 * layout — the label goes to the RIGHT of the control and is a sentence rather
 * than a name — so reusing it would mean a branch inside `RegistrationField`
 * that applies to these two fields and nothing else.
 */
function Declarations({ uid, values, errors, onChange, onBlur }) {
  const items = [
    {
      name: 'accept_terms',
      label: (
        <>
          I have read and agree to the Jeevon{' '}
          {LEGAL_DOCUMENTS.map((document, index) => (
            <span key={document.href}>
              {index > 0 && (index === LEGAL_DOCUMENTS.length - 1 ? ' and ' : ', ')}
              <a
                href={document.href}
                target="_blank"
                rel="noreferrer noopener"
                className="font-semibold text-sage-700 underline hover:text-sage-800"
              >
                {document.label}
              </a>
            </span>
          ))}
          .
        </>
      ),
    },
    {
      name: 'accept_single_id',
      label:
        'I am not registered with Jeevon under any other sponsor, and I hold only one Jeevon ID.',
    },
  ]

  return (
    <fieldset className="mt-10">
      <legend className="text-xs font-semibold tracking-[0.18em] text-sage-600 uppercase">
        Declarations
      </legend>

      <div className="mt-5 grid gap-4">
        {items.map((item) => {
          const id = `${uid}-${item.name}`
          const error = errors[item.name]

          return (
            <div key={item.name}>
              <div className="flex items-start gap-3">
                <input
                  id={id}
                  name={item.name}
                  type="checkbox"
                  checked={values[item.name] === true}
                  onChange={onChange}
                  onBlur={onBlur}
                  required
                  aria-invalid={Boolean(error)}
                  aria-describedby={error ? `${id}-error` : undefined}
                  className={`mt-0.5 size-5 shrink-0 rounded accent-sage-600 ${
                    error ? 'outline-2 outline-blush-300' : ''
                  }`}
                />
                <label htmlFor={id} className="text-sm leading-relaxed text-ink-soft">
                  {item.label}
                  <span className="ml-1 text-sage-600" aria-hidden="true">
                    *
                  </span>
                </label>
              </div>

              {error && (
                <p
                  id={`${id}-error`}
                  className="mt-1.5 flex items-center gap-1.5 text-xs text-blush-500"
                >
                  <AlertIcon className="size-3.5 shrink-0" />
                  {error}
                </p>
              )}
            </div>
          )
        })}
      </div>
    </fieldset>
  )
}

/* -------------------------------------------------------------------------- */
/* Step two                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Confirm the mobile number with the code it just received.
 *
 * A separate screen rather than a field appended to the form, because by the
 * time it renders the registration has ALREADY been written — GoTrue signed the
 * number up before it sent the message, and `on_auth_user_created` issued the
 * Member ID inside that insert. Leaving the live fields on screen would invite
 * the applicant to correct an answer that is no longer theirs to correct.
 *
 * So the panel says what has happened, in those words, and offers the only two
 * things that are still true choices: another copy of the code, or a different
 * number.
 */
function VerifyStep({
  uid,
  mobile,
  otp,
  otpError,
  submitError,
  submitting,
  resending,
  cooldown,
  onOtpChange,
  onVerify,
  onResend,
  onChangeNumber,
}) {
  const id = `${uid}-otp`
  const masked = maskMobile(mobile)
  const hint = `The ${OTP_LENGTH} digits we sent to ${masked}.`
  const inputRef = useRef(null)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  return (
    <AuthShell
      eyebrow="One more step"
      title="Confirm your mobile number"
      intro={`Code sent to ${masked}. Enter it to finish and see your Member ID.`}
      footer={
        <p>
          Already have a Member ID?{' '}
          <Link to="/login" className="font-semibold text-sage-700 underline hover:text-sage-800">
            Sign in
          </Link>
        </p>
      }
    >
      <div className="mb-8 rounded-2xl border border-sage-200 bg-sage-50 px-4 py-4 text-sm">
        <div className="flex items-start gap-3">
          <CheckCircleIcon className="mt-0.5 size-5 shrink-0 text-sage-600" />
          <p className="text-sage-800">
            <strong className="font-semibold">
              Your details are in and your Member ID has been issued.
            </strong>{' '}
            Confirming this number is what lets you sign in and see it.
          </p>
        </div>
      </div>

      <StatusRegion>{submitError && <ErrorPanel>{submitError}</ErrorPanel>}</StatusRegion>

      <form onSubmit={onVerify} noValidate className="grid gap-5">
        <Field id={id} label="Verification code" error={otpError} hint={hint}>
          <input
            ref={inputRef}
            id={id}
            name="otp"
            type="text"
            inputMode="numeric"
            maxLength={OTP_LENGTH}
            value={otp}
            onChange={(event) => onOtpChange(event.target.value)}
            // The one token browsers and mobile keyboards use to offer the code
            // straight from the SMS notification.
            autoComplete="one-time-code"
            placeholder="123456"
            required
            aria-invalid={Boolean(otpError)}
            aria-describedby={describedBy(id, otpError, hint)}
            className={`${CONTROL_CLASSES} ${borderClasses(otpError)} font-mono tracking-[0.3em]`}
          />
        </Field>

        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
          <button
            type="button"
            onClick={onResend}
            disabled={cooldown > 0 || resending}
            className="font-medium text-sage-700 underline hover:text-sage-800 disabled:cursor-not-allowed disabled:text-muted disabled:no-underline"
          >
            {resending ? 'Sending…' : cooldown > 0 ? `Resend OTP in ${cooldown}s` : 'Resend OTP'}
          </button>

          <button
            type="button"
            onClick={onChangeNumber}
            className="font-medium text-sage-700 underline hover:text-sage-800"
          >
            Change number
          </button>
        </div>

        <p className="text-xs leading-relaxed text-muted">
          Registering again on a different number creates a second Member ID. If you mistyped this
          one, call or WhatsApp Jeevon support and we will remove the unconfirmed registration.
        </p>

        <div className="flex justify-end border-t border-sand/60 pt-6">
          <button
            type="submit"
            disabled={submitting}
            aria-busy={submitting}
            className="inline-flex items-center justify-center gap-2 rounded-full bg-sage-600 px-8 py-3.5 text-base font-semibold text-ivory shadow-soft transition-all duration-300 hover:-translate-y-0.5 hover:bg-sage-700 hover:shadow-lift disabled:translate-y-0 disabled:cursor-not-allowed disabled:bg-sage-400 disabled:shadow-none"
          >
            {submitting ? (
              <>
                <SpinnerIcon className="size-5" />
                Confirming…
              </>
            ) : (
              'Verify & Register'
            )}
          </button>
        </div>
      </form>
    </AuthShell>
  )
}

/* -------------------------------------------------------------------------- */
/* The outcome                                                                */
/* -------------------------------------------------------------------------- */

/**
 * The success panel.
 *
 * `memberCode` can be `null`, and that means one thing only: the read-back was
 * slow or failed. The Member ID exists regardless — `on_auth_user_created`
 * issued it inside GoTrue's insert — so the panel omits the row rather than
 * claiming the registration half worked.
 */
function RegistrationComplete({ result }) {
  const {
    memberCode,
    mobile,
    email,
    sponsorCode,
    sponsorName,
    placementCode,
    placementName,
    placementExplicit,
    side,
  } = result

  return (
    <AuthShell
      eyebrow="Registered"
      title="Welcome to Jeevon"
      footer={
        <p>
          <Link to="/login" className="font-semibold text-sage-700 underline hover:text-sage-800">
            Sign in to your dashboard
          </Link>
        </p>
      }
    >
      <StatusRegion>
        <SuccessPanel>
          <strong className="font-semibold">Your registration is complete.</strong> Your mobile
          number is confirmed, your Member ID has been issued, and your account is ready to
          activate.
        </SuccessPanel>
      </StatusRegion>

      <dl className="divide-y divide-sand/60">
        {memberCode && (
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-4">
            <dt className="text-sm font-medium text-ink">Your Member ID</dt>
            <dd className="font-mono text-2xl font-semibold tracking-wide text-sage-700">
              {memberCode}
            </dd>
          </div>
        )}

        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-4">
          <dt className="text-sm font-medium text-ink">Your login</dt>
          <dd className="font-mono text-sm text-ink-soft">+91 {mobile}</dd>
        </div>

        {email && (
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-4">
            <dt className="text-sm font-medium text-ink">Email on file</dt>
            <dd className="text-sm text-ink-soft">{email}</dd>
          </div>
        )}

        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-4">
          <dt className="text-sm font-medium text-ink">Sponsor</dt>
          <dd className="text-sm text-ink-soft">
            {sponsorName} ({sponsorCode})
          </dd>
        </div>

        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-4">
          <dt className="text-sm font-medium text-ink">Placement</dt>
          <dd className="text-sm text-ink-soft">
            {placementName ? (
              <>
                {placementName} ({placementCode})
                {!placementExplicit && ' — your sponsor'}
              </>
            ) : (
              'Directly under your sponsor'
            )}
          </dd>
        </div>

        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-4">
          <dt className="text-sm font-medium text-ink">Position</dt>
          <dd className="text-sm text-ink-soft">{SIDE_LABELS[side]}</dd>
        </div>

        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-4">
          <dt className="text-sm font-medium text-ink">Status</dt>
          <dd>
            <span className="inline-flex items-center rounded-full border border-blush-200 bg-blush-50 px-3 py-1 text-xs font-semibold text-blush-500">
              Pending activation
            </span>
          </dd>
        </div>
      </dl>

      <div className="mt-6 rounded-2xl border border-sand/80 bg-cream/50 px-4 py-4 text-sm leading-relaxed text-ink-soft">
        You are registered but <strong className="font-semibold">not yet active</strong>. You are
        not placed in the team tree and you earn nothing until you activate, which takes one E-PIN.
        Your sponsor can send you one, or you can request one from Jeevon in your dashboard.
      </div>
    </AuthShell>
  )
}
