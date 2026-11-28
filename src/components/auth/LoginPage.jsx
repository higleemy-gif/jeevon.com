import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Link, Navigate, useLocation, useNavigate } from 'react-router'
import { useAuth } from '../../hooks/useAuth'
import { HOME_PATH, IS_ADMIN_APP } from '../../config/appRole'
import { messageFor, MESSAGES, NUMBER_NOT_REGISTERED } from '../../lib/errors'
import { MOBILE_SHAPE, OTP_LENGTH, OTP_SHAPE, normalise, toE164 } from '../../lib/validate'
import Field, { describedBy } from '../form/Field'
import { CONTROL_CLASSES, borderClasses } from '../form/controls'
import StatusRegion, { ErrorPanel } from '../form/StatusRegion'
import { focusFirstError } from '../form/focusFirstError'
import { AlertIcon, SpinnerIcon } from '../icons'
import AuthShell from './AuthShell'

/**
 * Sign-in: a mobile number, then the code that number receives.
 *
 * There is no password anywhere in here, and no "forgotten your password" link,
 * because there is nothing to forget. The mobile number is the only login
 * identity and possession of the handset is the only credential.
 *
 * Four things here are requirements or deliberate trades rather than taste.
 *
 * **Two steps, one page, one phone number.** `requestOtp` and `verifyOtp` must
 * be given byte-identical `phone` strings — GoTrue looks the one-time token up
 * by (phone, token), so a second spelling of the same number is a different
 * lookup that finds nothing. So the E.164 string is computed ONCE, when the code
 * is requested, and held in `sentTo` for the verify call. The verify step never
 * re-derives it from the input, which is also why the number field is disabled
 * rather than hidden on step two: the member can see what they are waiting on.
 *
 * **An unregistered number is named as such (and R4.7 is consciously traded
 * away).** The old form gave one message for an unknown address and a wrong
 * password, so it could not be used to discover who has an account. An OTP form
 * has no equivalent cover: `shouldCreateUser: false` means GoTrue refuses an
 * unknown number outright, and the only alternative to saying so is to claim a
 * code is on its way and leave the member on a verify screen waiting for an SMS
 * that cannot arrive. See `NUMBER_NOT_REGISTERED` in `lib/errors.js`.
 *
 * **Resending is rate limited in the UI, not only by the error.** GoTrue allows
 * one SMS per number per 60 seconds and answers a sooner request with
 * `over_sms_send_rate_limit`. A countdown that disables the button says the same
 * thing before the member spends an attempt discovering it — and every attempt
 * is a real message Jeevon pays for.
 *
 * **The retained path is replayed exactly once (R2.3).** `RequireAuth` puts
 * `{ from }` in the `<Navigate>` state, this page reads `location.state?.from`
 * once on mount, and on success navigates there with `replace: true`. Single-use
 * falls out of the mechanism rather than needing a flag: the state lives on the
 * history entry the successful navigation replaces, so a second sign-in finds no
 * `from` and lands on `/dashboard`. Nothing is written to `sessionStorage`, so
 * there is no stale path to replay tomorrow.
 */

/** One field per step, which is what `focusFirstError` walks. */
const PHONE_FIELDS = ['mobile']
const CODE_FIELDS = ['otp']

/** GoTrue's `SMS_MAX_FREQUENCY` default: one message per number per minute. */
const RESEND_COOLDOWN_S = 60

