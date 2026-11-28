import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import { useMutation } from '../../hooks/useQuery'
import { updateMyProfile } from '../../lib/api'
import { toDateInputValue } from '../../lib/dates'
import { EMAIL_SHAPE, PAN_SHAPE } from '../../lib/validate'
import Field, { describedBy } from '../form/Field'
import { CONTROL_CLASSES, SELECT_CHEVRON_STYLE, SELECT_CLASSES, borderClasses } from '../form/controls'
import StatusRegion, { ErrorPanel, SuccessPanel } from '../form/StatusRegion'
import { PageHeader, Panel, PanelHeader, StatusPill, DataRow, DataList } from '../ui/Panel'
import { Button } from '../ui/Panel'
import { useMember } from './DashboardLayout'

/**
 * The member profile — the editable half of their `members` row.
 *
 * The list of fields here is the UI's promise; the column GRANT on `members` is
 * what enforces it. `authenticated` has UPDATE on exactly these columns and no
 * others, so if this form ever tried to send `status` or `member_code` the
 * database would refuse it with 42501 rather than apply it. That is why the
 * identity block at the top is rendered as read-only facts, not as disabled
 * inputs pretending to be editable: those columns are frozen by trigger, and
 * showing them as greyed fields invites the question "why can't I change my
 * name" that the answer to is "you registered with it".
 *
 * PAN and email are validated client-side, because they are the two optional
 * fields a member can get wrong by one character and would otherwise only find
 * out about on submit — PAN against `members_pan_format`, email against
 * `members_email_key` and the shape rule the browser owns alone.
 */

/**
 * The fields a member may edit, grouped as on the registration form.
 *
 * TWO ENTRIES ARE WORTH EXPLAINING, and they are mirror images.
 *
 * `email` IS here. It is an optional profile field: nothing authenticates
 * against it and no message is sent to it. It used to be frozen by
 * `members_immutable_columns` and absent from the column GRANT, which together
 * meant a member who registered without one could never add it —
 * 20261128010000_identity_fixes.sql removed both obstacles, and this field is
 * the point of having done so.
 *
 * `mobile` is NOT here. It is the login identity: `auth.users.phone` receives
 * the sign-in code and `members.mobile` is derived from it, so a member who
 * edited it would change what their row claims their login is without changing
 * the login, and would discover the difference the next time they tried to get
 * in. The same migration froze it with JV117 and revoked the column privilege,
 * so this is no longer only a UI promise — the form declines to offer what the
 * database would refuse. It is shown in the read-only identity block instead.
 */
const SECTIONS = [
  {
    title: 'Contact',
    blurb:
      'You sign in with your mobile number, which is shown above and cannot be changed here. An email address is optional — we never send a sign-in code to it.',
    fields: [
      {
        name: 'email',
        label: 'Email address',
        type: 'email',
        autoComplete: 'email',
        placeholder: 'you@example.com',
        span: true,
      },
      { name: 'address', label: 'Address', type: 'textarea', span: true, autoComplete: 'street-address' },
      { name: 'city', label: 'City', autoComplete: 'address-level2' },
      { name: 'state', label: 'State', autoComplete: 'address-level1' },
      { name: 'pincode', label: 'Pincode', inputMode: 'numeric', autoComplete: 'postal-code' },
      { name: 'pan', label: 'PAN', uppercase: true, placeholder: 'ABCDE1234F' },
    ],
  },
  {
    title: 'About you',
    fields: [
      { name: 'father_name', label: 'Father’s name' },
      { name: 'mother_name', label: 'Mother’s name' },
      { name: 'occupation', label: 'Occupation', autoComplete: 'organization-title' },
      {
        name: 'gender',
        label: 'Gender',
        type: 'select',
        options: [['male', 'Male'], ['female', 'Female'], ['other', 'Other']],
      },
      {
        name: 'marital_status',
        label: 'Marital status',
        type: 'select',
        options: [['single', 'Single'], ['married', 'Married'], ['other', 'Other']],
      },
    ],
  },
  {
    title: 'Bank details',
    blurb: 'Needed before Phase 2 payouts. Nothing is ever withdrawn from this account.',
    fields: [
      { name: 'bank_name', label: 'Bank name' },
      { name: 'bank_account', label: 'Account number', inputMode: 'numeric' },
      { name: 'bank_ifsc', label: 'IFSC', uppercase: true, placeholder: 'HDFC0001234', span: true },
    ],
  },
  {
    title: 'Nominee',
    fields: [
      { name: 'nominee_name', label: 'Nominee name' },
      { name: 'nominee_relation', label: 'Relationship', placeholder: 'Spouse' },
      { name: 'nominee_dob', label: 'Nominee date of birth', type: 'date' },
    ],
  },
]

/** Every editable field name, so the initial form state is built in one place. */
const EDITABLE = SECTIONS.flatMap((section) => section.fields.map((field) => field.name))

/** Turn a member row into form values — nulls become empty strings. */
function toFormValues(member) {
  const values = {}
  for (const name of EDITABLE) {
    const raw = member?.[name]
    values[name] = name === 'nominee_dob' ? toDateInputValue(raw) : raw ?? ''
  }
  return values
}

