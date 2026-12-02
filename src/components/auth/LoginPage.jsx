import { useId, useMemo, useRef, useState } from 'react'
import { Link, Navigate, useLocation, useNavigate } from 'react-router'
import { useAuth } from '../../hooks/useAuth'
import { HOME_PATH, IS_ADMIN_APP } from '../../config/appRole'
import { messageFor, MESSAGES } from '../../lib/errors'
import Field, { describedBy } from '../form/Field'
import { CONTROL_CLASSES, borderClasses } from '../form/controls'
import StatusRegion, { ErrorPanel } from '../form/StatusRegion'
import { focusFirstError } from '../form/focusFirstError'
import { AlertIcon, SpinnerIcon } from '../icons'
import AuthShell from './AuthShell'

/**
 * Sign-in.
 *
 * Two things here are requirements rather than taste.
 *
 * **One error message for every failure (R4.7).** An unknown Member ID, an
 * unknown email address and a wrong password all produce the same sentence,
 * because telling them apart turns the form into an account-enumeration oracle:
 * anyone could discover which accounts exist by watching which message comes
 * back, and Member IDs are sequential so the range could simply be walked.
 * GoTrue already does this for email — both arrive as `invalid_credentials` —
 * and the Worker's `/api/login` route returns that same code for the Member ID
 * path, including for an ID that matches nobody.
 *
 * **The field takes either identifier, and the server decides which.** See the
 * comment on the input itself, and `signIn` in `AuthProvider` for why a Member
 * ID cannot be resolved in the browser.
 *
 * **The retained path is replayed exactly once (R2.3).** `RequireAuth` puts
 * `{ from }` in the `<Navigate>` state, this page reads `location.state?.from`,
 * and on success navigates there with `replace: true`. Single-use falls out of
 * the mechanism rather than needing a flag: the state lives on the history entry
 * that the successful navigation replaces, so a second sign-in finds no `from`
 * and lands on `/dashboard`. Nothing is written to `sessionStorage`, so there is
 * no stale path to replay tomorrow.
 */

const FIELD_ORDER = ['identifier', 'password']

