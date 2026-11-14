import { useEffect, useId, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { supabase, isSupabaseConfigured } from '../../lib/supabase'
import { messageFor } from '../../lib/errors'
import { EMAIL_SHAPE, MINIMUM_PASSWORD_LENGTH } from '../../lib/validate'
import Field, { describedBy } from '../form/Field'
import { CONTROL_CLASSES, borderClasses } from '../form/controls'
import StatusRegion, { ErrorPanel, SuccessPanel } from '../form/StatusRegion'
import { focusFirstError } from '../form/focusFirstError'
import { SpinnerIcon } from '../icons'
import AuthShell from './AuthShell'

/**
 * Password reset — one route, two steps.
 *
 * The recovery email's link comes back to the application carrying its token in
 * the URL fragment. `detectSessionInUrl` is a supabase-js v2 default, so the
 * client consumes that fragment on load, establishes a recovery session and
 * emits a `PASSWORD_RECOVERY` auth event. At that point the member needs a
 * *set a new password* form, not the *request a reset* form they started with.
 *
 * Both live here, on `/forgot-password`, chosen by which step applies. The
 * alternative — a second `/reset-password` route — would add a route R2.1 does
 * not name, and would mean the recovery link breaking if that route were ever
 * renamed. One route, two steps, and the route set stays exactly as specified.
 *
 * **The confirmation is identical whether or not the address is registered
 * (R4.8).** Same wording, same panel, same timing. Saying "no account with that
 * address" would let anyone enumerate who is registered, which is the same
 * reason the sign-in page has one message for two failures. Supabase's
 * `resetPasswordForEmail` is built the same way: it reports success regardless.
 */

export default function ForgotPasswordPage() {
  const [step, setStep] = useState('request')

  /* ---- Which step applies ---------------------------------------------- */

  useEffect(() => {
    if (!isSupabaseConfigured) return

    const { data } = supabase.auth.onAuthStateChange((event) => {
      // Sets state only. Never awaits a Supabase call — supabase-js serialises
      // auth operations and the client deadlocks if a callback does.
      if (event === 'PASSWORD_RECOVERY') setStep('update')
    })

    return () => data?.subscription?.unsubscribe()
  }, [])

  return step === 'update' ? <SetNewPassword /> : <RequestReset />
}

/* -------------------------------------------------------------------------- */
/* Step 1 — request the email                                                 */
/* -------------------------------------------------------------------------- */

function RequestReset() {
  const uid = useId()
  const emailId = `${uid}-email`
  const formRef = useRef(null)

  const [email, setEmail] = useState('')
  const [error, setError] = useState(null)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState(null)
  const [sent, setSent] = useState(false)

  async function handleSubmit(event) {
    event.preventDefault()
    setSubmitError(null)

    const trimmed = email.trim().toLowerCase()

    // The shape is checked because a typo is the likeliest reason an email never
    // arrives, and catching it here is the one piece of help this form can
    // honestly give. Whether the address exists is not checked, and cannot be.
    const nextError = !trimmed
      ? 'Please enter your email address.'
      : !EMAIL_SHAPE.test(trimmed)
        ? 'Enter an email address like name@example.com.'
        : null

    setError(nextError)
    if (nextError) {
      focusFirstError(formRef.current, { email: nextError }, ['email'])
      return
    }

    if (!isSupabaseConfigured) {
      setSubmitError('Password reset is not available in this build: Supabase is not configured.')
      return
    }

    setSubmitting(true)

    try {
      // The link must come back to this same route, because this is where the
      // set-new-password step lives.
      const { error } = await supabase.auth.resetPasswordForEmail(trimmed, {
        redirectTo: `${window.location.origin}/forgot-password`,
      })
      if (error) throw error

      setSent(true)
    } catch (caught) {
      console.error('[Jeevon] Could not send the reset email:', caught)
      // A rate limit is the one failure worth surfacing: it is temporary and the
      // member can act on it. Everything else would leak whether the address is
      // registered, so it is reported as the generic failure.
      setSubmitError(messageFor(caught))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <AuthShell
      eyebrow="Password reset"
      title="Reset your password"
      intro="Enter the email address you registered with and we will send you a link to set a new password."
      footer={
        <p>
          Remembered it?{' '}
          <Link to="/login" className="font-semibold text-sage-700 underline hover:text-sage-800">
            Back to sign-in
          </Link>
        </p>
      }
    >
      <StatusRegion>
        {sent && (
          <SuccessPanel>
            <strong className="font-semibold">Check your email.</strong> If an account exists for{' '}
            {email.trim().toLowerCase()}, a link to set a new password is on its way. The link
            works once and expires after an hour.
          </SuccessPanel>
        )}
        {submitError && <ErrorPanel>{submitError}</ErrorPanel>}
      </StatusRegion>

      {!sent && (
        <form ref={formRef} onSubmit={handleSubmit} noValidate className="grid gap-5">
          <Field id={emailId} label="Email address" error={error}>
            <input
              id={emailId}
              name="email"
              type="email"
              value={email}
              onChange={(event) => {
                setEmail(event.target.value)
                setError(null)
                setSubmitError(null)
              }}
              autoComplete="email"
              placeholder="you@example.com"
              required
              autoFocus
              aria-invalid={Boolean(error)}
              aria-describedby={describedBy(emailId, error)}
              className={`${CONTROL_CLASSES} ${borderClasses(error)}`}
            />
          </Field>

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
                  Sending…
                </>
              ) : (
                'Send reset link'
              )}
            </button>
          </div>
        </form>
      )}
    </AuthShell>
  )
}