export default function LoginPage() {
  const uid = useId()
  const fieldId = (name) => `${uid}-${name}`
  const formRef = useRef(null)
  const otpRef = useRef(null)

  const navigate = useNavigate()
  const location = useLocation()
  const { phase, session, requestOtp, verifyOtp } = useAuth()

  /** `'phone'` while asking for the number, `'code'` once an SMS is out. */
  const [step, setStep] = useState('phone')

  const [values, setValues] = useState({ mobile: '', otp: '' })
  const [errors, setErrors] = useState({})
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState(null)

  /**
   * The exact E.164 string the code was sent to.
   *
   * The single source of truth for step two. Set when a send succeeds, cleared
   * when the member goes back to change the number.
   */
  const [sentTo, setSentTo] = useState(null)

  const [cooldown, setCooldown] = useState(0)
  const [resending, setResending] = useState(false)

  /**
   * Where to go once signed in.
   *
   * Read once, on mount, and deliberately not kept in sync with
   * `location.state` afterwards: the value has to survive the re-render that the
   * successful sign-in causes, and reading it live would find it already gone.
   */
  const from = useMemo(() => location.state?.from ?? null, [])

  /** Why the visitor is here, if they did not arrive by choice. */
  const reason = location.state?.reason ?? null

  /* ---- The resend countdown -------------------------------------------- */

  useEffect(() => {
    if (cooldown <= 0) return
    const timer = setTimeout(() => setCooldown((seconds) => seconds - 1), 1000)
    return () => clearTimeout(timer)
  }, [cooldown])

  /* ---- Focus the code field when it appears ---------------------------- */

  // `autoFocus` cannot do this: the input is already mounted-and-unmounted by
  // the step switch, and React only honours `autoFocus` on the first mount.
  useEffect(() => {
    if (step === 'code') otpRef.current?.focus()
  }, [step])

  /* ---- Already signed in ----------------------------------------------- */

  // Somebody who is already signed in has no business on this page — a bookmark
  // to /login, or the back button after signing in. Send them on rather than
  // showing a form that would immediately redirect anyway. The `blocked` reason
  // is the exception: `RequireAuth` has just signed that session out and the
  // state may not have settled yet, so the message must get a chance to render.
  if (phase === 'ready' && session && reason !== 'blocked') {
    return <Navigate to={from ?? HOME_PATH} replace />
  }

  /* ---- Handlers -------------------------------------------------------- */

  function handleChange(event) {
    const { name, value } = event.target

    // Both fields are digits-only, and stripping as the member types is kinder
    // than refusing afterwards: a number pasted as "+91 98765 43210" becomes the
    // ten digits the form wants instead of an error message about punctuation.
    const digits = value.replace(/\D/g, '')

    setValues((previous) => ({ ...previous, [name]: digits }))
    setErrors((previous) => (previous[name] ? { ...previous, [name]: undefined } : previous))
    setSubmitError(null)
  }

  /** Step one: send a code to the number in the form. */
  async function handleRequest(event) {
    event.preventDefault()
    setSubmitError(null)

    const mobile = normalise('mobile', values.mobile)

    const nextErrors = {}
    if (!mobile) {
      nextErrors.mobile = 'Please enter your mobile number.'
    } else if (!MOBILE_SHAPE.test(mobile)) {
      nextErrors.mobile = 'Enter a 10-digit mobile number, without the +91.'
    }

    setErrors(nextErrors)
    if (Object.keys(nextErrors).length > 0) {
      focusFirstError(formRef.current, nextErrors, PHONE_FIELDS)
      return
    }

    const phone = toE164(mobile)

    setSubmitting(true)

    // `shouldCreateUser: false`: signing in must never create an account. A
    // member who fat-fingers one digit should be told the number is not
    // registered, not handed a brand-new login with no sponsor, no Member ID and
    // no way to tell what went wrong.
    const { error } = await requestOtp(phone, { shouldCreateUser: false })

    setSubmitting(false)

    if (error) {
      console.error('[Jeevon] Could not send a sign-in code:', error)
      setSubmitError(error.code === 'otp_disabled' ? NUMBER_NOT_REGISTERED : messageFor(error))
      return
    }

    setSentTo(phone)
    setCooldown(RESEND_COOLDOWN_S)
    setStep('code')
  }

  /** Step two: exchange the code for a session. */
  async function handleVerify(event) {
    event.preventDefault()
    setSubmitError(null)

    const otp = values.otp.trim()

    const nextErrors = {}
    if (!otp) {
      nextErrors.otp = 'Please enter the code we sent you.'
    } else if (!OTP_SHAPE.test(otp)) {
      nextErrors.otp = `The code is ${OTP_LENGTH} digits.`
    }

    setErrors(nextErrors)
    if (Object.keys(nextErrors).length > 0) {
      focusFirstError(formRef.current, nextErrors, CODE_FIELDS)
      return
    }

    setSubmitting(true)

    const { error } = await verifyOtp(sentTo, otp)

    if (error) {
      console.error('[Jeevon] Sign-in failed:', error)
      setSubmitError(messageFor(error))
      // Clear the code, for the same reason the password used to be cleared: a
      // failed verify is the one moment the code is most likely to be the thing
      // that was wrong, and a stale value in the box invites a second identical
      // submit.
      setValues((previous) => ({ ...previous, otp: '' }))
      setSubmitting(false)
      otpRef.current?.focus()
      return
    }

    // Where to land. A retained `from` always wins — the user asked for a
    // specific page and R2.3 is about getting them back to it. Otherwise the
    // default is this app's home: /dashboard on the member app, /admin on the
    // admin app. The two apps are separate origins, so there is no cross-area
    // routing to guess at here.
    //
    // `replace: true` is what consumes the retained path: it overwrites the
    // history entry the `from` state was attached to.
    navigate(from ?? HOME_PATH, { replace: true })
  }

  /** Send another code to the same number. */
  async function handleResend() {
    if (cooldown > 0 || resending) return

    setSubmitError(null)
    setResending(true)

    const { error } = await requestOtp(sentTo, { shouldCreateUser: false })

    setResending(false)

    if (error) {
      console.error('[Jeevon] Could not resend the sign-in code:', error)
      setSubmitError(messageFor(error))
      return
    }

    setValues((previous) => ({ ...previous, otp: '' }))
    setCooldown(RESEND_COOLDOWN_S)
    otpRef.current?.focus()
  }

  /** Back to step one, so a wrong number can be corrected. */
  function handleChangeNumber() {
    setStep('phone')
    setSentTo(null)
    setCooldown(0)
    setValues((previous) => ({ ...previous, otp: '' }))
    setErrors({})
    setSubmitError(null)
  }

  /* ---- Rendering ------------------------------------------------------- */

  return (
    <AuthShell
      eyebrow={IS_ADMIN_APP ? 'Administrator sign-in' : 'Member sign-in'}
      title={IS_ADMIN_APP ? 'Admin sign in' : 'Sign in to Jeevon'}
      intro={
        step === 'code'
          ? `Enter the ${OTP_LENGTH}-digit code we sent by SMS.`
          : IS_ADMIN_APP
            ? 'Enter the mobile number on your administrator account and we will text you a code.'
            : 'Enter your mobile number and we will text you a code. No password needed.'
      }
      footer={
        IS_ADMIN_APP ? null : (
          <p>
            No Member ID yet?{' '}
            <Link
              to="/register"
              className="font-semibold text-sage-700 underline hover:text-sage-800"
            >
              Register free
            </Link>
          </p>
        )
      }
    >
      <ArrivalNotice reason={reason} from={from} />

      <StatusRegion>{submitError && <ErrorPanel>{submitError}</ErrorPanel>}</StatusRegion>

      <form
        ref={formRef}
        onSubmit={step === 'code' ? handleVerify : handleRequest}
        noValidate
        className="grid gap-5"
      >
        <Field
          id={fieldId('mobile')}
          label="Mobile number"
          error={errors.mobile}
          hint="10 digits, without the +91."
        >
          <div className="flex items-stretch gap-2">
            <span
              // Not an input: the country code is a constant, not a choice, and a
              // field a member can edit is a field they can get wrong.
              aria-hidden="true"
              className="inline-flex shrink-0 items-center rounded-2xl border border-sand bg-cream/60 px-3.5 text-base text-ink-soft"
            >
              +91
            </span>
            <input
              id={fieldId('mobile')}
              name="mobile"
              type="tel"
              inputMode="numeric"
              maxLength={10}
              value={values.mobile}
              onChange={handleChange}
              autoComplete="tel-national"
              placeholder="98765 43210"
              required
              autoFocus
              disabled={step === 'code'}
              aria-invalid={Boolean(errors.mobile)}
              aria-describedby={describedBy(
                fieldId('mobile'),
                errors.mobile,
                '10 digits, without the +91.',
              )}
              className={`${CONTROL_CLASSES} ${borderClasses(errors.mobile)} disabled:cursor-not-allowed disabled:bg-cream/50 disabled:text-muted`}
            />
          </div>
        </Field>

        {step === 'code' && (
          <>
            <Field
              id={fieldId('otp')}
              label="Verification code"
              error={errors.otp}
              hint={`The ${OTP_LENGTH} digits we sent to +91 ${values.mobile}.`}
            >
              <input
                ref={otpRef}
                id={fieldId('otp')}
                name="otp"
                type="text"
                inputMode="numeric"
                maxLength={OTP_LENGTH}
                value={values.otp}
                onChange={handleChange}
                // The one autocomplete token browsers and mobile keyboards use
                // to offer the code straight from the SMS notification.
                autoComplete="one-time-code"
                placeholder="123456"
                required
                aria-invalid={Boolean(errors.otp)}
                aria-describedby={describedBy(
                  fieldId('otp'),
                  errors.otp,
                  `The ${OTP_LENGTH} digits we sent to +91 ${values.mobile}.`,
                )}
                className={`${CONTROL_CLASSES} ${borderClasses(errors.otp)} font-mono tracking-[0.3em]`}
              />
            </Field>

            <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
              <button
                type="button"
                onClick={handleResend}
                disabled={cooldown > 0 || resending}
                className="font-medium text-sage-700 underline hover:text-sage-800 disabled:cursor-not-allowed disabled:text-muted disabled:no-underline"
              >
                {resending
                  ? 'Sending…'
                  : cooldown > 0
                    ? `Resend code in ${cooldown}s`
                    : 'Resend code'}
              </button>

              <button
                type="button"
                onClick={handleChangeNumber}
                className="font-medium text-sage-700 underline hover:text-sage-800"
              >
                Change number
              </button>
            </div>
          </>
        )}

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={submitting}
            aria-busy={submitting}
            className="inline-flex items-center justify-center gap-2 rounded-full bg-sage-600 px-8 py-3.5 text-base font-semibold text-ivory shadow-soft transition-all duration-300 hover:-translate-y-0.5 hover:bg-sage-700 hover:shadow-lift disabled:translate-y-0 disabled:cursor-not-allowed disabled:bg-sage-400 disabled:shadow-none"
          >
            {submitting ? (
              <>
                <SpinnerIcon className="size-5" />
                {step === 'code' ? 'Signing in…' : 'Sending code…'}
              </>
            ) : step === 'code' ? (
              'Verify and sign in'
            ) : (
              'Send me a code'
            )}
          </button>
        </div>
      </form>
    </AuthShell>
  )
}

