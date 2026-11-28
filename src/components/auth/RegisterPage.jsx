import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { supabase, isSupabaseConfigured } from '../../lib/supabase'
import { useAuth } from '../../hooks/useAuth'
import {
  EMPTY_REGISTRATION,
  GENDERS,
  LEGS,
  MARITAL_STATUSES,
  OTP_LENGTH,
  OTP_SHAPE,
  REGISTRATION_FIELDS,
  REQUIRED_FIELDS,
  buildRegistrationPayload,
  latestAdultDob,
  normalise,
  toE164,
  validateRegistration,
} from '../../lib/validate'
import { messageFor } from '../../lib/errors'
import { parseReferral } from '../../lib/referral'
import Field, { describedBy } from '../form/Field'
import { CONTROL_CLASSES, SELECT_CHEVRON_STYLE, SELECT_CLASSES, borderClasses } from '../form/controls'
import StatusRegion, { ErrorPanel, SuccessPanel } from '../form/StatusRegion'
import { focusFirstError } from '../form/focusFirstError'
import { AlertIcon, CheckCircleIcon, SpinnerIcon } from '../icons'
import AuthShell from './AuthShell'

/**
 * The public registration form.
 *
 * Registration writes a *lead*, not a member of the tree. It allocates a Member
 * ID, records the sponsor and the leg the applicant would like, and stops there:
 * `status` is `inactive`, there is no placement, and no E-PIN has been spent.
 * Placement happens at activation and nowhere else. That is why there is no
 * E-PIN field on this page and why the form says, in as many words, that
 * registering is free.
 *
 * The submit path is `supabase.auth.signInWithOtp()`, not an RPC.
 * `register_member` is not client-callable — `EXECUTE` is granted to no role —
 * because the auth user and the `members` row have to be created as one
 * all-or-nothing unit (R4.2). The only transaction that can hold both is
 * GoTrue's own insert into `auth.users`, so a trigger on that table calls
 * `register_member`, and this form's job is to put `sponsor_code`,
 * `intended_leg` and the profile into `options.data` where the trigger will
 * find them.
 *
 * TWO STEPS, AND THE SECOND ONE IS NOT WHERE THE REGISTRATION HAPPENS. This is
 * the one thing to understand before changing anything here.
 *
 * `signInWithOtp` with `shouldCreateUser: true` does not merely send a message.
 * For a number GoTrue has not confirmed, it runs its own sign-up internally:
 * `auth.users` is inserted, with `phone` and with `options.data` as
 * `raw_user_meta_data`, and THEN the OTP is sent. So the trigger fires — and the
 * Member ID is issued, and the `members` row exists — at step one, before anyone
 * has typed a code. Step two confirms the number and issues the session.
 *
 * That ordering is a gift rather than a problem, and the form is built around
 * it: every way a registration can be refused (an ineligible sponsor, a number
 * or an email already registered) aborts GoTrue's insert and comes back from
 * step one, BEFORE an SMS has been paid for and before the applicant has been
 * moved to a screen that implies success. By the time the code field appears,
 * the only thing that can still go wrong is the code.
 *
 * It is also why the form is not editable on step two. The values have already
 * been written. Leaving the fields live would let somebody change an answer that
 * is in the database and watch nothing happen to it.
 *
 * The submit handler has the same five steps as `OrderForm`'s, in the same
 * order: validate the whole form, `setErrors`, `focusFirstError` on failure, a
 * disabled `aria-busy` submit while in flight, and the outcome in the
 * `aria-live` region. Nothing new to learn.
 */

/* -------------------------------------------------------------------------- */
/* The field table                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Every text, date and select control on the page, in DOM order.
 *
 * A table rather than twenty-odd hand-written blocks, because the thing that
 * matters about these fields is that they are wired up *identically* — the same
 * `aria-describedby` rule, the same `aria-invalid`, the same border states. Hand
 * writing them twenty times is twenty chances for one to be subtly different,
 * and the one that is different is the one a screen reader reads wrong.
 *
 * `autoComplete` is set per field because a 23-field form that does not
 * cooperate with the browser's autofill is a form people abandon.
 */