/* -------------------------------------------------------------------------- */
/* Step 2 — set the new password                                              */
/* -------------------------------------------------------------------------- */

const UPDATE_FIELD_ORDER = ['password', 'confirmation']

function SetNewPassword() {
  const uid = useId()
  const fieldId = (name) => `${uid}-${name}`
  const formRef = useRef(null)
  const navigate = useNavigate()

  const [values, setValues] = useState({ password: '', confirmation: '' })
  const [errors, setErrors] = useState({})
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState(null)
  const [done, setDone] = useState(false)

  function handleChange(event) {
    const { name, value } = event.target

    setValues((previous) => ({ ...previous, [name]: value }))
    setErrors((previous) => (previous[name] ? { ...previous, [name]: undefined } : previous))
    setSubmitError(null)
  }

  async function handleSubmit(event) {
    event.preventDefault()
    setSubmitError(null)

    const nextErrors = {}

    if (!values.password) {
      nextErrors.password = 'Please choose a new password.'
    } else if (values.password.length < MINIMUM_PASSWORD_LENGTH) {
      nextErrors.password = `Please choose a password of at least ${MINIMUM_PASSWORD_LENGTH} characters.`
    }

    // Typed twice because a password set from an email link cannot be recovered
    // from a typo without starting the whole flow again.
    if (values.confirmation !== values.password) {
      nextErrors.confirmation = 'The two passwords do not match.'
    }

    setErrors(nextErrors)
    if (Object.keys(nextErrors).length > 0) {
      focusFirstError(formRef.current, nextErrors, UPDATE_FIELD_ORDER)
      return
    }

    setSubmitting(true)

    try {
      const { error } = await supabase.auth.updateUser({ password: values.password })
      if (error) throw error

      setDone(true)
      setValues({ password: '', confirmation: '' })

      // The recovery session is a real session, so the member is now signed in.
      // Send them where they were going.
      setTimeout(() => navigate('/dashboard', { replace: true }), 1500)
    } catch (caught) {
      console.error('[Jeevon] Could not set the new password:', caught)
      setSubmitError(messageFor(caught))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <AuthShell
      eyebrow="Password reset"
      title="Choose a new password"
      intro="Your reset link checked out. Set a new password and we will take you to your dashboard."
    >
      <StatusRegion>
        {done && (
          <SuccessPanel>
            <strong className="font-semibold">Your password has been changed.</strong> Taking you
            to your dashboard…
          </SuccessPanel>
        )}
        {submitError && <ErrorPanel>{submitError}</ErrorPanel>}
      </StatusRegion>

      {!done && (
        <form ref={formRef} onSubmit={handleSubmit} noValidate className="grid gap-5">
          <Field
            id={fieldId('password')}
            label="New password"
            error={errors.password}
            hint={`At least ${MINIMUM_PASSWORD_LENGTH} characters.`}
          >
            <input
              id={fieldId('password')}
              name="password"
              type="password"
              value={values.password}
              onChange={handleChange}
              autoComplete="new-password"
              required
              autoFocus
              aria-invalid={Boolean(errors.password)}
              aria-describedby={describedBy(
                fieldId('password'),
                errors.password,
                `At least ${MINIMUM_PASSWORD_LENGTH} characters.`,
              )}
              className={`${CONTROL_CLASSES} ${borderClasses(errors.password)}`}
            />
          </Field>

          <Field
            id={fieldId('confirmation')}
            label="Confirm new password"
            error={errors.confirmation}
          >
            <input
              id={fieldId('confirmation')}
              name="confirmation"
              type="password"
              value={values.confirmation}
              onChange={handleChange}
              autoComplete="new-password"
              required
              aria-invalid={Boolean(errors.confirmation)}
              aria-describedby={describedBy(fieldId('confirmation'), errors.confirmation)}
              className={`${CONTROL_CLASSES} ${borderClasses(errors.confirmation)}`}
            />
          </Field>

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
                  Saving…
                </>
              ) : (
                'Set new password'
              )}
            </button>
          </div>
        </form>
      )}
    </AuthShell>
  )
}
