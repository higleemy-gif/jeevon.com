import { useCallback, useId, useMemo, useState } from 'react'
import { useQuery, useMutation } from '../../hooks/useQuery'
import {
  activateWithPin,
  createPinRequest,
  fetchMyPinRequests,
  fetchMyPins,
  transferPins,
} from '../../lib/api'
import { formatPrice } from '../../lib/format'
import { formatDate, formatDateTime, isExpired } from '../../lib/dates'
import { MEMBER_CODE_SHAPE } from '../../lib/validate'
import Field, { describedBy } from '../form/Field'
import { CONTROL_CLASSES, borderClasses } from '../form/controls'
import StatusRegion, { ErrorPanel, SuccessPanel } from '../form/StatusRegion'
import { AlertIcon, CheckCircleIcon, EyeIcon, EyeOffIcon, TicketIcon } from '../icons'
import {
  Button,
  PageHeader,
  Panel,
  PanelHeader,
  QueryState,
  StatusPill,
  TableShell,
  Td,
  Th,
  label,
} from '../ui/Panel'
import { useMember } from './DashboardLayout'

/**
 * The E-PIN wallet: the screen where a Jeevon account becomes a real one.
 *
 * Four operations live here, and they are on one screen rather than four
 * because they are one decision tree. A member arrives holding either some
 * E-PINs or none; with none the only useful action is to request them, and with
 * some the useful actions are to spend one on themselves or to pass some on.
 * Splitting that across tabs makes a member navigate to discover they had
 * nothing to do.
 *
 * Activation is the one irreversible thing a member can do in Phase 1. It
 * consumes an E-PIN, resolves a placement and flips their status, in one
 * transaction that cannot be undone from any screen in this application. So it
 * is behind an explicit confirmation step that names the exact E-PIN being
 * spent, and the button is disabled for the whole round trip.
 */

/* -------------------------------------------------------------------------- */
/* The screen                                                                 */
/* -------------------------------------------------------------------------- */

export default function PinWallet() {
  const { status, reloadMember } = useMember()

  const readPins = useCallback(() => fetchMyPins(), [])
  const pinsQuery = useQuery(readPins)

  const readRequests = useCallback(() => fetchMyPinRequests(), [])
  const requestsQuery = useQuery(readRequests)

  const pins = pinsQuery.data ?? []

  /**
   * The E-PINs that can actually be spent or transferred.
   *
   * `status === 'unused'` is not sufficient on its own. An E-PIN past its expiry
   * date keeps the status `unused` until something touches it — nothing sweeps
   * the table on a timer — so the server rejects it with `JV211` while the row
   * still looks available. Filtering here means a member is never offered a
   * choice the server will refuse.
   */
  const spendable = useMemo(
    () => pins.filter((pin) => pin.status === 'unused' && !isExpired(pin.expiry_date)),
    [pins],
  )

  /** Re-read everything that an activation, transfer or request can change. */
  const reloadAll = useCallback(async () => {
    await Promise.all([pinsQuery.reload(), requestsQuery.reload()])
  }, [pinsQuery, requestsQuery])

  return (
    <>
      <PageHeader
        title="E-PIN wallet"
        intro="E-PINs are what activate a Jeevon account. Spend one on yourself, or pass them to the people you introduce."
      />

      <div className="grid gap-6">
        {/* Activation comes first on the page for an inactive member and
            disappears entirely once they are active — an already-active member
            has no use for it and `activate_member` would answer JV220. */}
        {status !== 'active' && (
          <ActivatePanel
            spendable={spendable}
            onActivated={async () => {
              await Promise.all([reloadAll(), reloadMember()])
            }}
          />
        )}

        <PinTable query={pinsQuery} />

        <TransferPanel spendable={spendable} onTransferred={reloadAll} />

        <RequestPanel requestsQuery={requestsQuery} onRequested={reloadAll} />
      </div>
    </>
  )
}

/* -------------------------------------------------------------------------- */
/* Activation                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Spend one E-PIN to join the tree.
 *
 * Two-step by design: choose, then confirm. The confirmation step exists because
 * the operation is irreversible and because the failure it prevents is not a
 * mis-click on the button but a mis-click in the *list* — picking the wrong
 * E-PIN out of six near-identical ten-digit numbers. So the confirmation quotes
 * the code being spent rather than asking "are you sure?".
 */
