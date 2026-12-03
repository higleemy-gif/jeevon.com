import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import { useLocation } from 'react-router'
import { useMutation } from '../../hooks/useQuery'
import { updateMyProfile } from '../../lib/api'
import { toDateInputValue } from '../../lib/dates'
import { PAN_SHAPE } from '../../lib/validate'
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
 * Only PAN is validated client-side, because it is the one optional field with a
 * strict server CHECK (`members_pan_format`) that a member can get wrong by a
 * character and would otherwise only discover on submit.
 */

/** The fields a member may edit, grouped as on the registration form. */
const SECTIONS = [
  {
    title: 'Contact',
    fields: [
      { name: 'mobile', label: 'Mobile number', type: 'tel', autoComplete: 'tel' },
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
    // The account menu's "Bank & KYC details" entry links here.
    anchor: 'bank-details',
    // No longer a future concern: the weekly payout run SKIPS a member whose
    // account number or IFSC is missing, and their balance waits in the wallet
    // until they fill these in. The blurb says so, because "needed before
    // payouts" reads as optional and it is not.
    blurb:
      'Weekly payouts are transferred to this account. Without an account number and IFSC your balance stays in your wallet. Nothing is ever withdrawn from this account.',
    fields: [
      { name: 'bank_name', label: 'Bank name' },
      // The name the BANK holds the account under, which is not always the
      // member's own — a joint account, a spouse's account, a different
      // spelling. A transfer keyed on the wrong holder name is one the bank
      // bounces, so it is collected rather than assumed.
      { name: 'bank_account_holder', label: 'Account holder name' },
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
  const location = useLocation()

  // React Router does not scroll to a `#hash`. `/dashboard/profile#bank-details`
  // comes from the account menu, and keyed on `location.key` so choosing it
  // again while already on this page scrolls again.
  useEffect(() => {
    if (!location.hash) return
    const target = document.getElementById(decodeURIComponent(location.hash.slice(1)))
    if (!target) return
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
    target.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' })
  }, [location.hash, location.key])

  const [values, setValues] = useState(() => toFormValues(member))

  // A background poll can replace the member row while the form is open. Re-seed
  // from the new row only when the member is not mid-edit, so a refresh never
  // throws away something half-typed.
  const [dirty, setDirty] = useState(false)
  useEffect(() => {
    if (!dirty) setValues(toFormValues(member))
  }, [member, dirty])

  const panError = useMemo(() => {
    const pan = String(values.pan ?? '').trim().toUpperCase()
    if (pan && !PAN_SHAPE.test(pan)) return 'A PAN looks like ABCDE1234F.'
    return undefined
  }, [values.pan])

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
    if (panError) return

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

    const outcome = await run(member.id, patch)
    if (outcome.ok) {
      setDirty(false)
      await reloadMember()
    }
  }

  return (
    <>
      <PageHeader title="Profile" intro="Keep your details current. Your login and Member ID never change." />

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
            <DataRow label="Email (your login)">{member?.email}</DataRow>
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
              <fieldset
                key={section.title}
                id={section.anchor}
                className={index === 0 ? '' : 'mt-10'}
              >
                <legend className="text-xs font-semibold tracking-[0.18em] text-sage-600 uppercase">
                  {section.title}
                </legend>
                {section.blurb && (
                  <p className="mt-2 text-sm leading-relaxed text-muted">{section.blurb}</p>
                )}

                <div className="mt-5 grid gap-5 sm:grid-cols-2">
                  {section.fields.map((field) => {
                    const id = `${uid}-${field.name}`
                    const error = field.name === 'pan' ? panError : undefined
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
              <Button type="submit" disabled={Boolean(panError) || !dirty} pending={pending} size="lg">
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