const SECTIONS = [
  {
    key: 'sponsor',
    title: 'Your sponsor',
    blurb:
      'The Member ID of the distributor who introduced you, and which side of their team you would like to join.',
    fields: [
      {
        name: 'sponsor_code',
        label: 'Sponsor ID',
        type: 'text',
        placeholder: 'JEE100001',
        autoComplete: 'off',
        hint: 'Your sponsor’s Member ID — JEE followed by six digits.',
        span: true,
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
        span: true,
      },
      {
        name: 'father_name',
        label: 'Father’s name',
        type: 'text',
        autoComplete: 'off',
      },
      {
        name: 'mother_name',
        label: 'Mother’s name',
        type: 'text',
        autoComplete: 'off',
      },
      {
        name: 'gender',
        label: 'Gender',
        type: 'select',
        options: GENDERS,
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
        name: 'marital_status',
        label: 'Marital status',
        type: 'select',
        options: MARITAL_STATUSES,
      },
      {
        name: 'occupation',
        label: 'Occupation',
        type: 'text',
        autoComplete: 'organization-title',
      },
    ],
  },
  {
    key: 'contact',
    title: 'How we reach you',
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
        hint: 'This is your login. We’ll text a code to it to confirm it is yours.',
        prefix: '+91',
        maxLength: 10,
        inputMode: 'numeric',
        digitsOnly: true,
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
      { name: 'state', label: 'State', type: 'text', autoComplete: 'address-level1' },
      {
        name: 'pincode',
        label: 'Pincode',
        type: 'text',
        placeholder: '560043',
        autoComplete: 'postal-code',
        inputMode: 'numeric',
      },
      {
        name: 'pan',
        label: 'PAN',
        type: 'text',
        placeholder: 'ABCDE1234F',
        autoComplete: 'off',
        uppercase: true,
      },
    ],
  },
  {
    key: 'bank',
    title: 'Bank details',
    blurb:
      'Optional now, and needed before Phase 2 payouts. Nothing is withdrawn from this account.',
    fields: [
      { name: 'bank_name', label: 'Bank name', type: 'text', autoComplete: 'off' },
      {
        name: 'bank_account',
        label: 'Account number',
        type: 'text',
        autoComplete: 'off',
        inputMode: 'numeric',
      },
      {
        name: 'bank_ifsc',
        label: 'IFSC',
        type: 'text',
        placeholder: 'HDFC0001234',
        autoComplete: 'off',
        uppercase: true,
        span: true,
      },
    ],
  },
  {
    key: 'nominee',
    title: 'Nominee',
    fields: [
      { name: 'nominee_name', label: 'Nominee name', type: 'text', autoComplete: 'off' },
      {
        name: 'nominee_relation',
        label: 'Relationship to you',
        type: 'text',
        placeholder: 'Spouse',
        autoComplete: 'off',
      },
      { name: 'nominee_dob', label: 'Nominee date of birth', type: 'date', autoComplete: 'off' },
    ],
  },
]

/** Human-readable leg labels, so the markup never shows the database's `left`. */
const LEG_LABELS = Object.freeze({ left: 'Left', right: 'Right' })

