import { useCallback, useMemo, useState } from 'react'
import { useMutation, useQuery } from '../../hooks/useQuery'
import {
  cancelPayout,
  createPayouts,
  fetchPayoutPreview,
  fetchPayouts,
  markPayoutsPaid,
} from '../../lib/api'
import { formatPrice } from '../../lib/format'
import { formatDate, formatDateTime } from '../../lib/dates'
import StatusRegion, { ErrorPanel, SuccessPanel } from '../form/StatusRegion'
import { AlertIcon, DownloadIcon } from '../icons'
import Modal from '../ui/Modal'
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
} from '../ui/Panel'

/**
 * The weekly payout run.
 *
 * Four steps, in this order, and the order is the safety mechanism:
 *
 *   1. pick a FINISHED week          (a running week's balance is still growing)
 *   2. PREVIEW it                    (nothing is written; the arithmetic is shown)
 *   3. CREATE the payouts            (writes the payout rows AND the wallet debits)
 *   4. transfer, then MARK AS PAID   (records the bank's UTR against each row)
 *
 * WHY THE WEEK IS A DROPDOWN AND NOT A DATE FIELD. A payout week must start on
 * a Monday — the database refuses anything else with JV400, because weeks that
 * start on a Tuesday would produce overlapping payout windows that the
 * `UNIQUE (member_id, week_start)` key could not catch. A date input would let
 * an administrator pick a Wednesday and read an error; a list of actual weeks
 * cannot express the mistake. The weeks are IST weeks, computed from the IST
 * calendar date rather than the browser's, so an administrator travelling does
 * not see a different set of weeks from one sitting at the office.
 *
 * WHY CREATING IS BEHIND A CONFIRMATION. Creating payouts debits every eligible
 * member's wallet in the same transaction. It is reversible — `Cancel` on a
 * pending row credits the gross straight back — but it is reversible one row at
 * a time, and a mis-clicked week is a lot of rows.
 *
 * THE BANK TRANSFER IS MANUAL FOR NOW. `Download CSV` produces the file a bank
 * bulk-upload portal takes, one line per transfer, carrying the payout id so
 * the response can be matched back. The same shape is what Razorpay Payouts
 * will consume when that is wired up, which is why the id is in the file rather
 * than only in the database.
 */
