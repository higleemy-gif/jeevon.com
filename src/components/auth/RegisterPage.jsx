import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { supabase, isSupabaseConfigured } from '../../lib/supabase'
import {
  EMPTY_REGISTRATION,
  GENDERS,
  LEGS,
  REGISTRATION_FIELDS,
  REQUIRED_FIELDS,
  STATES,
  buildRegistrationPayload,
  latestAdultDob,
  normalise,
  validateRegistration,
} from '../../lib/validate'
import { TERMS_VERSION } from '../../config/site'
import { messageFor } from '../../lib/errors'
import { parseReferralParams } from '../../lib/referral'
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
 * ID, records the sponsor, the placement the applicant asked for and the side
 * they want, and stops there: `status` is `inactive`, there is no placement
 * parent, and no E-PIN has been spent. The tree is joined at ACTIVATION and
 * nowhere else, which is why there is no E-PIN field here and why the form says,
 * in as many words, that registering is free.
 *
 * WHAT v2 ADDED, and what each thing is for.
 *
 * **Placement ID.** Optional. The immediate upline the applicant wants to sit
 * under, which must be the sponsor or somebody inside the sponsor's team. Left
 * blank it means "under my sponsor", which is what the database does with a null
 * placement — so a blank field is the common case and never an error.
 *
 * **Position.** Left or Right *under the Placement ID*, not under the sponsor.
 * That is a narrower promise than the old "which leg of your sponsor's team",
 * and the form says so: at activation the member is seated in that exact slot if
 * it is free, otherwise the first free slot straight down that side.
 *
 * **Two declarations.** Required here, recorded as a timestamp server-side. The
 * database treats them as evidence rather than a gate (every row that predates
 * the v2 form has no answer to record), so the form is where "required" lives.
 *
 * The submit path is `supabase.auth.signUp()`, not an RPC. `register_member` is
 * not client-callable — EXECUTE is granted to no role — because the auth user
 * and the `members` row have to be created as one all-or-nothing unit. The only
 * transaction that can hold both is GoTrue's own insert into `auth.users`, so a
 * trigger on that table calls `register_member`, and this form's job is to put
 * the payload into `options.data` where the trigger will find it.
 *
 * NO PHONE OTP. The mobile number is an ordinary required field and the login is
 * email + password, exactly as it has always been here.
 */

/* -------------------------------------------------------------------------- */
/* The field table                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Every text, date and select control on the page, in DOM order.
 *
 * A table rather than twenty hand-written blocks, because the thing that matters
 * about these fields is that they are wired up *identically* — the same
 * `aria-describedby` rule, the same `aria-invalid`, the same border states. Hand
 * writing them is a chance for one to be subtly different, and the one that is
 * different is the one a screen reader reads wrong.
 *
 * Gone in v2: Mother's name, Marital status, Occupation. The columns and
 * `register_member` still handle all three, so an admin tool or a later revision
 * can set them without a migration — the form simply stopped asking for things
 * nothing in the business uses.
 */
