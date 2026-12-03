import { useEffect, useId, useRef, useState } from 'react'
import { supabase, isSupabaseConfigured } from '../../lib/supabase'
import { messageFor } from '../../lib/errors'
import { MINIMUM_PASSWORD_LENGTH } from '../../lib/validate'
import Field, { describedBy } from '../form/Field'
import { CONTROL_CLASSES, borderClasses } from '../form/controls'
import StatusRegion, { ErrorPanel, SuccessPanel } from '../form/StatusRegion'
import { focusFirstError } from '../form/focusFirstError'
import Dialog from '../ui/Dialog'
import { Button } from '../ui/Panel'

const FIELD_ORDER = ['password', 'confirmation']
const HINT = `At least ${MINIMUM_PASSWORD_LENGTH} characters.`

/**
 * Change the signed-in user's password.
 *
 * The current password is not asked for: the session already proves who this
 * is, and `supabase.auth.updateUser` is the same call the email-recovery step on
 * `/forgot-password` makes. The new password is typed twice, because a typo here
 * would lock the member out until they went through the email reset.
 *
 * GoTrue emits `USER_UPDATED` on success, which `AuthProvider` already handles,
 * so the session carries on without a reload.
 *
 * @param {object} props
 * @param {() => void} props.onClose
 * @param {React.RefObject<HTMLElement>} [props.returnFocusRef]
 */
export default function ChangePasswordDialog({ onClose, returnFocusRef }) {
  const uid = useId()
  const fieldId = (name) => `${uid}-${name}`

  const formRef = useRef(null)
  const doneRef = useRef(null)

  const [values, setValues] = useState({ password: '', confirmation: '' })
  const [errors, setErrors] = useState({})
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const [done, setDone] = useState(false)

  // The form unmounts on success with focus on its submit button. Put focus on
  // the Done button instead of letting it fall to <body>.
  useEffect(() => {
    if (done) doneRef.current?.focus()
  }, [done])

  function handleChange(event) {
    const { name, value } = event.target
    setValues((previous) => ({ ...previous, [name]: value }))
    if (errors[name]) setErrors((previous) => ({ ...previous, [name]: undefined }))
    setSubmitError('')
  }

  async function handleSubmit(event) {
    event.preventDefault()

    const nextErrors = {}
    if (!values.password) {
      nextErrors.password = 'Please choose a new password.'
    } else if (values.password.length < MINIMUM_PASSWORD_LENGTH) {
      nextErrors.password = `Please choose a password of at least ${MINIMUM_PASSWORD_LENGTH} characters.`
    }
    if (values.confirmation !== values.password) {
      nextErrors.confirmation = 'The two passwords do not match.'
    }

    setErrors(nextErrors)
    if (Object.keys(nextErrors).length > 0) {
      focusFirstError(formRef.current, nextErrors, FIELD_ORDER)
      return
    }

    if (!isSupabaseConfigured || !supabase) {
      setSubmitError('Changing your password is not available in this build.')
      return
    }

    setSubmitting(true)
    setSubmitError('')

    try {
      const { error } = await supabase.auth.updateUser({ password: values.password })
      if (error) throw error

      setValues({ password: '', confirmation: '' })
      setDone(true)
    } catch (caught) {
      console.error('[Jeevon] Could not change the password:', caught)
      setSubmitError(messageFor(caught))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog
      title="Change password"
      description="Choose a new password for signing in to Jeevon. You stay signed in on this device."
      onClose={onClose}
      returnFocusRef={returnFocusRef}
    >
      <StatusRegion className="mt-5 empty:hidden">
        {submitError && <ErrorPanel className="mb-0">{submitError}</ErrorPanel>}
        {done && (
          <SuccessPanel className="mb-0">
            <strong className="font-semibold">Your password has been changed.</strong> Use it the
            next time you sign in.
          </SuccessPanel>
        )}
      </StatusRegion>

      {done ? (
        <div className="mt-6 flex justify-end">
          <Button ref={doneRef} onClick={onClose}>
            Done
          </Button>
        </div>
      ) : (
        <form ref={formRef} onSubmit={handleSubmit} noValidate className="mt-5 grid gap-4">
          <Field id={fieldId('password')} label="New password" error={errors.password} hint={HINT}>
            <input
              id={fieldId('password')}
              name="password"
              type="password"
              value={values.password}
              onChange={handleChange}
              autoComplete="new-password"
              required
              aria-invalid={Boolean(errors.password)}
              aria-describedby={describedBy(fieldId('password'), errors.password, HINT)}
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

          <div className="mt-2 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
            <Button variant="secondary" onClick={onClose} disabled={submitting}>
              Cancel
            </Button>
            <Button type="submit" pending={submitting}>
              {submitting ? 'Saving…' : 'Save password'}
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  )
}