/** Sentence-case an enum value for display without adding a lookup table. */
function titleCase(value) {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

/* -------------------------------------------------------------------------- */
/* The page                                                                   */
/* -------------------------------------------------------------------------- */

/** GoTrue's `SMS_MAX_FREQUENCY` default: one message per number per minute. */
const RESEND_COOLDOWN_S = 60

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
  const [result, setResult] = useState(null)

  /**
   * `'form'` while the 22 fields are being filled in, `'code'` once GoTrue has
   * created the account and sent an OTP.
   *
   * By the time this reads `'code'` the `members` row already exists — see the
   * module comment. That is why there is no going back to `'form'` with the same
   * number, and why `sentTo` is kept rather than re-derived.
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

  // The last code we asked the server about, so re-blurring an unchanged field
  // does not spend another request against the lookup rate limit.
  const checkedCodeRef = useRef(null)

  /* ---- Validation state ------------------------------------------------ */

  // Live, over the whole form, so the submit button can honour R14.7. Only the
  // *display* of a message waits for a blur or a submit attempt — a pristine
  // form that greets you with six red errors is a form people close.
  const errors = useMemo(() => validateRegistration(values), [values])

  const visibleErrors = useMemo(() => {
    if (submitAttempted) return errors

    return Object.fromEntries(
      Object.entries(errors).filter(([name]) => touched[name]),
    )
  }, [errors, touched, submitAttempted])

  const requiredFilled = REQUIRED_FIELDS.every((name) => normalise(name, values[name]) !== '')
  const hasErrors = Object.keys(errors).length > 0

  // R14.7 and R14.6 together: every required field present, nothing failing
  // validation, and the sponsor confirmed by the server.
  const canSubmit =
    requiredFilled && !hasErrors && sponsor.phase === 'valid' && !submitting && !result

  /* ---- The referral link (R2.5) ---------------------------------------- */

  const referral = useMemo(() => parseReferral(searchParams), [searchParams])

  /* ---- The sponsor check ----------------------------------------------- */

  /**
   * Ask the server whether this Member ID belongs to an eligible sponsor.
   *
   * `validate_sponsor` is `SECURITY DEFINER` and granted to `anon`, which is
   * what lets an unauthenticated visitor use it. It returns **one row or none** —
   * an ineligible sponsor is zero rows, not an error — and exposes only the
   * Member ID and the full name, never the status, the email or anything else
   * about a member a stranger has no business reading.
   *
   * It is also rate limited server-side, which is why this fires on blur rather
   * than on every keystroke, and why an unchanged value is not re-checked.
   */
  const checkSponsor = useCallback(async (raw) => {
    const code = normalise('sponsor_code', raw)

    if (!code) {
      checkedCodeRef.current = null
      setSponsor({ phase: 'empty', name: null, code: null })
      return
    }

    // A malformed code cannot match anything, so spending a rate-limited lookup
    // on it would be rude to the member who typed it and to the next one.
    if (validateRegistration({ ...EMPTY_REGISTRATION, sponsor_code: code }).sponsor_code) {
      checkedCodeRef.current = null
      setSponsor({ phase: 'empty', name: null, code: null })
      return
    }

    if (checkedCodeRef.current === code) return
    checkedCodeRef.current = code

    if (!isSupabaseConfigured) {
      setSponsor({ phase: 'invalid', name: null, code })
      return
    }

    setSponsor({ phase: 'checking', name: null, code })

    try {
      const { data, error } = await supabase.rpc('validate_sponsor', { p_member_code: code })
      if (error) throw error

      const row = Array.isArray(data) ? data[0] : data

      if (!row) {
        setSponsor({ phase: 'invalid', name: null, code })
        return
      }

      // R14.5: display the sponsor's name, so the applicant can see they are
      // joining under the person they think they are.
      setSponsor({ phase: 'valid', name: row.full_name, code: row.member_code })
    } catch (error) {
      // `JV003` is the lookup rate limit, and it is the one error here worth
      // naming: "try again in a minute" is actionable, "invalid sponsor" would
      // be a lie. Allow a retry by forgetting what we checked.
      checkedCodeRef.current = null
      setSponsor({ phase: 'empty', name: null, code })
      setSubmitError(messageFor(error))
    }
  }, [])

  // R2.5: pre-fill from `?ref=JEE######`, leave the field editable, and apply
  // the same sponsor validation a typed-in value gets. A referral parameter that
  // is absent or misshapen leaves the field empty and shows no name — a broken
  // link is not the visitor's mistake to fix, so there is no error for it.
  useEffect(() => {
    if (!referral) return

    setValues((previous) =>
      previous.sponsor_code ? previous : { ...previous, sponsor_code: referral },
    )
    checkSponsor(referral)
  }, [referral, checkSponsor])

  /* ---- The resend countdown -------------------------------------------- */

  // GoTrue allows one SMS per number per 60 seconds. Counting down and
  // disabling the button says so before the applicant spends an attempt — and
  // every attempt is a message Jeevon pays Twilio for.
  useEffect(() => {
    if (cooldown <= 0) return
    const timer = setTimeout(() => setCooldown((seconds) => seconds - 1), 1000)
    return () => clearTimeout(timer)
  }, [cooldown])

  /* ---- Handlers -------------------------------------------------------- */

  function handleChange(event) {
    const { name, value } = event.target

    // The mobile field has `maxLength={10}`, which counts characters rather
    // than digits — so punctuation has to come out as it is typed or a pasted
    // "98765 43210" would be truncated to nine digits and a space.
    const next = name === 'mobile' ? value.replace(/\D/g, '') : value

    setValues((previous) => ({ ...previous, [name]: next }))
    setSubmitError(null)

    if (name === 'sponsor_code') {
      // The displayed name belongs to the code that was checked; editing the
      // code invalidates it immediately rather than at the next blur.
      checkedCodeRef.current = null
      setSponsor({ phase: 'empty', name: null, code: null })
    }
  }

  // R14.8: the reason appears beneath the field when it loses focus.
  function handleBlur(event) {
    const { name, value } = event.target

    setTouched((previous) => ({ ...previous, [name]: true }))

    if (name === 'sponsor_code') checkSponsor(value)
  }

  /**
   * Step one: register, and send a code to the number given.
   *
   * One call does both, because that is what `signInWithOtp` with
   * `shouldCreateUser: true` is — GoTrue signs the number up and then texts it.
   * So an error here is a REGISTRATION error, not a messaging one: the trigger
   * refused the sponsor, or the number or the email is already a member's, and
   * GoTrue's insert was rolled back with nothing sent and nothing created.
   */
  async function handleSubmit(event) {
    event.preventDefault()
    setSubmitError(null)
    setSubmitAttempted(true)

    /* 1 & 2. Validate the whole form, and record the result. */
    const nextErrors = validateRegistration(values)

    if (Object.keys(nextErrors).length > 0) {
      /* 3. Focus the topmost invalid field. */
      focusFirstError(formRef.current, nextErrors, REGISTRATION_FIELDS)
      return
    }

    if (sponsor.phase !== 'valid') {
      focusFirstError(formRef.current, { sponsor_code: true }, REGISTRATION_FIELDS)
      return
    }

    if (!isSupabaseConfigured) {
      setSubmitError('Registration is not available in this build: Supabase is not configured.')
      return
    }

    /* 4. In flight. */
    setSubmitting(true)

    // The payload carries the profile, the sponsor and the leg — including the
    // optional email, which `register_member` now reads from here. It does NOT
    // carry a password, because there is no password, and it carries no
    // `status`, `member_code`, `placement_parent_id` or `leg`: registration
    // never places and never activates.
    //
    // `mobile` is in there too and `register_member` ignores it, deriving the
    // stored number from `auth.users.phone` instead. See
    // `buildRegistrationPayload`.
    const payload = buildRegistrationPayload(values)
    const phone = toE164(values.mobile)

    const { error } = await requestOtp(phone, { shouldCreateUser: true, data: payload })

    setSubmitting(false)

    if (error) {
      console.error('[Jeevon] Registration failed:', error)
      // R14.16: display the reason and retain every entered value, so the
      // applicant fixes one field rather than refilling twenty-two.
      setSubmitError(messageFor(error))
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

    // There is a session now, so unlike the old email-confirmation flow the
    // Member ID can always be read back. `null` here means the read was slow or
    // failed, not that the registration did not happen.
    const memberCode = await readBackMemberCode()

    setResult({
      memberCode,
      mobile: values.mobile,
      email: normalise('email', values.email),
      sponsorCode: sponsor.code,
      sponsorName: sponsor.name,
      leg: normalise('intended_leg', values.intended_leg),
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

  /** Back to the form, to register again on a different number. */
  function handleUseAnotherNumber() {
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
        mobile={values.mobile}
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
        onUseAnotherNumber={handleUseAnotherNumber}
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
            <em className="not-italic font-semibold">pending activation</em> and you activate it
            later from your dashboard, using an E-PIN from your sponsor or from Jeevon.
          </p>
        </div>
      </div>

      <StatusRegion>{submitError && <ErrorPanel>{submitError}</ErrorPanel>}</StatusRegion>

      <form ref={formRef} onSubmit={handleSubmit} noValidate>
        {SECTIONS.map((section, index) => (
          <fieldset key={section.key} className={index === 0 ? '' : 'mt-10'}>
            <legend className="text-xs font-semibold tracking-[0.18em] text-sage-600 uppercase">
              {section.title}
            </legend>
            {section.blurb && (
              <p className="mt-2 text-sm leading-relaxed text-muted">{section.blurb}</p>
            )}

            <div className="mt-5 grid gap-5 sm:grid-cols-2">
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

              {/* The sponsor's name, or the reason the ID is not usable. Inside
                  the sponsor section, directly under its only field. */}
              {section.key === 'sponsor' && (
                <>
                  <SponsorStatus sponsor={sponsor} />
                  <LegChoice
                    uid={uid}
                    value={values.intended_leg}
                    error={visibleErrors.intended_leg}
                    onChange={handleChange}
                    onBlur={handleBlur}
                  />
                </>
              )}
            </div>
          </fieldset>
        ))}

        {/* There is no "Your login" section any more. The login is the mobile
            number collected above, and the credential is the code that number
            is about to receive — so there is nothing left to put here. */}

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
                Registering…
              </>
            ) : (
              'Register and send code'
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
 * `signUp` cannot return it: the Member ID is allocated by a trigger inside
 * GoTrue's insert, and GoTrue's response carries only the auth user. So it is
 * read back, and it is read back through `session_state()` rather than by
 * selecting from `members`, because that is the one function the `authenticated`
 * role may call for this and it returns the status alongside — which is what
 * lets the panel say "pending activation" from live state rather than from an
 * assumption.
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
          <option value="">Prefer not to say</option>
          {field.options.map((option) => (
            <option key={option} value={option}>
              {titleCase(option)}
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

/* -------------------------------------------------------------------------- */
/* Step two                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Confirm the mobile number with the code it just received.
 *
 * A separate screen rather than a field appended to the form, because by the
 * time it renders the registration has ALREADY been written — GoTrue signed the
 * number up before it sent the message, and `on_auth_user_created` issued the
 * Member ID inside that insert. Leaving twenty-two live fields on screen would
 * invite the applicant to correct an answer that is no longer theirs to correct.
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
  onUseAnotherNumber,
}) {
  const id = `${uid}-otp`
  const hint = `The ${OTP_LENGTH} digits we sent to +91 ${mobile}.`
  const inputRef = useRef(null)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  return (
    <AuthShell
      eyebrow="One more step"
      title="Confirm your mobile number"
      intro={`We have sent a ${OTP_LENGTH}-digit code to +91 ${mobile}. Enter it to finish and see your Member ID.`}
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
            <strong className="font-semibold">Your details are in and your Member ID has been
            issued.</strong>{' '}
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
            {resending ? 'Sending…' : cooldown > 0 ? `Resend code in ${cooldown}s` : 'Resend code'}
          </button>

          <button
            type="button"
            onClick={onUseAnotherNumber}
            className="font-medium text-sage-700 underline hover:text-sage-800"
          >
            Use a different number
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
              'Confirm and finish'
            )}
          </button>
        </div>
      </form>
    </AuthShell>
  )
}

/**
 * R14.5 and R14.6: the sponsor's name, or why the Member ID cannot be used.
 *
 * Each state announces itself — `aria-live="polite"` for the two that are
 * progress or confirmation, `role="alert"` for the refusal — rather than being
 * wired into the Sponsor ID field's `aria-describedby`. The answer arrives
 * asynchronously, after the field has been left, so a description on a control
 * nobody is focused on would never be read out. The field's own
 * `aria-describedby` stays with its hint and its format error, which are both
 * about the value as typed.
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
        Joining under <strong className="font-semibold">{sponsor.name}</strong> ({sponsor.code}).
      </span>
    </p>
  )
}

/**
 * R14.3: Left or Right, with no preselected value.
 *
 * A radio group rather than a `<select>`, because a select always shows
 * *something* and the something it shows is a default the applicant did not
 * choose. Two radios with neither checked is the only control that can honestly
 * represent "not yet answered".
 *
 * It is also a *preference*, not a placement. `resolve_placement` reads it at
 * activation and may seat the member much deeper in that same leg, which is what
 * the hint below says — because a member who believes they chose their exact
 * position will think the tree is broken when they see where they landed.
 */
function LegChoice({ uid, value, error, onChange, onBlur }) {
  const groupId = `${uid}-intended_leg`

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
        Which leg would you like to join?
        <span className="text-sage-600" aria-hidden="true">
          *
        </span>
      </legend>

      <div className="flex flex-wrap gap-3">
        {LEGS.map((leg) => (
          <label
            key={leg}
            className={`flex flex-1 cursor-pointer items-center gap-3 rounded-2xl border bg-ivory px-4 py-3 text-base transition-colors duration-200 ${
              value === leg
                ? 'border-sage-500 bg-sage-50 text-ink'
                : `${borderClasses(error)} text-ink-soft`
            }`}
          >
            <input
              type="radio"
              name="intended_leg"
              value={leg}
              checked={value === leg}
              onChange={onChange}
              onBlur={onBlur}
              required
              className="size-4 accent-sage-600"
            />
            {LEG_LABELS[leg]}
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
        <p id={`${groupId}-hint`} className="mt-1.5 text-xs text-muted">
          A preference, not an exact position. When you activate, you are placed in the first free
          slot down this side of your sponsor’s team.
        </p>
      )}
    </fieldset>
  )
}

/* -------------------------------------------------------------------------- */
/* The outcome                                                                */
/* -------------------------------------------------------------------------- */

/**
 * The success panel.
 *
 * One shape now, where the email flow needed two. A verified OTP leaves a live
 * session, so `session_state()` can always be asked for the Member ID — there is
 * no "registered but not yet confirmed" state left to describe, because
 * confirming the number IS the second step and this screen is only reached after
 * it succeeded.
 *
 * `memberCode` can still be `null`, and that means one thing only: the read-back
 * was slow or failed. The Member ID exists regardless —
 * `on_auth_user_created` issued it inside GoTrue's insert — so the panel omits
 * the row rather than claiming the registration half worked.
 */
function RegistrationComplete({ result }) {
  const { memberCode, mobile, email, sponsorCode, sponsorName, leg } = result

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
          <dt className="text-sm font-medium text-ink">Chosen leg</dt>
          <dd className="text-sm text-ink-soft">{LEG_LABELS[leg]}</dd>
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
        Ask {sponsorName?.split(' ')[0] ?? 'your sponsor'} for an E-PIN, or request one from Jeevon
        on your dashboard.
      </div>
    </AuthShell>
  )
}