const SECTIONS = [
  {
    key: 'about',
    title: 'About you',
    fields: [
      {
        name: 'full_name',
        label: 'Full name',
        type: 'text',
        autoComplete: 'name',
        span: true,
      },
      {
        // One field for two relationships. Asking an unmarried applicant to
        // leave a "spouse" box empty, or a married one to choose which parent to
        // name, is the kind of form that gets abandoned halfway.
        name: 'father_name',
        label: 'Father’s / Spouse’s name',
        type: 'text',
        autoComplete: 'off',
        span: true,
      },
      { name: 'gender', label: 'Gender', type: 'select', options: GENDERS },
      {
        name: 'dob',
        label: 'Date of birth',
        type: 'date',
        autoComplete: 'bday',
        hint: 'You must be at least 18 years old.',
        maxIsAdultDob: true,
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
        autoComplete: 'tel-national',
        inputMode: 'numeric',
        hint: '10 digits. We’ll call or WhatsApp you about your account.',
      },
      {
        name: 'email',
        label: 'Email address',
        type: 'email',
        placeholder: 'you@example.com',
        autoComplete: 'email',
        hint: 'Used for password resets. You can sign in with your Member ID.',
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
        // A dropdown, not a text box: `state` is what a payout report groups by,
        // and free text produces Odisha, odisha, ODISHA and Orissa as four
        // different states.
        name: 'state',
        label: 'State',
        type: 'select',
        options: STATES,
        placeholderOption: 'Select your state…',
        autoComplete: 'address-level1',
      },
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
        hint: 'One Jeevon ID per PAN.',
      },
    ],
  },
  {
    key: 'bank',
    title: 'Bank details',
    blurb:
      'Optional now, and needed before your first weekly payout. Nothing is ever withdrawn from this account.',
    fields: [
      { name: 'bank_name', label: 'Bank name', type: 'text', autoComplete: 'off' },
      {
        // The name the BANK holds the account under, which is not always the
        // member's own. A transfer keyed on the wrong holder name bounces.
        name: 'bank_account_holder',
        label: 'Account holder name',
        type: 'text',
        autoComplete: 'off',
      },
      {
        name: 'bank_account',
        label: 'Account number',
        type: 'text',
        autoComplete: 'off',
        inputMode: 'numeric',
      },
      {
        // Typed twice for the same reason a password is: nobody proofreads a
        // sixteen-digit number, and the cost of one wrong digit is a payout that
        // goes to a stranger.
        name: 'bank_account_confirm',
        label: 'Re-enter account number',
        type: 'text',
        autoComplete: 'off',
        inputMode: 'numeric',
        noPaste: true,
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

/** Human-readable position labels, so the markup never shows the database's `left`. */
const LEG_LABELS = Object.freeze({ left: 'Left', right: 'Right' })

/** Sentence-case an enum value for display without adding a lookup table. */
function titleCase(value) {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

/* -------------------------------------------------------------------------- */
/* The page                                                                   */
/* -------------------------------------------------------------------------- */

export default function RegisterPage() {
  const uid = useId()
  const fieldId = (name) => `${uid}-${name}`
  const formRef = useRef(null)

  const [searchParams] = useSearchParams()

  const [values, setValues] = useState(() => ({ ...EMPTY_REGISTRATION }))
  const [touched, setTouched] = useState({})
  const [submitAttempted, setSubmitAttempted] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState(null)
  const [result, setResult] = useState(null)

  /**
   * The sponsor check. `phase` is `'empty' | 'checking' | 'valid' | 'invalid'`,
   * and submission is blocked unless it reads `'valid'`.
   */
  // `leftFree` / `rightFree` are the sponsor's own two spots, filled in when the
  // sponsor checks out. They are what the Position choice shows while the
  // Placement ID is blank.
  const [sponsor, setSponsor] = useState({ phase: 'empty', name: null, code: null })

  /**
   * The placement check. Same phases plus the two slot booleans, because the
   * applicant needs to know whether the side they are about to pick is actually
   * free before they pick it.
   */
  const [placement, setPlacement] = useState({
    phase: 'empty',
    name: null,
    code: null,
    leftFree: null,
    rightFree: null,
  })

  // The last values we asked the server about, so re-blurring an unchanged field
  // does not spend another request against the lookup rate limit.
  const checkedSponsorRef = useRef(null)
  const checkedPlacementRef = useRef(null)

  /* ---- Validation state ------------------------------------------------ */

  // Live, over the whole form, so the submit button can be honest. Only the
  // *display* of a message waits for a blur or a submit attempt — a pristine
  // form that greets you with six red errors is a form people close.
  const errors = useMemo(() => validateRegistration(values), [values])

  const visibleErrors = useMemo(() => {
    if (submitAttempted) return errors

    return Object.fromEntries(Object.entries(errors).filter(([name]) => touched[name]))
  }, [errors, touched, submitAttempted])

  const requiredFilled = REQUIRED_FIELDS.every(
    (name) => normalise(name, values[name]) !== '' && normalise(name, values[name]) !== false,
  )
  const hasErrors = Object.keys(errors).length > 0

  // A named placement must have checked out. A BLANK one is fine — that is the
  // "under my sponsor" default — so `'empty'` is permitted and only `'invalid'`
  // and `'checking'` block the submit.
  const placementSettled =
    placement.phase === 'empty' || placement.phase === 'valid'

  const canSubmit =
    requiredFilled &&
    !hasErrors &&
    sponsor.phase === 'valid' &&
    placementSettled &&
    !submitting &&
    !result

  /* ---- The referral link ----------------------------------------------- */

  const referral = useMemo(() => parseReferralParams(searchParams), [searchParams])

  /* ---- The sponsor check ----------------------------------------------- */

  /**
   * Ask the server whether this Member ID belongs to an eligible sponsor.
   *
   * `validate_sponsor` is `SECURITY DEFINER` and granted to `anon`, which is
   * what lets an unauthenticated visitor use it. It returns one row or none — an
   * ineligible sponsor is zero rows, not an error — and exposes only the Member
   * ID and the full name, never the status, the email or anything else a stranger
   * has no business reading.
   *
   * Rate limited server-side, which is why this fires on blur rather than on
   * every keystroke, and why an unchanged value is not re-checked.
   */
  const checkSponsor = useCallback(async (raw) => {
    const code = normalise('sponsor_code', raw)

    if (!code || !/^JEE[0-9]{6}$/.test(code)) {
      checkedSponsorRef.current = null
      setSponsor({ phase: 'empty', name: null, code: null })
      return
    }

    if (checkedSponsorRef.current === code) return
    checkedSponsorRef.current = code

    if (!isSupabaseConfigured) {
      setSponsor({ phase: 'invalid', name: null, code })
      return
    }

    setSponsor({ phase: 'checking', name: null, code })

    try {
      // The sponsor's own two spots are asked for at the same time, because a
      // blank Placement ID means "directly under my sponsor" and the applicant
      // should see which side is free before choosing one. `validate_placement`
      // with the sponsor as their own placement is a legal question (the sponsor
      // is trivially inside their own team) and answers for the network root too.
      const [sponsorCheck, slotCheck] = await Promise.all([
        supabase.rpc('validate_sponsor', { p_member_code: code }),
        supabase.rpc('validate_placement', { p_sponsor_code: code, p_placement_code: code }),
      ])
      if (sponsorCheck.error) throw sponsorCheck.error

      const row = Array.isArray(sponsorCheck.data) ? sponsorCheck.data[0] : sponsorCheck.data

      if (!row) {
        setSponsor({ phase: 'invalid', name: null, code })
        return
      }

      // A failed slot lookup (the rate limit, say) leaves availability unknown
      // rather than failing a sponsor that checked out.
      const slots = slotCheck.error
        ? null
        : Array.isArray(slotCheck.data)
          ? slotCheck.data[0]
          : slotCheck.data

      setSponsor({
        phase: 'valid',
        name: row.full_name,
        code: row.member_code,
        leftFree: slots?.left_free ?? null,
        rightFree: slots?.right_free ?? null,
      })
    } catch (error) {
      // `JV003` is the lookup rate limit, and it is the one error here worth
      // naming: "try again in a minute" is actionable, "invalid sponsor" would
      // be a lie. Allow a retry by forgetting what we checked.
      checkedSponsorRef.current = null
      setSponsor({ phase: 'empty', name: null, code })
      setSubmitError(messageFor(error))
    }
  }, [])

  /* ---- The placement check --------------------------------------------- */

  /**
   * Ask the server whether this Placement ID is usable under this sponsor, and
   * which of its two slots are free.
   *
   * `validate_placement` answers zero rows for every kind of refusal —
   * unknown ID, outside the sponsor's team, not in the tree — indistinguishably,
   * so the form cannot be used to map somebody else's downline. One message
   * covers all of them.
   *
   * It needs the SPONSOR too, because a placement is only ever meaningful
   * relative to one, so this is re-run when the sponsor changes.
   */
  const checkPlacement = useCallback(async (rawPlacement, rawSponsor) => {
    const code = normalise('placement_code', rawPlacement)
    const sponsorCode = normalise('sponsor_code', rawSponsor)

    if (!code || !/^JEE[0-9]{6}$/.test(code) || !/^JEE[0-9]{6}$/.test(sponsorCode)) {
      checkedPlacementRef.current = null
      setPlacement({ phase: 'empty', name: null, code: null, leftFree: null, rightFree: null })
      return
    }

    const key = `${sponsorCode}>${code}`
    if (checkedPlacementRef.current === key) return
    checkedPlacementRef.current = key

    if (!isSupabaseConfigured) {
      setPlacement({ phase: 'invalid', name: null, code, leftFree: null, rightFree: null })
      return
    }

    setPlacement({ phase: 'checking', name: null, code, leftFree: null, rightFree: null })

    try {
      const { data, error } = await supabase.rpc('validate_placement', {
        p_sponsor_code: sponsorCode,
        p_placement_code: code,
      })
      if (error) throw error

      const row = Array.isArray(data) ? data[0] : data

      if (!row) {
        setPlacement({ phase: 'invalid', name: null, code, leftFree: null, rightFree: null })
        return
      }

      setPlacement({
        phase: 'valid',
        name: row.full_name,
        code: row.member_code,
        leftFree: row.left_free,
        rightFree: row.right_free,
      })
    } catch (error) {
      checkedPlacementRef.current = null
      setPlacement({ phase: 'empty', name: null, code, leftFree: null, rightFree: null })
      setSubmitError(messageFor(error))
    }
  }, [])

  /**
   * Pre-fill from `?ref=&place=&side=`, leave every field editable, and apply the
   * same checks a typed-in value gets.
   *
   * A parameter that is absent or misshapen leaves its field empty and shows
   * nothing — a broken link is not the visitor's mistake to fix, so there is no
   * error for it.
   */
  useEffect(() => {
    if (!referral.ref) return

    setValues((previous) => {
      if (previous.sponsor_code) return previous

      return {
        ...previous,
        sponsor_code: referral.ref,
        placement_code: referral.place ?? previous.placement_code,
        intended_leg: referral.side ?? previous.intended_leg,
      }
    })

    checkSponsor(referral.ref)
    if (referral.place) checkPlacement(referral.place, referral.ref)
  }, [referral, checkSponsor, checkPlacement])

  /* ---- Handlers -------------------------------------------------------- */

  function handleChange(event) {
    const { name, type, value, checked } = event.target
    const next = type === 'checkbox' ? checked : value

    setValues((previous) => ({ ...previous, [name]: next }))
    setSubmitError(null)

    if (name === 'sponsor_code') {
      // The displayed names belong to the codes that were checked; editing the
      // sponsor invalidates both immediately rather than at the next blur.
      checkedSponsorRef.current = null
      checkedPlacementRef.current = null
      setSponsor({ phase: 'empty', name: null, code: null })
      setPlacement({ phase: 'empty', name: null, code: null, leftFree: null, rightFree: null })
    }

    if (name === 'placement_code') {
      checkedPlacementRef.current = null
      setPlacement({ phase: 'empty', name: null, code: null, leftFree: null, rightFree: null })
    }
  }

  function handleBlur(event) {
    const { name, value } = event.target

    setTouched((previous) => ({ ...previous, [name]: true }))

    if (name === 'sponsor_code') {
      checkSponsor(value)
      if (values.placement_code) checkPlacement(values.placement_code, value)
    }

    if (name === 'placement_code') checkPlacement(value, values.sponsor_code)
  }

  async function handleSubmit(event) {
    event.preventDefault()
    setSubmitError(null)
    setSubmitAttempted(true)

    const nextErrors = validateRegistration(values)

    if (Object.keys(nextErrors).length > 0) {
      focusFirstError(formRef.current, nextErrors, REGISTRATION_FIELDS)
      return
    }

    if (sponsor.phase !== 'valid') {
      focusFirstError(formRef.current, { sponsor_code: true }, REGISTRATION_FIELDS)
      return
    }

    if (placement.phase === 'invalid' || placement.phase === 'checking') {
      focusFirstError(formRef.current, { placement_code: true }, REGISTRATION_FIELDS)
      return
    }

    if (!isSupabaseConfigured) {
      setSubmitError('Registration is not available in this build: Supabase is not configured.')
      return
    }

    setSubmitting(true)

    try {
      const payload = buildRegistrationPayload(values, { termsVersion: TERMS_VERSION })

      const { data, error } = await supabase.auth.signUp({
        email: normalise('email', values.email),
        password: values.password,
        options: { data: payload },
      })

      if (error) throw error

      // `on_auth_user_created` has already run inside GoTrue's own insert, so
      // the Member ID exists whether or not we can read it back yet.
      const memberCode = data?.session ? await readBackMemberCode() : null

      setResult({
        memberCode,
        needsEmailConfirmation: !data?.session,
        email: normalise('email', values.email),
        sponsorCode: sponsor.code,
        sponsorName: sponsor.name,
        placementCode: placement.phase === 'valid' ? placement.code : sponsor.code,
        placementName: placement.phase === 'valid' ? placement.name : sponsor.name,
        placementWasNamed: placement.phase === 'valid',
        leg: normalise('intended_leg', values.intended_leg),
      })

      // On success the passwords are cleared from memory. The rest is kept so
      // the success panel can quote it back.
      setValues((previous) => ({ ...previous, password: '', password_confirm: '' }))
    } catch (error) {
      console.error('[Jeevon] Registration failed:', error)
      // Display the reason and retain every entered value except the passwords.
      // Those are cleared because a failed submit is the one moment a password
      // is most likely to be the thing that was wrong, and leaving it in a form
      // the applicant may walk away from is worse.
      setSubmitError(messageFor(error))
      setValues((previous) => ({ ...previous, password: '', password_confirm: '' }))
      setTouched((previous) => ({ ...previous, password: false, password_confirm: false }))
    } finally {
      setSubmitting(false)
    }
  }

  /* ---- Rendering ------------------------------------------------------- */

  if (result) {
    return <RegistrationComplete result={result} />
  }

  return (
    <AuthShell
      width="lg"
      eyebrow="Join Jeevon"
      title="Register as a distributor"
      intro="Registration is free. You will receive a Member ID straight away, and you can activate your account later with an E-PIN."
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
            <strong className="font-semibold">Registering is free.</strong> No E-PIN and no payment
            is needed on this form. Your account starts as{' '}
            <em className="not-italic font-semibold">pending activation</em> and you activate it
            later from your dashboard, using an E-PIN from your sponsor or from Jeevon.
          </p>
        </div>
      </div>

      <StatusRegion>{submitError && <ErrorPanel>{submitError}</ErrorPanel>}</StatusRegion>

      <form ref={formRef} onSubmit={handleSubmit} noValidate>
        {/* ---- Sponsor, placement and position -------------------------- */}
        <SponsorPlacementSection
          uid={uid}
          fieldId={fieldId}
          values={values}
          visibleErrors={visibleErrors}
          sponsor={sponsor}
          placement={placement}
          onChange={handleChange}
          onBlur={handleBlur}
        />

        {SECTIONS.map((section) => (
          <fieldset key={section.key} className="mt-10">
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
            </div>
          </fieldset>
        ))}

        {/* ---- The login ------------------------------------------------ */}
        <fieldset className="mt-10">
          <legend className="text-xs font-semibold tracking-[0.18em] text-sage-600 uppercase">
            Your login
          </legend>
          <p className="mt-2 text-sm leading-relaxed text-muted">
            You will sign in with your <strong className="font-semibold">Member ID</strong> and this
            password. Your email address works too, and is how a password reset reaches you.
          </p>

          <div className="mt-5 grid gap-5 sm:grid-cols-2">
            <Field
              id={fieldId('password')}
              label="Password"
              error={visibleErrors.password}
              hint="At least 8 characters."
            >
              <input
                id={fieldId('password')}
                name="password"
                type="password"
                value={values.password}
                onChange={handleChange}
                onBlur={handleBlur}
                autoComplete="new-password"
                required
                aria-invalid={Boolean(visibleErrors.password)}
                aria-describedby={describedBy(
                  fieldId('password'),
                  visibleErrors.password,
                  'At least 8 characters.',
                )}
                className={`${CONTROL_CLASSES} ${borderClasses(visibleErrors.password)}`}
              />
            </Field>

            <Field
              id={fieldId('password_confirm')}
              label="Confirm password"
              error={visibleErrors.password_confirm}
            >
              <input
                id={fieldId('password_confirm')}
                name="password_confirm"
                type="password"
                value={values.password_confirm}
                onChange={handleChange}
                onBlur={handleBlur}
                autoComplete="new-password"
                required
                aria-invalid={Boolean(visibleErrors.password_confirm)}
                aria-describedby={describedBy(
                  fieldId('password_confirm'),
                  visibleErrors.password_confirm,
                )}
                className={`${CONTROL_CLASSES} ${borderClasses(visibleErrors.password_confirm)}`}
              />
            </Field>
          </div>
        </fieldset>

        {/* ---- The declarations ----------------------------------------- */}
        <Declarations
          fieldId={fieldId}
          values={values}
          visibleErrors={visibleErrors}
          onChange={handleChange}
          onBlur={handleBlur}
        />

        {/* ---- Submit --------------------------------------------------- */}
        <div className="mt-10 flex flex-col gap-4 border-t border-sand/60 pt-8 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-xs leading-relaxed text-muted sm:max-w-sm">
            Fields marked <span className="text-sage-600">*</span> are required; everything else can
            be added later from your dashboard.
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
              'Register free'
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
 * read back, and through `session_state()` rather than by selecting from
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
/* Sponsor, placement and position                                            */
/* -------------------------------------------------------------------------- */

/**
 * The three fields that decide where in the tree this member will land.
 *
 * Kept together and first, because they are the only ones whose values the
 * applicant usually has to be *told* by somebody else, and because the position
 * means nothing without the placement directly above it.
 */
function SponsorPlacementSection({
  uid,
  fieldId,
  values,
  visibleErrors,
  sponsor,
  placement,
  onChange,
  onBlur,
}) {
  // A typed-but-not-yet-checked Placement ID also reads as `phase: 'empty'`, so
  // the field itself decides whether "under my sponsor" is what was asked for.
  const placementBlank = normalise('placement_code', values.placement_code) === ''

  const sponsorHint = 'Your sponsor’s Member ID — JEE followed by six digits.'
  const placementHint =
    'Optional. The member you want to sit directly under. Leave blank to join under your sponsor.'

  return (
    <fieldset>
      <legend className="text-xs font-semibold tracking-[0.18em] text-sage-600 uppercase">
        Your sponsor and position
      </legend>
      <p className="mt-2 text-sm leading-relaxed text-muted">
        The distributor who introduced you, and where in their team you would like to be placed.
      </p>

      <div className="mt-5 grid gap-5 sm:grid-cols-2">
        <Field
          id={fieldId('sponsor_code')}
          label="Sponsor ID"
          error={visibleErrors.sponsor_code}
          hint={sponsorHint}
          className="sm:col-span-2"
        >
          <input
            id={fieldId('sponsor_code')}
            name="sponsor_code"
            type="text"
            value={values.sponsor_code}
            onChange={onChange}
            onBlur={onBlur}
            placeholder="JEE100001"
            autoComplete="off"
            required
            aria-invalid={Boolean(visibleErrors.sponsor_code)}
            aria-describedby={describedBy(
              fieldId('sponsor_code'),
              visibleErrors.sponsor_code,
              sponsorHint,
            )}
            style={{ textTransform: 'uppercase' }}
            className={`${CONTROL_CLASSES} ${borderClasses(visibleErrors.sponsor_code)}`}
          />
        </Field>

        <SponsorStatus sponsor={sponsor} />

        <Field
          id={fieldId('placement_code')}
          label="Placement ID"
          error={visibleErrors.placement_code}
          hint={placementHint}
          optional
          className="sm:col-span-2"
        >
          <input
            id={fieldId('placement_code')}
            name="placement_code"
            type="text"
            value={values.placement_code}
            onChange={onChange}
            onBlur={onBlur}
            placeholder={sponsor.code ?? 'JEE100007'}
            autoComplete="off"
            aria-invalid={Boolean(visibleErrors.placement_code)}
            aria-describedby={describedBy(
              fieldId('placement_code'),
              visibleErrors.placement_code,
              placementHint,
            )}
            style={{ textTransform: 'uppercase' }}
            className={`${CONTROL_CLASSES} ${borderClasses(visibleErrors.placement_code)}`}
          />
        </Field>

        <PlacementStatus placement={placement} sponsor={sponsor} placementBlank={placementBlank} />

        <PositionChoice
          uid={uid}
          value={values.intended_leg}
          error={visibleErrors.intended_leg}
          placement={placement}
          sponsor={sponsor}
          placementBlank={placementBlank}
          onChange={onChange}
          onBlur={onBlur}
        />
      </div>
    </fieldset>
  )
}

/**
 * The sponsor's name, or why the Member ID cannot be used.
 *
 * Each state announces itself — `aria-live="polite"` for progress and
 * confirmation, `role="alert"` for the refusal — rather than being wired into
 * the field's `aria-describedby`. The answer arrives asynchronously, after the
 * field has been left, so a description on a control nobody is focused on would
 * never be read out.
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
 * The placement member's name, and whether each of their two slots is free.
 *
 * "Spot free" versus "spot taken" is the whole reason this panel exists: a
 * member told only that the ID is valid will pick a side, submit, and then be
 * surprised to land three levels further down. Saying which sides are occupied
 * before they choose turns a surprise into a decision.
 *
 * `left_free` / `right_free` count ANY occupant, including a blocked one, which
 * is stricter than the placement walk's active-only test. A blocked member still
 * holds their slot, so calling it free would promise a placement the database is
 * about to refuse.
 */
function PlacementStatus({ placement, sponsor, placementBlank }) {
  if (placement.phase === 'empty') {
    if (sponsor.phase !== 'valid' || !placementBlank) return null

    return (
      <div className="text-sm text-muted sm:col-span-2">
        <p>
          No Placement ID — you will be placed under{' '}
          <strong className="font-semibold text-ink">{sponsor.name}</strong> ({sponsor.code}).
        </p>
        <p className="mt-1 text-xs">
          Left: <SlotState free={sponsor.leftFree} /> · Right:{' '}
          <SlotState free={sponsor.rightFree} />
        </p>
      </div>
    )
  }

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
        That Placement ID is not in your sponsor’s team. It must be your sponsor, or somebody
        already placed below them. Check it with the person who referred you.
      </p>
    )
  }

  return (
    <div
      aria-live="polite"
      className="rounded-2xl border border-sage-200 bg-sage-50 px-4 py-3 text-sm text-sage-800 sm:col-span-2"
    >
      <p className="flex items-start gap-2">
        <CheckCircleIcon className="mt-0.5 size-4 shrink-0 text-sage-600" />
        <span>
          Placed directly under <strong className="font-semibold">{placement.name}</strong> (
          {placement.code}).
        </span>
      </p>
      <p className="mt-2 pl-6 text-xs">
        Left: <SlotState free={placement.leftFree} /> · Right:{' '}
        <SlotState free={placement.rightFree} />
      </p>
    </div>
  )
}

/** One slot's occupancy, worded the way the applicant has to act on it. */
function SlotState({ free }) {
  if (free === null || free === undefined) return <span className="text-muted">unknown</span>

  return free ? (
    <strong className="font-semibold text-sage-700">spot free</strong>
  ) : (
    <span className="text-ink-soft">
      <strong className="font-semibold">spot taken</strong> — you would be placed below
    </span>
  )
}

/**
 * Left or Right, with no preselected value.
 *
 * A radio group rather than a `<select>`, because a select always shows
 * *something* and the something it shows is a default the applicant did not
 * choose. Two radios with neither checked is the only control that can honestly
 * represent "not yet answered".
 *
 * The hint changes with what is known. Once the placement has been checked it
 * names the member the position is relative to, because "Left" means nothing
 * until you know left of whom — and if that side is already taken it says the
 * member will be placed below rather than letting them discover it afterwards.
 */
function PositionChoice({
  uid,
  value,
  error,
  placement,
  sponsor,
  placementBlank,
  onChange,
  onBlur,
}) {
  const groupId = `${uid}-intended_leg`

  const under =
    placement.phase === 'valid'
      ? `${placement.name} (${placement.code})`
      : sponsor.phase === 'valid'
        ? `${sponsor.name} (${sponsor.code})`
        : null

  // Whose two spots the choice is about: the named placement once it checks
  // out, otherwise the sponsor while the Placement ID is blank. While a named
  // placement is still being checked, or was refused, nothing is known.
  const slots =
    placement.phase === 'valid'
      ? placement
      : placementBlank && sponsor.phase === 'valid'
        ? sponsor
        : null

  /** `true` free, `false` taken, `null` not known yet. */
  const freeOn = (leg) => {
    const free = leg === 'left' ? slots?.leftFree : slots?.rightFree
    return typeof free === 'boolean' ? free : null
  }

  const takenSide = value && freeOn(value) === false ? value : null

  const hint = under
    ? `Which side of ${under} you would like to join.`
    : 'Which side of your placement you would like to join.'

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
        {LEGS.map((leg) => {
          const free = freeOn(leg)

          return (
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
              <span>{LEG_LABELS[leg]}</span>
              {free !== null && (
                <span
                  className={`ml-auto rounded-full border px-2.5 py-0.5 text-xs font-semibold ${
                    free
                      ? 'border-sage-200 bg-sage-50 text-sage-700'
                      : 'border-blush-200 bg-blush-50 text-blush-500'
                  }`}
                >
                  {free ? 'Available' : 'Taken'}
                </span>
              )}
            </label>
          )
        })}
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
          {hint}
          {takenSide && (
            <>
              {' '}
              That side is already taken, so you will be placed in the first free spot below it on
              the same side.
            </>
          )}
        </p>
      )}
    </fieldset>
  )
}

/* -------------------------------------------------------------------------- */
/* The declarations                                                           */
/* -------------------------------------------------------------------------- */

/**
 * The two things the applicant has to affirm.
 *
 * Both required, and both are real statements rather than a single "I agree to
 * everything" — because they are about different things and a member who later
 * disputes one should be able to see which one they ticked. The database records
 * one timestamp and the terms version for the pair; the form is where the
 * "required" lives.
 *
 * Rendered as `<label>` wrapping the checkbox, so the whole sentence is the
 * click target. A declaration with a 16-pixel hit area is a declaration people
 * mis-tick.
 */
function Declarations({ fieldId, values, visibleErrors, onChange, onBlur }) {
  return (
    <fieldset className="mt-10">
      <legend className="text-xs font-semibold tracking-[0.18em] text-sage-600 uppercase">
        Declarations
      </legend>

      <div className="mt-5 grid gap-4">
        <DeclarationCheckbox
          id={fieldId('declaration_terms')}
          name="declaration_terms"
          checked={values.declaration_terms}
          error={visibleErrors.declaration_terms}
          onChange={onChange}
          onBlur={onBlur}
        >
          I have read, understood and accept the Jeevon{' '}
          <strong className="font-semibold">Distributor Agreement</strong>,{' '}
          <strong className="font-semibold">Terms &amp; Conditions</strong> and{' '}
          <strong className="font-semibold">Business Plan</strong>.
        </DeclarationCheckbox>

        <DeclarationCheckbox
          id={fieldId('declaration_sponsor')}
          name="declaration_sponsor"
          checked={values.declaration_sponsor}
          error={visibleErrors.declaration_sponsor}
          onChange={onChange}
          onBlur={onBlur}
        >
          I am <strong className="font-semibold">not already registered</strong> with Jeevon under
          another sponsor, and I understand that{' '}
          <strong className="font-semibold">only one ID is allowed per PAN</strong>.
        </DeclarationCheckbox>
      </div>
    </fieldset>
  )
}

function DeclarationCheckbox({ id, name, checked, error, onChange, onBlur, children }) {
  const errorId = `${id}-error`

  return (
    <div>
      <label
        className={`flex cursor-pointer items-start gap-3 rounded-2xl border px-4 py-4 text-sm leading-relaxed transition-colors duration-200 ${
          checked ? 'border-sage-300 bg-sage-50 text-ink' : `${borderClasses(error)} text-ink-soft`
        }`}
      >
        <input
          id={id}
          name={name}
          type="checkbox"
          checked={Boolean(checked)}
          onChange={onChange}
          onBlur={onBlur}
          required
          aria-invalid={Boolean(error)}
          aria-describedby={error ? errorId : undefined}
          className="mt-0.5 size-4 shrink-0 accent-sage-600"
        />
        <span>
          {children}
          <span className="ml-1 text-sage-600" aria-hidden="true">
            *
          </span>
        </span>
      </label>

      {error && (
        <p id={errorId} className="mt-1.5 flex items-start gap-1.5 text-xs text-blush-500">
          <AlertIcon className="mt-0.5 size-3.5 shrink-0" />
          {error}
        </p>
      )}
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* One control from the field table                                           */
/* -------------------------------------------------------------------------- */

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
          <option value="">{field.placeholderOption ?? 'Prefer not to say'}</option>
          {field.options.map((option) => (
            <option key={option} value={option}>
              {/* The state list is already display-cased; the enum lists are not. */}
              {field.placeholderOption ? option : titleCase(option)}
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
        <input
          {...shared}
          type={field.type}
          inputMode={field.inputMode}
          placeholder={field.placeholder}
          autoComplete={field.autoComplete}
          // The 18-year rule in the native picker as well as in the error text,
          // so the invalid dates are not offered in the first place.
          max={field.maxIsAdultDob ? latestAdultDob() : undefined}
          // Pasting into a "re-enter" field defeats the point of it: a pasted
          // copy of a mistyped number matches the mistyped number.
          onPaste={field.noPaste ? (event) => event.preventDefault() : undefined}
          // `style` rather than a Tailwind class because `text-transform` on an
          // input is presentation only — the value in state is normalised by
          // `lib/validate.js`, which is what the database sees.
          style={field.uppercase ? { textTransform: 'uppercase' } : undefined}
        />
      )}
    </Field>
  )
}

/* -------------------------------------------------------------------------- */
/* The outcome                                                                */
/* -------------------------------------------------------------------------- */

/**
 * The success panel.
 *
 * Two shapes, because the stack decides which one applies. When GoTrue issues a
 * session at sign-up, the Member ID is read back and shown. When email
 * confirmation is required, `signUp` returns no session, so `session_state()`
 * has nothing to answer with and the Member ID cannot be shown yet. It *exists*
 * either way: `on_auth_user_created` ran inside GoTrue's insert.
 *
 * Either way the panel says the same thing about signing in: use the MEMBER ID
 * and the password just chosen. That is the instruction most worth being
 * explicit about, because it is the part that changed.
 */
function RegistrationComplete({ result }) {
  const {
    memberCode,
    needsEmailConfirmation,
    email,
    sponsorCode,
    sponsorName,
    placementCode,
    placementName,
    placementWasNamed,
    leg,
  } = result

  return (
    <AuthShell
      eyebrow="Registered"
      title="Welcome to Jeevon"
      footer={
        <p>
          <Link to="/login" className="font-semibold text-sage-700 underline hover:text-sage-800">
            Go to sign in
          </Link>
        </p>
      }
    >
      <StatusRegion>
        <SuccessPanel>
          {needsEmailConfirmation ? (
            <>
              <strong className="font-semibold">Your registration is in.</strong> We have sent a
              confirmation link to {email}. Open it to finish setting up your login — your Member ID
              is waiting on your dashboard.
            </>
          ) : (
            <>
              <strong className="font-semibold">Your registration is complete.</strong> Your Member
              ID has been issued and your account is ready to activate.
            </>
          )}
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
          <dt className="text-sm font-medium text-ink">Sponsor</dt>
          <dd className="text-sm text-ink-soft">
            {sponsorName} ({sponsorCode})
          </dd>
        </div>

        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-4">
          <dt className="text-sm font-medium text-ink">Placement</dt>
          <dd className="text-sm text-ink-soft">
            {placementName} ({placementCode})
            {!placementWasNamed && <span className="text-muted"> — your sponsor</span>}
          </dd>
        </div>

        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-4">
          <dt className="text-sm font-medium text-ink">Side</dt>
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

      <div className="mt-8 rounded-2xl border border-sage-200 bg-sage-50 px-4 py-4 text-sm">
        <p className="font-semibold text-ink">How to sign in</p>
        <p className="mt-2 leading-relaxed text-sage-800">
          Use your <strong className="font-semibold">Member ID</strong>
          {memberCode && (
            <>
              {' '}
              (<span className="font-mono font-semibold">{memberCode}</span>)
            </>
          )}{' '}
          and the password you just chose. Your email address works in the same field if you prefer
          it.
        </p>
        <p className="mt-3 leading-relaxed text-sage-800">
          Your exact position in the tree is decided when you activate with an E-PIN — the side you
          chose, under {placementName}, or the first free spot below it.
        </p>
      </div>
    </AuthShell>
  )
}