/**
 * Why the visitor was sent here.
 *
 * Three cases, and they are not interchangeable. `blocked` is R2.9's message and
 * has to name the support route, because the member cannot fix it themselves.
 * `expired` follows a `PGRST301` and means "sign in again", which is mildly
 * reassuring rather than alarming. A retained `from` means they asked for a page
 * that needs a session, and saying so is what stops the redirect feeling
 * arbitrary.
 */
function ArrivalNotice({ reason, from }) {
  if (reason === 'blocked') {
    return (
      <div
        role="alert"
        className="mb-8 flex items-start gap-3 rounded-2xl border border-blush-200 bg-blush-50 px-4 py-4 text-sm"
      >
        <AlertIcon className="mt-0.5 size-5 shrink-0 text-blush-500" />
        <p className="text-ink-soft">
          {MESSAGES.JV004} You have been signed out. Call or WhatsApp Jeevon support and we will
          explain what happened and what to do next.
        </p>
      </div>
    )
  }

  if (reason === 'expired') {
    return (
      <div
        role="status"
        className="mb-8 flex items-start gap-3 rounded-2xl border border-sand bg-cream/60 px-4 py-4 text-sm"
      >
        <AlertIcon className="mt-0.5 size-5 shrink-0 text-muted" />
        <p className="text-ink-soft">{MESSAGES.PGRST301}</p>
      </div>
    )
  }

  if (reason === 'signed-out') {
    return (
      <div
        role="status"
        className="mb-8 flex items-start gap-3 rounded-2xl border border-sand bg-cream/60 px-4 py-4 text-sm"
      >
        <p className="text-ink-soft">You have been signed out. Sign in again whenever you like.</p>
      </div>
    )
  }

  if (from) {
    return (
      <div
        role="status"
        className="mb-8 rounded-2xl border border-sand bg-cream/60 px-4 py-4 text-sm text-ink-soft"
      >
        Please sign in to continue to{' '}
        <code className="rounded bg-ivory px-1.5 py-0.5 font-mono text-xs">{from}</code>.
      </div>
    )
  }

  return null
}