export default function Payouts() {
  const weeks = useMemo(buildWeekOptions, [])
  const [week, setWeek] = useState(() => weeks[0]?.value ?? '')

  /* ---- Step 2: the preview ---------------------------------------- */

  const readPreview = useCallback(() => fetchPayoutPreview(week), [week])
  const previewQuery = useQuery(readPreview, { enabled: Boolean(week) })

  /* ---- Step 3 and 4: the week's payout rows ----------------------- */

  const readPayouts = useCallback(() => fetchPayouts(week), [week])
  const payoutsQuery = useQuery(readPayouts, { enabled: Boolean(week) })

  const preview = previewQuery.data ?? []
  const payouts = payoutsQuery.data ?? []

  /* ---- Selection, for "mark selected as paid" --------------------- */

  const [selected, setSelected] = useState(() => new Set())
  const pending = payouts.filter((row) => row.status === 'pending')
  const selectedPending = pending.filter((row) => selected.has(row.id))

  // Dropping ids that are no longer pending keeps the selection honest across a
  // reload: a row somebody else marked paid must not stay ticked.
  const toggle = useCallback((id) => {
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  /* ---- Dialogs ---------------------------------------------------- */

  const [dialog, setDialog] = useState(null) // 'create' | 'pay' | null
  const [reference, setReference] = useState('')

  /* ---- Writes ----------------------------------------------------- */

  const create = useMutation(() => createPayouts(week))
  const markPaid = useMutation((ids, utr) => markPayoutsPaid(ids, utr))
  const cancel = useMutation((id) => cancelPayout(id))

  async function refreshBoth() {
    await Promise.all([previewQuery.reload(), payoutsQuery.reload()])
  }

  async function confirmCreate() {
    const outcome = await create.run()
    setDialog(null)
    if (outcome.ok) await refreshBoth()
  }

  async function confirmPaid() {
    const outcome = await markPaid.run(
      selectedPending.map((row) => row.id),
      reference,
    )
    if (outcome.ok) {
      setDialog(null)
      setReference('')
      setSelected(new Set())
      await refreshBoth()
    }
  }

  async function cancelRow(id) {
    const outcome = await cancel.run(id)
    if (outcome.ok) await refreshBoth()
  }

  /* ---- Preview totals --------------------------------------------- */

  const eligible = preview.filter((row) => row.eligible)
  const totals = eligible.reduce(
    (sum, row) => ({
      gross: sum.gross + Number(row.gross),
      admin: sum.admin + Number(row.admin_charge),
      tds: sum.tds + Number(row.tds),
      net: sum.net + Number(row.net),
    }),
    { gross: 0, admin: 0, tds: 0, net: 0 },
  )
  const noBankCount = preview.filter((row) => !row.bank_ready && Number(row.gross) > 0).length

  const weekLabel = weeks.find((option) => option.value === week)?.label ?? week

  return (
    <>
      <PageHeader
        title="Payouts"
        intro="Balances earned up to Sunday night, paid the following week. 5% administration charge, then 2% TDS on the remainder."
      />

      <StatusRegion className="empty:hidden">
        {create.error && <ErrorPanel>{create.error}</ErrorPanel>}
        {markPaid.error && <ErrorPanel>{markPaid.error}</ErrorPanel>}
        {cancel.error && <ErrorPanel>{cancel.error}</ErrorPanel>}
        {create.success && (
          <SuccessPanel>
            Created {create.success.created} payout
            {create.success.created === 1 ? '' : 's'} totalling{' '}
            {formatPrice(create.success.total_net)} net.{' '}
            {create.success.skipped_no_bank > 0 &&
              `${create.success.skipped_no_bank} skipped for missing bank details. `}
            {create.success.skipped_below_min > 0 &&
              `${create.success.skipped_below_min} below the minimum, carried to next week.`}
          </SuccessPanel>
        )}
      </StatusRegion>

      {/* ---- Step 1: the week ----------------------------------------- */}
      <Panel>
        <PanelHeader title="Payout week" hint="Monday to Sunday, Indian Standard Time." />

        <div className="mt-5 flex flex-wrap items-end gap-4">
          <label className="flex flex-col gap-1.5">
            <span className="text-xs font-semibold tracking-[0.12em] text-muted uppercase">
              Week
            </span>
            <select
              value={week}
              onChange={(event) => {
                setWeek(event.target.value)
                setSelected(new Set())
                create.reset()
                markPaid.reset()
                cancel.reset()
              }}
              className="rounded-2xl border border-sand bg-ivory px-4 py-3 text-base text-ink focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sage-600"
            >
              {weeks.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>

          <Button variant="secondary" onClick={refreshBoth} pending={previewQuery.loading}>
            Refresh
          </Button>
        </div>
      </Panel>

      {/* ---- Step 2: the preview -------------------------------------- */}
      <Panel className="mt-6">
        <PanelHeader
          title="Preview"
          hint={`What would be paid for ${weekLabel}. Nothing is written until you create the payouts.`}
          action={
            <Button
              onClick={() => {
                create.reset()
                setDialog('create')
              }}
              disabled={eligible.length === 0 || create.pending}
            >
              Create payouts
            </Button>
          }
        />

        {noBankCount > 0 && (
          <p className="mt-4 flex items-start gap-2 rounded-2xl border border-blush-200 bg-blush-50 px-4 py-3 text-sm text-ink-soft">
            <AlertIcon className="mt-0.5 size-4 shrink-0 text-blush-500" />
            {noBankCount} member{noBankCount === 1 ? '' : 's'} with a balance{' '}
            {noBankCount === 1 ? 'has' : 'have'} no bank details. They are skipped and their balance
            waits for a later week.
          </p>
        )}

        <div className="mt-5">
          <QueryState
            loading={previewQuery.loading}
            error={previewQuery.error}
            onRetry={previewQuery.reload}
            empty={preview.length === 0}
            emptyMessage="Nobody earned anything in this week."
            rows={4}
          >
            <TableShell label="Payout preview">
              <thead>
                <tr>
                  <Th>Member</Th>
                  <Th className="text-right">Gross</Th>
                  <Th className="text-right">Admin 5%</Th>
                  <Th className="text-right">TDS 2%</Th>
                  <Th className="text-right">Net</Th>
                  <Th>Bank</Th>
                </tr>
              </thead>
              <tbody>
                {preview.map((row) => (
                  <tr key={row.member_id} className={row.eligible ? '' : 'opacity-60'}>
                    <Td>
                      <div className="flex flex-col">
                        <span className="font-mono text-sm font-semibold">{row.member_code}</span>
                        <span className="text-xs text-ink-soft">{row.full_name}</span>
                      </div>
                    </Td>
                    <Td className="text-right">{formatPrice(row.gross)}</Td>
                    <Td className="text-right text-ink-soft">−{formatPrice(row.admin_charge)}</Td>
                    <Td className="text-right text-ink-soft">−{formatPrice(row.tds)}</Td>
                    <Td className="text-right font-semibold">{formatPrice(row.net)}</Td>
                    <Td>
                      {row.already_created ? (
                        <StatusPill value="approved">Payout created</StatusPill>
                      ) : !row.bank_ready ? (
                        <StatusPill value="rejected">No bank details</StatusPill>
                      ) : !row.meets_minimum ? (
                        <StatusPill value="pending">Below minimum</StatusPill>
                      ) : (
                        <span className="text-xs text-ink-soft">
                          {row.bank_name ?? '—'} · {row.bank_ifsc ?? '—'}
                        </span>
                      )}
                    </Td>
                  </tr>
                ))}
              </tbody>
              {/* The totals are in a `<tfoot>`, not a div under the table: they
                  are column sums and belong to the columns. */}
              <tfoot>
                <tr className="font-semibold">
                  <Td>
                    {eligible.length} eligible member{eligible.length === 1 ? '' : 's'}
                  </Td>
                  <Td className="text-right">{formatPrice(totals.gross)}</Td>
                  <Td className="text-right">−{formatPrice(totals.admin)}</Td>
                  <Td className="text-right">−{formatPrice(totals.tds)}</Td>
                  <Td className="text-right">{formatPrice(totals.net)}</Td>
                  <Td />
                </tr>
              </tfoot>
            </TableShell>
          </QueryState>
        </div>
      </Panel>

      {/* ---- Steps 3 and 4: the created payouts ----------------------- */}
      <Panel className="mt-6">
        <PanelHeader
          title="This week's payouts"
          hint="Download the file, make the transfers, then record the reference."
          action={
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => downloadPayoutCsv(payouts, week)}
                disabled={payouts.length === 0}
              >
                <DownloadIcon className="size-4" />
                Download CSV
              </Button>
              <Button
                size="sm"
                onClick={() => {
                  markPaid.reset()
                  setDialog('pay')
                }}
                disabled={selectedPending.length === 0 || markPaid.pending}
              >
                Mark selected as paid
              </Button>
            </div>
          }
        />

        <div className="mt-5">
          <QueryState
            loading={payoutsQuery.loading}
            error={payoutsQuery.error}
            onRetry={payoutsQuery.reload}
            empty={payouts.length === 0}
            emptyMessage="No payouts have been created for this week yet."
            rows={3}
          >
            <TableShell label="Payouts">
              <thead>
                <tr>
                  <Th className="w-10">
                    <span className="sr-only">Select</span>
                  </Th>
                  <Th>Member</Th>
                  <Th className="text-right">Gross</Th>
                  <Th className="text-right">Net</Th>
                  <Th>Account</Th>
                  <Th>Status</Th>
                  <Th className="text-right">Action</Th>
                </tr>
              </thead>
              <tbody>
                {payouts.map((row) => (
                  <tr key={row.id}>
                    <Td>
                      <input
                        type="checkbox"
                        checked={selected.has(row.id)}
                        onChange={() => toggle(row.id)}
                        disabled={row.status !== 'pending'}
                        aria-label={`Select payout for ${row.member_code}`}
                        className="size-4 rounded border-sand text-sage-600 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sage-600"
                      />
                    </Td>
                    <Td>
                      <div className="flex flex-col">
                        <span className="font-mono text-sm font-semibold">{row.member_code}</span>
                        <span className="text-xs text-ink-soft">{row.full_name}</span>
                      </div>
                    </Td>
                    <Td className="text-right">{formatPrice(row.gross)}</Td>
                    <Td className="text-right font-semibold">{formatPrice(row.net)}</Td>
                    <Td className="text-xs text-ink-soft">
                      <div className="flex flex-col">
                        <span>{row.bank_account_holder ?? row.full_name}</span>
                        <span className="font-mono">
                          {row.bank_account ?? '—'} · {row.bank_ifsc ?? '—'}
                        </span>
                      </div>
                    </Td>
                    <Td>
                      <StatusPill
                        value={row.status === 'paid' ? 'approved' : row.status}
                        className="whitespace-nowrap"
                      >
                        {STATUS_LABELS[row.status] ?? row.status}
                      </StatusPill>
                      {row.reference && (
                        <span className="mt-1 block font-mono text-xs text-muted">
                          {row.reference}
                        </span>
                      )}
                    </Td>
                    <Td className="text-right">
                      {row.status === 'pending' ? (
                        <Button
                          variant="danger"
                          size="sm"
                          onClick={() => cancelRow(row.id)}
                          disabled={cancel.pending}
                        >
                          Cancel
                        </Button>
                      ) : (
                        <span className="text-xs text-muted">
                          {row.handled_at ? formatDateTime(row.handled_at) : '—'}
                        </span>
                      )}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </TableShell>
          </QueryState>
        </div>
      </Panel>

      {/* ---- Dialogs -------------------------------------------------- */}

      {dialog === 'create' && (
        <Modal
          label="Confirm payout creation"
          closeLabel="Close without creating payouts"
          onClose={() => setDialog(null)}
        >
          <div className="grid h-full place-items-center p-6">
            <Panel className="max-w-xl">
              <PanelHeader title={`Create payouts for ${weekLabel}?`} />
              <p className="mt-4 leading-relaxed text-ink-soft">
                This creates {eligible.length} payout{eligible.length === 1 ? '' : 's'} totalling{' '}
                <strong className="font-semibold text-ink">{formatPrice(totals.net)}</strong> net,
                and debits {formatPrice(totals.gross)} from those members&rsquo; wallets
                immediately. Members with no bank details and balances below the minimum are
                skipped; their balance waits for a later week.
              </p>
              <p className="mt-3 text-sm text-muted">
                A payout can be cancelled while it is pending, which credits the gross back.
              </p>
              <div className="mt-6 flex flex-wrap gap-3">
                <Button onClick={confirmCreate} pending={create.pending}>
                  Create {eligible.length} payout{eligible.length === 1 ? '' : 's'}
                </Button>
                <Button variant="secondary" onClick={() => setDialog(null)}>
                  Cancel
                </Button>
              </div>
            </Panel>
          </div>
        </Modal>
      )}

      {dialog === 'pay' && (
        <Modal
          label="Record the bank reference"
          closeLabel="Close without recording a reference"
          onClose={() => setDialog(null)}
        >
          <div className="grid h-full place-items-center p-6">
            <Panel className="max-w-xl">
              <PanelHeader
                title={`Mark ${selectedPending.length} payout${
                  selectedPending.length === 1 ? '' : 's'
                } as paid`}
                hint="The reference is recorded against every selected row, so a bank statement can be reconciled against it."
              />

              <StatusRegion className="mt-4 empty:hidden">
                {markPaid.error && <ErrorPanel className="mb-0">{markPaid.error}</ErrorPanel>}
              </StatusRegion>

              <label className="mt-5 flex flex-col gap-1.5">
                <span className="text-sm font-medium text-ink">Bank reference (UTR)</span>
                <input
                  type="text"
                  value={reference}
                  onChange={(event) => setReference(event.target.value)}
                  placeholder="UTR or batch reference"
                  className="rounded-2xl border border-sand bg-ivory px-4 py-3 text-base text-ink placeholder:text-muted/70 focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sage-600"
                />
              </label>

              <div className="mt-6 flex flex-wrap gap-3">
                <Button
                  onClick={confirmPaid}
                  pending={markPaid.pending}
                  disabled={reference.trim() === ''}
                >
                  Mark as paid
                </Button>
                <Button variant="secondary" onClick={() => setDialog(null)}>
                  Cancel
                </Button>
              </div>
            </Panel>
          </div>
        </Modal>
      )}
    </>
  )
}

/** Human wording for a payout's status. */
const STATUS_LABELS = Object.freeze({
  pending: 'Pending transfer',
  paid: 'Paid',
  cancelled: 'Cancelled',
})

/* -------------------------------------------------------------------------- */
/* IST week arithmetic                                                        */
/* -------------------------------------------------------------------------- */

/**
 * The last twelve FINISHED IST weeks, newest first.
 *
 * Done entirely in date-only arithmetic over `YYYY-MM-DD` strings, in UTC, so
 * there is no hour to be shifted by a timezone or a daylight-saving boundary.
 * The only place the real clock is consulted is `istToday`, and it is consulted
 * through `Intl` with an explicit timezone rather than through the browser's
 * own offset — otherwise an administrator in a different timezone would see a
 * different set of weeks from the one the database will accept.
 */
function buildWeekOptions(count = 12) {
  const lastCompletedMonday = addDays(mondayOf(istToday()), -7)

  return Array.from({ length: count }, (_, index) => {
    const start = addDays(lastCompletedMonday, -7 * index)
    const end = addDays(start, 6)
    return {
      value: start,
      label: `${formatDate(start)} – ${formatDate(end)}${index === 0 ? ' (last week)' : ''}`,
    }
  })
}

/** Today's date in Asia/Kolkata, as `YYYY-MM-DD`. */
function istToday() {
  // `en-CA` formats as YYYY-MM-DD, which is the one locale that gives an
  // ISO-shaped date out of `Intl.DateTimeFormat` without assembling parts.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date())
}

/** The Monday of the week containing a `YYYY-MM-DD` date. */
function mondayOf(isoDate) {
  const date = new Date(`${isoDate}T00:00:00Z`)
  // `getUTCDay` is 0 for Sunday; `(day + 6) % 7` makes Monday 0, which is the
  // week start PostgreSQL's `date_trunc('week', …)` uses.
  const offset = (date.getUTCDay() + 6) % 7
  date.setUTCDate(date.getUTCDate() - offset)
  return date.toISOString().slice(0, 10)
}

/** `YYYY-MM-DD` plus or minus whole days. */
function addDays(isoDate, days) {
  const date = new Date(`${isoDate}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

/* -------------------------------------------------------------------------- */
/* The bank file                                                              */
/* -------------------------------------------------------------------------- */

const CSV_COLUMNS = Object.freeze([
  ['Member ID', (row) => row.member_code],
  ['Name', (row) => row.full_name],
  ['Mobile', (row) => row.mobile],
  ['Account holder', (row) => row.bank_account_holder ?? row.full_name],
  ['Account number', (row) => row.bank_account],
  ['IFSC', (row) => row.bank_ifsc],
  ['Bank', (row) => row.bank_name],
  ['Net amount', (row) => Number(row.net).toFixed(2)],
  ['Payout ID', (row) => row.id],
])

/**
 * Build and download the bank bulk-upload file for a week's payouts.
 *
 * EVERY FIELD IS QUOTED, including the numeric ones. An unquoted account number
 * is a number as far as a spreadsheet is concerned, and a spreadsheet will
 * happily render a sixteen-digit account as `1.23457E+15` and then save that
 * back. Quoting is also what makes an embedded comma in a name harmless.
 *
 * Newlines and carriage returns are stripped rather than escaped: a line break
 * inside a field is legal CSV and is rejected by roughly every bank portal.
 *
 * The amount is `toFixed(2)` rather than the formatted price — a bank file wants
 * `1862.00`, not `₹1,862`.
 */
export function buildPayoutCsv(rows) {
  const header = CSV_COLUMNS.map(([name]) => quote(name)).join(',')
  const body = rows.map((row) =>
    CSV_COLUMNS.map(([, read]) => quote(read(row))).join(','),
  )
  return [header, ...body].join('\r\n')
}

function quote(value) {
  const text = String(value ?? '').replace(/[\r\n]+/g, ' ')
  return `"${text.replace(/"/g, '""')}"`
}

function downloadPayoutCsv(rows, week) {
  const blob = new Blob([buildPayoutCsv(rows)], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = `jeevon-payouts-${week}.csv`
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  // Revoked, or the blob is held for the lifetime of the document. A payout run
  // happens weekly and the tab stays open; four of these is four files in memory.
  URL.revokeObjectURL(url)
}