function ActivatePanel({ spendable, onActivated }) {
  const uid = useId()
  const [selected, setSelected] = useState('')
  const [confirming, setConfirming] = useState(false)

  const write = useCallback((pinId) => activateWithPin(pinId), [])
  const { run, pending, error, success, reset } = useMutation(write)

  const pin = spendable.find((candidate) => candidate.id === selected) ?? null

  async function confirm() {
    const outcome = await run(selected)
    if (outcome.ok) {
      setConfirming(false)
      setSelected('')
      await onActivated()
    }
  }

  /* ---- Done ------------------------------------------------------------ */

  if (success && typeof success === 'object') {
    return (
      <Panel className="border-sage-200 bg-sage-50">
        <div className="flex flex-wrap items-start gap-4">
          <CheckCircleIcon className="mt-1 size-7 shrink-0 text-sage-600" />
          <div className="min-w-0 flex-1">
            <h2 className="font-serif text-2xl text-ink">You are active</h2>
            <p className="mt-2 leading-relaxed text-sage-800">
              Your E-PIN has been consumed and you are now placed in the binary tree.
            </p>

            <dl className="mt-5 grid gap-4 sm:grid-cols-3">
              <div>
                <dt className="text-xs font-semibold tracking-[0.12em] text-sage-700 uppercase">
                  Member ID
                </dt>
                <dd className="mt-1 font-mono text-lg font-semibold text-ink">
                  {success.member_code}
                </dd>
              </div>
              <div>
                <dt className="text-xs font-semibold tracking-[0.12em] text-sage-700 uppercase">
                  Placed under
                </dt>
                <dd className="mt-1 font-mono text-lg font-semibold text-ink">
                  {success.placement_parent_code}
                </dd>
              </div>
              <div>
                <dt className="text-xs font-semibold tracking-[0.12em] text-sage-700 uppercase">
                  Leg
                </dt>
                <dd className="mt-1 text-lg font-semibold text-ink">{label(success.leg)}</dd>
              </div>
            </dl>

            {/* Spillover, named. A member who asked for the left leg and was
                seated under somebody else entirely will otherwise read their own
                placement as a bug — this is the one sentence that prevents a
                support call. */}
            <p className="mt-4 text-sm leading-relaxed text-sage-800">
              You were placed in the first free slot on the side you requested. If that is somebody
              other than your sponsor, that is spillover working as intended — your sponsor&rsquo;s
              own slots on that side were already taken.
            </p>
          </div>
        </div>
      </Panel>
    )
  }

  /* ---- Nothing to spend ------------------------------------------------ */

  if (spendable.length === 0) {
    return (
      <Panel className="border-blush-200 bg-blush-50">
        <PanelHeader
          title="Activate your account"
          hint="You need one unused E-PIN to activate. There are none in your wallet right now."
        />
        <p className="mt-4 text-sm leading-relaxed text-ink-soft">
          Ask your sponsor to transfer an E-PIN to your Member ID, or request E-PINs from Jeevon
          using the form at the bottom of this page.
        </p>
      </Panel>
    )
  }

  /* ---- Choose and confirm --------------------------------------------- */

  return (
    <Panel className="border-sage-200">
      <PanelHeader
        title="Activate your account"
        hint="Choose an E-PIN to spend. This places you in the binary tree and cannot be undone."
      />

      <StatusRegion className="mt-5 empty:hidden">
        {error && <ErrorPanel className="mb-0">{error}</ErrorPanel>}
      </StatusRegion>

      {confirming && pin ? (
        <div className="mt-5 rounded-2xl border border-sage-300 bg-sage-50 px-5 py-5">
          <p className="flex items-start gap-3 text-sm leading-relaxed text-sage-800">
            <AlertIcon className="mt-0.5 size-5 shrink-0 text-sage-700" />
            <span>
              Activate using E-PIN{' '}
              <strong className="font-mono text-base font-semibold">{pin.pin_code}</strong> worth{' '}
              <strong className="font-semibold">{formatPrice(pin.amount)}</strong>? The E-PIN is
              consumed permanently and your placement in the tree is final.
            </span>
          </p>

          <div className="mt-5 flex flex-wrap gap-3">
            <Button onClick={confirm} pending={pending}>
              {pending ? 'Activating…' : 'Yes, activate my account'}
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                setConfirming(false)
                reset()
              }}
              disabled={pending}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className="mt-5 flex flex-col gap-4 sm:flex-row sm:items-end">
          <Field
            id={`${uid}-pin`}
            label="E-PIN to spend"
            className="flex-1"
            hint={`${spendable.length} E-PIN${spendable.length === 1 ? '' : 's'} available.`}
          >
            <select
              id={`${uid}-pin`}
              value={selected}
              onChange={(event) => {
                setSelected(event.target.value)
                reset()
              }}
              aria-describedby={describedBy(`${uid}-pin`, null, 'available')}
              className={`${CONTROL_CLASSES} ${borderClasses(null)}`}
            >
              <option value="">Choose an E-PIN…</option>
              {spendable.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {candidate.pin_code} — {formatPrice(candidate.amount)}
                  {candidate.package ? ` — ${candidate.package}` : ''}
                </option>
              ))}
            </select>
          </Field>

          <Button
            onClick={() => setConfirming(true)}
            disabled={!selected}
            size="lg"
            className="shrink-0"
          >
            Continue
          </Button>
        </div>
      )}
    </Panel>
  )
}