export default function Profile() {
  const { member, status, reloadMember } = useMember()
  const uid = useId()

  const [values, setValues] = useState(() => toFormValues(member))

  // A background poll can replace the member row while the form is open. Re-seed
  // from the new row only when the member is not mid-edit, so a refresh never
  // throws away something half-typed.
  const [dirty, setDirty] = useState(false)
  useEffect(() => {
    if (!dirty) setValues(toFormValues(member))
  }, [member, dirty])

  /**
   * Field-scoped errors, by field name.
   *
   * Both rules are "optional, but shaped when supplied", which is the same shape
   * `validateRegistration` uses for them — deliberately, so the registration
   * form and this one refuse the same values. An empty field is valid in both:
   * clearing an address or a PAN is a legitimate edit that stores NULL.
   */
  const fieldErrors = useMemo(() => {
    const errors = {}

    const pan = String(values.pan ?? '').trim().toUpperCase()
    if (pan && !PAN_SHAPE.test(pan)) errors.pan = 'A PAN looks like ABCDE1234F.'

    const email = String(values.email ?? '').trim().toLowerCase()
    if (email && !EMAIL_SHAPE.test(email)) {
      errors.email = 'Enter an email address like name@example.com, or leave it blank.'
    }

    return errors
  }, [values.pan, values.email])

  const hasFieldErrors = Object.keys(fieldErrors).length > 0

  const write = useCallback((id, patch) => updateMyProfile(id, patch), [])
  const { run, pending, error, success, reset } = useMutation(write)

  function handleChange(event) {
    const { name, value } = event.target
    setDirty(true)
    reset()
    setValues((previous) => ({ ...previous, [name]: value }))
  }

  async function handleSubmit(event) {
    event.preventDefault()
    if (hasFieldErrors) return

    // Trim strings and send null for the ones a member cleared, so an emptied
    // field becomes a real null in the column rather than an empty string that
    // some CHECK constraints (pincode, ifsc) would reject.
    const patch = {}
    for (const name of EDITABLE) {
      const raw = values[name]
      const trimmed = typeof raw === 'string' ? raw.trim() : raw
      patch[name] = trimmed === '' || trimmed == null ? null : trimmed
    }
    if (patch.pan) patch.pan = String(patch.pan).toUpperCase()
    if (patch.bank_ifsc) patch.bank_ifsc = String(patch.bank_ifsc).toUpperCase()
    // Lower-cased for the same reason `register_member` lower-cases it: the
    // UNIQUE index is case-SENSITIVE, so storing `A@b.com` here and `a@b.com`
    // at registration would be two addresses as far as the database is
    // concerned, and only one of them would match a search.
    if (patch.email) patch.email = String(patch.email).toLowerCase()

    const outcome = await run(member.id, patch)
    if (outcome.ok) {
      setDirty(false)
      await reloadMember()
    }
  }

  return (
    <>
      <PageHeader
        title="Profile"
        intro="Keep your details current. Your Member ID and the mobile number you sign in with never change."
      />

      <div className="grid gap-6">
        {/* ---- Identity, read-only ----------------------------------- */}
        <Panel>
          <PanelHeader title="Account identity" hint="These cannot be changed from your account." />
          <DataList className="mt-5 sm:grid-cols-2">
            <DataRow label="Member ID">
              <span className="font-mono font-semibold">{member?.member_code}</span>
            </DataRow>
            <DataRow label="Status">
              <StatusPill value={status} />
            </DataRow>
            <DataRow label="Full name">{member?.full_name}</DataRow>
            <DataRow label="Mobile (your login)">
              <span className="font-mono">{member?.mobile}</span>
            </DataRow>
          </DataList>
        </Panel>

        {/* ---- Editable ---------------------------------------------- */}
        <Panel>
          <StatusRegion className="empty:hidden">
            {error && <ErrorPanel>{error}</ErrorPanel>}
            {success && <SuccessPanel>Your profile has been saved.</SuccessPanel>}
          </StatusRegion>

          <form onSubmit={handleSubmit} noValidate>
            {SECTIONS.map((section, index) => (
              <fieldset key={section.title} className={index === 0 ? '' : 'mt-10'}>
                <legend className="text-xs font-semibold tracking-[0.18em] text-sage-600 uppercase">
                  {section.title}
                </legend>
                {section.blurb && (
                  <p className="mt-2 text-sm leading-relaxed text-muted">{section.blurb}</p>
                )}

                <div className="mt-5 grid gap-5 sm:grid-cols-2">
                  {section.fields.map((field) => {
                    const id = `${uid}-${field.name}`
                    const error = fieldErrors[field.name]
                    const shared = {
                      id,
                      name: field.name,
                      value: values[field.name] ?? '',
                      onChange: handleChange,
                      'aria-invalid': Boolean(error),
                      'aria-describedby': describedBy(id, error),
                      className: `${CONTROL_CLASSES} ${borderClasses(error)}`,
                    }

                    return (
                      <Field
                        key={field.name}
                        id={id}
                        label={field.label}
                        error={error}
                        optional
                        className={field.span ? 'sm:col-span-2' : ''}
                      >
                        {field.type === 'select' ? (
                          <select
                            {...shared}
                            className={`${shared.className} ${SELECT_CLASSES}`}
                            style={SELECT_CHEVRON_STYLE}
                          >
                            <option value="">Prefer not to say</option>
                            {field.options.map(([value, text]) => (
                              <option key={value} value={value}>
                                {text}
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
                            type={field.type ?? 'text'}
                            inputMode={field.inputMode}
                            placeholder={field.placeholder}
                            autoComplete={field.autoComplete}
                            style={field.uppercase ? { textTransform: 'uppercase' } : undefined}
                          />
                        )}
                      </Field>
                    )
                  })}
                </div>
              </fieldset>
            ))}

            <div className="mt-8 flex items-center gap-4 border-t border-sand/60 pt-6">
              <Button type="submit" disabled={hasFieldErrors || !dirty} pending={pending} size="lg">
                {pending ? 'Saving…' : 'Save changes'}
              </Button>
              {dirty && !pending && <span className="text-sm text-muted">You have unsaved changes.</span>}
            </div>
          </form>
        </Panel>
      </div>
    </>
  )
}