export default function LoginPage() {
  const uid = useId()
  const fieldId = (name) => `${uid}-${name}`
  const formRef = useRef(null)

  const navigate = useNavigate()
  const location = useLocation()
  const { phase, session, signIn } = useAuth()

  const [values, setValues] = useState({ identifier: '', password: '' })
  const [errors, setErrors] = useState({})
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState(null)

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

    setValues((previous) => ({ ...previous, [name]: value }))
    setErrors((previous) => (previous[name] ? { ...previous, [name]: undefined } : previous))
    setSubmitError(null)
  }

  async function handleSubmit(event) {
    event.preventDefault()
    setSubmitError(null)

    // Only presence is checked. A shape check on the email would report "that
    // is not an email address" for a value that is simply not registered, which
    // is both unhelpful and the enumeration hint R4.7 is trying to avoid.
    const nextErrors = {}
    if (!values.identifier.trim()) {
      nextErrors.identifier = IS_ADMIN_APP
        ? 'Please enter your email address.'
        : 'Please enter your Member ID or email address.'
    }
    if (!values.password) nextErrors.password = 'Please enter your password.'

    setErrors(nextErrors)
    if (Object.keys(nextErrors).length > 0) {
      focusFirstError(formRef.current, nextErrors, FIELD_ORDER)
      return
    }

    setSubmitting(true)

    const { error } = await signIn(values.identifier, values.password)

    if (error) {
      console.error('[Jeevon] Sign-in failed:', error)
      setSubmitError(messageFor(error))
      setValues((previous) => ({ ...previous, password: '' }))
      setSubmitting(false)
      return
    }

    // Where to land. A retained `from` always wins — the user asked for a
    // specific page and R2.3 is about getting them back to it. Otherwise the
    // default is this app's home: /dashboard on the member app, /admin on the
    // admin app. The two apps are separate origins, so there is no cross-area
    // routing to guess at here — the admin site only ever lands on /admin, the
    // member site only ever on /dashboard.
    const destination = from ?? HOME_PATH

    // `replace: true` is what consumes the retained path: it overwrites the
    // history entry the `from` state was attached to.
    navigate(destination, { replace: true })
  }

  /* ---- Rendering ------------------------------------------------------- */

  return (
    <AuthShell
      eyebrow={IS_ADMIN_APP ? 'Administrator sign-in' : 'Member sign-in'}
      title={IS_ADMIN_APP ? 'Admin sign in' : 'Sign in to Jeevon'}
      intro={
        IS_ADMIN_APP
          ? 'Sign in with your administrator account to reach the Jeevon console.'
          : 'Use your Member ID — or the email address you registered with — and your password.'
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

      <form ref={formRef} onSubmit={handleSubmit} noValidate className="grid gap-5">
        {/*
          ONE FIELD FOR BOTH IDENTIFIERS on the member site. A member knows
          their Member ID — it is on their dashboard, on their referral link and
          on everything they are sent — far better than the address they
          registered with months ago. Two separate fields, or a radio to pick
          which kind of identifier you are about to type, would be asking the
          member to do work the server can do by looking at the value.

          `type="text"`, not `type="email"`: a browser will refuse to submit
          `JEE100042` from an email input and show its own validation bubble,
          which is a dead end the member cannot read their way out of. The shape
          is decided server-side either way.

          The admin console keeps the email-only wording. Administrators have no
          Member ID — an administrator is a row in `admin_users` and nothing in
          `members` — so offering them one would be offering something that
          cannot work.
        */}
        <Field
          id={fieldId('identifier')}
          label={IS_ADMIN_APP ? 'Email address' : 'Member ID or email'}
          error={errors.identifier}
          hint={IS_ADMIN_APP ? undefined : 'For example JEE100042, or the email you registered with.'}
        >
          <input
            id={fieldId('identifier')}
            name="identifier"
            type={IS_ADMIN_APP ? 'email' : 'text'}
            value={values.identifier}
            onChange={handleChange}
            autoComplete={IS_ADMIN_APP ? 'email' : 'username'}
            placeholder={IS_ADMIN_APP ? 'you@example.com' : 'JEE100042'}
            required
            autoFocus
            aria-invalid={Boolean(errors.identifier)}
            aria-describedby={describedBy(
              fieldId('identifier'),
              errors.identifier,
              IS_ADMIN_APP ? undefined : 'For example JEE100042, or the email you registered with.',
            )}
            className={`${CONTROL_CLASSES} ${borderClasses(errors.identifier)}`}
          />
        </Field>

        <Field id={fieldId('password')} label="Password" error={errors.password}>
          <input
            id={fieldId('password')}
            name="password"
            type="password"
            value={values.password}
            onChange={handleChange}
            autoComplete="current-password"
            required
            aria-invalid={Boolean(errors.password)}
            aria-describedby={describedBy(fieldId('password'), errors.password)}
            className={`${CONTROL_CLASSES} ${borderClasses(errors.password)}`}
          />
        </Field>

        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <Link
            to="/forgot-password"
            className="text-sm font-medium text-sage-700 underline hover:text-sage-800"
          >
            Forgotten your password?
          </Link>

          <button
            type="submit"
            disabled={submitting}
            aria-busy={submitting}
            className="inline-flex items-center justify-center gap-2 rounded-full bg-sage-600 px-8 py-3.5 text-base font-semibold text-ivory shadow-soft transition-all duration-300 hover:-translate-y-0.5 hover:bg-sage-700 hover:shadow-lift disabled:translate-y-0 disabled:cursor-not-allowed disabled:bg-sage-400 disabled:shadow-none"
          >
            {submitting ? (
              <>
                <SpinnerIcon className="size-5" />
                Signing in…
              </>
            ) : (
              'Sign in'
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