/* -------------------------------------------------------------------------- */
/* The wallet table                                                           */
/* -------------------------------------------------------------------------- */

function PinTable({ query }) {
  const pins = query.data ?? []
  const [revealed, setRevealed] = useState(() => new Set())

  function toggle(id) {
    setRevealed((previous) => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return (
    <Panel>
      <PanelHeader
        title="Your E-PINs"
        hint="Every E-PIN that has been in your wallet, newest first."
        action={
          <Button variant="secondary" size="sm" onClick={query.reload} pending={query.loading}>
            Refresh
          </Button>
        }
      />

      <div className="mt-5">
        <QueryState
          loading={query.loading}
          error={query.error}
          onRetry={query.reload}
          empty={pins.length === 0}
          emptyMessage="No E-PINs yet. Request some from Jeevon below, or ask your sponsor to transfer one."
        >
          <TableShell label="Your E-PINs">
            <thead>
              <tr>
                <Th>E-PIN code</Th>
                <Th>Status</Th>
                <Th>Value</Th>
                <Th>Package</Th>
                <Th>Expires</Th>
                <Th>Received</Th>
              </tr>
            </thead>
            <tbody>
              {pins.map((pin) => {
                const expired = pin.status === 'unused' && isExpired(pin.expiry_date)

                return (
                  <tr key={pin.id}>
                    <Td>
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-sm">
                          {revealed.has(pin.id) ? pin.pin_code : mask(pin.pin_code)}
                        </span>
                        {/* Masked by default because the code *is* the bearer
                            instrument: anybody who can read it can spend it, and
                            a wallet open on a shared screen should not leak six
                            of them at once. */}
                        <button
                          type="button"
                          onClick={() => toggle(pin.id)}
                          aria-label={
                            revealed.has(pin.id)
                              ? `Hide E-PIN ending ${last4(pin.pin_code)}`
                              : `Show E-PIN ending ${last4(pin.pin_code)}`
                          }
                          className="grid size-7 shrink-0 place-items-center rounded-full text-muted transition-colors hover:bg-cream hover:text-ink"
                        >
                          {revealed.has(pin.id) ? (
                            <EyeOffIcon className="size-4" />
                          ) : (
                            <EyeIcon className="size-4" />
                          )}
                        </button>
                      </div>
                    </Td>
                    <Td>
                      <StatusPill value={expired ? 'expired' : pin.status} />
                    </Td>
                    <Td>{formatPrice(pin.amount)}</Td>
                    <Td className="text-ink-soft">{pin.package ?? '—'}</Td>
                    <Td className="text-ink-soft">
                      {pin.expiry_date ? formatDate(pin.expiry_date) : 'Never'}
                    </Td>
                    <Td className="text-ink-soft">{formatDate(pin.created_at)}</Td>
                  </tr>
                )
              })}
            </tbody>
          </TableShell>
        </QueryState>
      </div>
    </Panel>
  )
}

/* -------------------------------------------------------------------------- */
/* Transfer                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Hand E-PINs to another member.
 *
 * Multi-select, because transferring five E-PINs one at a time is five round
 * trips and five chances for the third one to fail halfway. `transfer_pins` is
 * all-or-nothing server-side — `JV232` means nothing moved — so the UI can
 * honestly present it as one action.
 */
function TransferPanel({ spendable, onTransferred }) {
  const uid = useId()
  const [recipient, setRecipient] = useState('')
  const [chosen, setChosen] = useState(() => new Set())
  const [touched, setTouched] = useState(false)

  const write = useCallback(
    (pinIds, code) => transferPins(pinIds, code),
    [],
  )
  const { run, pending, error, success, reset } = useMutation(write)

  const code = recipient.trim().toUpperCase()
  const codeError =
    touched && code && !MEMBER_CODE_SHAPE.test(code)
      ? 'A Member ID is JEE followed by six digits.'
      : undefined

  const canSubmit = chosen.size > 0 && MEMBER_CODE_SHAPE.test(code) && !pending

  function toggle(id) {
    reset()
    setChosen((previous) => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function submit(event) {
    event.preventDefault()
    setTouched(true)
    if (!canSubmit) return

    const outcome = await run([...chosen], code)
    if (outcome.ok) {
      setChosen(new Set())
      setRecipient('')
      setTouched(false)
      await onTransferred()
    }
  }

  return (
    <Panel>
      <PanelHeader
        title="Transfer E-PINs"
        hint="Send unused E-PINs to someone you have introduced, so they can activate."
      />

      <StatusRegion className="mt-5 empty:hidden">
        {error && <ErrorPanel className="mb-0">{error}</ErrorPanel>}
        {success && typeof success === 'object' && (
          <SuccessPanel className="mb-0">
            Transferred {success.transferred} E-PIN
            {success.transferred === 1 ? '' : 's'} to {success.recipient_name} (
            {success.recipient_code}).
          </SuccessPanel>
        )}
      </StatusRegion>

      {spendable.length === 0 ? (
        <p className="mt-5 rounded-2xl border border-dashed border-sand px-4 py-8 text-center text-sm text-muted">
          You have no unused E-PINs to transfer.
        </p>
      ) : (
        <form onSubmit={submit} noValidate className="mt-5">
          <fieldset>
            <legend className="text-sm font-medium text-ink">
              Choose the E-PINs to send
              <span className="text-sage-600" aria-hidden="true">
                {' '}
                *
              </span>
            </legend>

            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              {spendable.map((pin) => (
                <label
                  key={pin.id}
                  className={`flex cursor-pointer items-center gap-3 rounded-2xl border px-4 py-3 text-sm transition-colors duration-200 ${
                    chosen.has(pin.id)
                      ? 'border-sage-500 bg-sage-50 text-ink'
                      : 'border-sand bg-ivory text-ink-soft hover:border-sage-300'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={chosen.has(pin.id)}
                    onChange={() => toggle(pin.id)}
                    className="size-4 shrink-0 accent-sage-600"
                  />
                  <span className="font-mono">{pin.pin_code}</span>
                  <span className="ml-auto shrink-0 text-xs text-muted">
                    {formatPrice(pin.amount)}
                  </span>
                </label>
              ))}
            </div>

            <p className="mt-2 text-xs text-muted">
              {chosen.size} selected. Either all of them transfer or none do.
            </p>
          </fieldset>

          <div className="mt-5 flex flex-col gap-4 sm:flex-row sm:items-end">
            <Field
              id={`${uid}-recipient`}
              label="Recipient Member ID"
              error={codeError}
              hint="The Member ID of the person receiving them."
              className="flex-1"
            >
              <input
                id={`${uid}-recipient`}
                type="text"
                value={recipient}
                onChange={(event) => {
                  setRecipient(event.target.value)
                  reset()
                }}
                onBlur={() => setTouched(true)}
                placeholder="JEE100002"
                autoComplete="off"
                aria-invalid={Boolean(codeError)}
                aria-describedby={describedBy(
                  `${uid}-recipient`,
                  codeError,
                  'The Member ID of the person receiving them.',
                )}
                style={{ textTransform: 'uppercase' }}
                className={`${CONTROL_CLASSES} ${borderClasses(codeError)} font-mono`}
              />
            </Field>

            <Button type="submit" disabled={!canSubmit} pending={pending} className="shrink-0">
              {pending ? 'Transferring…' : 'Transfer'}
            </Button>
          </div>
        </form>
      )}
    </Panel>
  )
}

/* -------------------------------------------------------------------------- */
/* Requests                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Ask Jeevon for E-PINs, and see what has been asked already.
 *
 * One pending request at a time is a database rule — a partial unique index, so
 * two simultaneous submissions cannot both win — surfaced here as a disabled
 * form rather than as an error after the fact.
 */
function RequestPanel({ requestsQuery, onRequested }) {
  const uid = useId()
  const [count, setCount] = useState('1')

  const write = useCallback((n) => createPinRequest(n), [])
  const { run, pending, error, success, reset } = useMutation(write)

  const requests = requestsQuery.data ?? []
  const hasPending = requests.some((request) => request.status === 'pending')

  const parsed = Number.parseInt(count, 10)
  const countError =
    count !== '' && (!Number.isInteger(parsed) || parsed < 1 || parsed > 100)
      ? 'Choose a number between 1 and 100.'
      : undefined

  async function submit(event) {
    event.preventDefault()
    if (countError || hasPending) return

    const outcome = await run(parsed)
    if (outcome.ok) {
      setCount('1')
      await onRequested()
    }
  }

  return (
    <Panel>
      <PanelHeader
        title="Request E-PINs from Jeevon"
        hint="An administrator reviews the request and the E-PINs arrive in your wallet once approved."
      />

      <StatusRegion className="mt-5 empty:hidden">
        {error && <ErrorPanel className="mb-0">{error}</ErrorPanel>}
        {success && (
          <SuccessPanel className="mb-0">
            Your request has been submitted. You will see the E-PINs in your wallet once an
            administrator approves it.
          </SuccessPanel>
        )}
      </StatusRegion>

      {hasPending ? (
        <p className="mt-5 flex items-start gap-2 rounded-2xl border border-sand bg-cream/60 px-4 py-4 text-sm text-ink-soft">
          <AlertIcon className="mt-0.5 size-4 shrink-0 text-muted" />
          You already have a request waiting for a decision. You can send another one once this has
          been handled.
        </p>
      ) : (
        <form onSubmit={submit} noValidate className="mt-5 flex flex-col gap-4 sm:flex-row sm:items-end">
          <Field
            id={`${uid}-count`}
            label="How many E-PINs"
            error={countError}
            hint="Between 1 and 100."
            className="sm:w-48"
          >
            <input
              id={`${uid}-count`}
              type="number"
              min="1"
              max="100"
              step="1"
              inputMode="numeric"
              value={count}
              onChange={(event) => {
                setCount(event.target.value)
                reset()
              }}
              aria-invalid={Boolean(countError)}
              aria-describedby={describedBy(`${uid}-count`, countError, 'Between 1 and 100.')}
              className={`${CONTROL_CLASSES} ${borderClasses(countError)}`}
            />
          </Field>

          <Button
            type="submit"
            disabled={Boolean(countError) || count === ''}
            pending={pending}
            className="shrink-0"
          >
            <TicketIcon className="size-4" />
            {pending ? 'Sending…' : 'Send request'}
          </Button>
        </form>
      )}

      <div className="mt-7">
        <h3 className="text-xs font-semibold tracking-[0.12em] text-muted uppercase">
          Your requests
        </h3>

        <div className="mt-3">
          <QueryState
            loading={requestsQuery.loading}
            error={requestsQuery.error}
            onRetry={requestsQuery.reload}
            empty={requests.length === 0}
            emptyMessage="You have not requested any E-PINs yet."
            rows={2}
          >
            <TableShell label="Your E-PIN requests">
              <thead>
                <tr>
                  <Th>Requested</Th>
                  <Th>How many</Th>
                  <Th>Status</Th>
                  <Th>Decided</Th>
                </tr>
              </thead>
              <tbody>
                {requests.map((request) => (
                  <tr key={request.id}>
                    <Td className="text-ink-soft">{formatDateTime(request.created_at)}</Td>
                    <Td>{request.count}</Td>
                    <Td>
                      <StatusPill value={request.status} />
                    </Td>
                    <Td className="text-ink-soft">
                      {request.handled_at ? formatDateTime(request.handled_at) : '—'}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </TableShell>
          </QueryState>
        </div>
      </div>
    </Panel>
  )
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/** `4604655771` -> `••••••5771`. Enough to identify, not enough to spend. */
function mask(pinCode) {
  const code = String(pinCode ?? '')
  if (code.length <= 4) return code
  return `${'•'.repeat(code.length - 4)}${code.slice(-4)}`
}

function last4(pinCode) {
  return String(pinCode ?? '').slice(-4)
}
