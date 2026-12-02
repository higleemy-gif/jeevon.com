import { useCallback } from 'react'
import { Link } from 'react-router'
import { useMutation, useQuery } from '../../hooks/useQuery'
import {
  fetchIncomeErrors,
  fetchIncomeSummary,
  fetchRecentIncome,
  retryActivationIncome,
} from '../../lib/api'
import { formatPrice } from '../../lib/format'
import { formatDateTime } from '../../lib/dates'
import StatusRegion, { ErrorPanel, SuccessPanel } from '../form/StatusRegion'
import { AlertIcon } from '../icons'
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
 * What the compensation plan is costing, and where it is going.
 *
 * Two questions this screen exists to answer that nothing else does.
 *
 * FIRST: what is the outstanding liability? `Wallet balances` is the sum of
 * every credit minus every debit across all members — money the company owes
 * but has not yet transferred. It is the number a weekly payout run is about to
 * draw down, and it is the only figure here that is not historical.
 *
 * SECOND: is the weekly cap set sensibly? `Pairs flushed` counts pairs that
 * were matched and NOT paid, because the member had already hit the cap that
 * week. A little is the cap doing its job; a lot means the plan is promising
 * people something the cap is quietly taking away, which is a business
 * decision rather than a bug, and one nobody can make without this number.
 */
export default function IncomeOverview() {
  const readSummary = useCallback(() => fetchIncomeSummary(), [])
  const summaryQuery = useQuery(readSummary)

  const readRecent = useCallback(() => fetchRecentIncome({ limit: 50 }), [])
  const recentQuery = useQuery(readRecent)

  const readErrors = useCallback(() => fetchIncomeErrors(), [])
  const errorsQuery = useQuery(readErrors)

  const summary = summaryQuery.data
  const recent = recentQuery.data ?? []
  const engineErrors = errorsQuery.data ?? []

  return (
    <>
      <PageHeader
        title="Income"
        intro="Every rupee the plan has credited, and what is still sitting in members' wallets."
        action={
          <Link
            to="/admin/payouts"
            className="text-sm font-semibold text-sage-700 underline hover:text-sage-800"
          >
            Go to payouts
          </Link>
        }
      />

      {/* ---- The only thing on this page that needs acting on ---------- */}
      {/* Rendered only when there is something wrong. A panel reading "0
          errors" on a healthy system is noise that trains an administrator to
          scroll past the place a real problem will appear. */}
      {engineErrors.length > 0 && (
        <EngineErrors
          rows={engineErrors}
          onChanged={async () => {
            await Promise.all([errorsQuery.reload(), summaryQuery.reload(), recentQuery.reload()])
          }}
        />
      )}

      <QueryState
        loading={summaryQuery.loading}
        error={summaryQuery.error}
        onRetry={summaryQuery.reload}
        rows={3}
      >
        <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
          <Tile
            label="Wallet balances"
            value={formatPrice(summary?.wallet_balance ?? 0)}
            hint="Owed to members, not yet transferred"
            emphasis
          />
          <Tile
            label="Referral paid"
            value={formatPrice(summary?.referral_paid ?? 0)}
            hint={`${summary?.activations ?? 0} activations`}
          />
          <Tile
            label="Matching paid"
            value={formatPrice(summary?.matching_paid ?? 0)}
            hint={`${summary?.pairs_paid ?? 0} pairs paid`}
          />
          <Tile
            label="Pairs flushed"
            value={String(summary?.pairs_flushed ?? 0)}
            hint="Matched, over the weekly cap, not paid"
          />
        </div>

        <div className="mt-5 grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
          <Tile
            label="Payouts pending"
            value={formatPrice(summary?.payouts_pending_net ?? 0)}
            hint={`${summary?.payouts_pending ?? 0} awaiting transfer`}
          />
          <Tile
            label="Payouts paid"
            value={formatPrice(summary?.payouts_paid_net ?? 0)}
            hint={`${summary?.payouts_paid ?? 0} transferred`}
          />
          <Tile
            label="Admin charges"
            value={formatPrice(summary?.admin_charges ?? 0)}
            hint="Deducted from gross payouts"
          />
          <Tile
            label="TDS withheld"
            value={formatPrice(summary?.tds_total ?? 0)}
            hint="Deducted after the admin charge"
          />
        </div>

        <p className="mt-5 text-sm leading-relaxed text-ink-soft">
          {summary?.members_active ?? 0} active member{summary?.members_active === 1 ? '' : 's'} of{' '}
          {summary?.members_total ?? 0} registered. Matching has produced{' '}
          {summary?.pairs_total ?? 0} pair{summary?.pairs_total === 1 ? '' : 's'} in total.
        </p>
      </QueryState>

      <Panel className="mt-6">
        <PanelHeader
          title="Recent credits"
          hint="The last 50 income credits across every member, newest first."
          action={
            <Button
              variant="secondary"
              size="sm"
              onClick={recentQuery.reload}
              pending={recentQuery.loading}
            >
              Refresh
            </Button>
          }
        />

        <div className="mt-5">
          <QueryState
            loading={recentQuery.loading}
            error={recentQuery.error}
            onRetry={recentQuery.reload}
            empty={recent.length === 0}
            emptyMessage="No income has been credited yet. The first credit lands on the first activation."
            rows={4}
          >
            <TableShell label="Recent income credits">
              <thead>
                <tr>
                  <Th>When</Th>
                  <Th>Member</Th>
                  <Th>Type</Th>
                  <Th>Why</Th>
                  <Th className="text-right">Amount</Th>
                </tr>
              </thead>
              <tbody>
                {recent.map((row) => (
                  <tr key={row.id}>
                    <Td className="whitespace-nowrap text-ink-soft">
                      {formatDateTime(row.created_at)}
                    </Td>
                    <Td>
                      <div className="flex flex-col">
                        <span className="font-mono text-sm font-semibold">
                          {row.member?.member_code ?? '—'}
                        </span>
                        {row.member?.full_name && (
                          <span className="text-xs text-ink-soft">{row.member.full_name}</span>
                        )}
                      </div>
                    </Td>
                    <Td>
                      <StatusPill value="approved" className="whitespace-nowrap">
                        {TYPE_LABELS[row.income_type] ?? row.income_type ?? 'Credit'}
                      </StatusPill>
                    </Td>
                    <Td className="text-ink-soft">{row.note ?? '—'}</Td>
                    <Td className="text-right font-semibold whitespace-nowrap text-sage-700">
                      +{formatPrice(row.amount)}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </TableShell>
          </QueryState>
        </div>
      </Panel>
    </>
  )
}

/* -------------------------------------------------------------------------- */
/* Engine failures                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Activations that earned nobody anything, and the button that fixes them.
 *
 * WHY THIS LIST EXISTS AT ALL. The activation trigger deliberately swallows an
 * income engine failure: a member who cannot spend the E-PIN they paid for is
 * stuck, and a missing commission row is not. But swallowed must not mean lost,
 * and a WARNING in the Postgres log is invisible to the person who can do
 * something about it. Every row here is a member who is owed money.
 *
 * The raw database error is shown rather than a friendly paraphrase, because
 * the audience is whoever has to fix the cause, and "something went wrong" has
 * never helped them. It is the one place in this application where a SQLSTATE
 * belongs on screen.
 */
function EngineErrors({ rows, onChanged }) {
  return (
    <div className="mb-6 rounded-[1.75rem] border border-blush-200 bg-blush-50 p-6 shadow-soft sm:p-7">
      <div className="flex flex-wrap items-start gap-4">
        <AlertIcon className="mt-1 size-6 shrink-0 text-blush-500" />
        <div className="min-w-0 flex-1">
          <h2 className="font-serif text-xl text-ink sm:text-2xl">
            {rows.length} activation{rows.length === 1 ? '' : 's'} earned no income
          </h2>
          <p className="mt-2 max-w-2xl leading-relaxed text-ink-soft">
            The member activated and keeps their place in the tree, but the engine failed before it
            could credit anybody. Nothing was half-written — fix the cause, then retry. Retrying is
            safe to press twice.
          </p>

          <div className="mt-5 overflow-hidden rounded-2xl border border-blush-200 bg-ivory">
            <TableShell label="Income engine errors" className="mx-0 px-4 sm:mx-0 sm:px-4">
              <thead>
                <tr>
                  <Th>When</Th>
                  <Th>Member</Th>
                  <Th>Database error</Th>
                  <Th className="text-right">Action</Th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <ErrorRow key={row.id} row={row} onChanged={onChanged} />
                ))}
              </tbody>
            </TableShell>
          </div>
        </div>
      </div>
    </div>
  )
}

function ErrorRow({ row, onChanged }) {
  const { run, pending, error, success } = useMutation(() => retryActivationIncome(row.member_id))

  async function retry() {
    const outcome = await run()
    if (outcome.ok) await onChanged()
  }

  return (
    <tr>
      <Td className="whitespace-nowrap text-ink-soft">{formatDateTime(row.created_at)}</Td>
      <Td>
        <div className="flex flex-col">
          <span className="font-mono text-sm font-semibold">{row.member_code}</span>
          <span className="text-xs text-ink-soft">{row.full_name}</span>
        </div>
      </Td>
      <Td>
        {/* `font-mono` and `break-all`, because this is a database message with
            a SQLSTATE in it and wrapping it mid-token is better than a table
            that scrolls sideways forever. */}
        <span className="font-mono text-xs break-all text-ink-soft">{row.error}</span>

        <StatusRegion className="mt-1 empty:hidden">
          {error && <ErrorPanel className="mb-0 px-3 py-2">{error}</ErrorPanel>}
          {success && (
            <SuccessPanel className="mb-0 px-3 py-2">
              {success.already_credited
                ? 'Already credited — the error has been marked resolved.'
                : 'Income credited and the error marked resolved.'}
            </SuccessPanel>
          )}
        </StatusRegion>
      </Td>
      <Td className="text-right">
        <Button size="sm" onClick={retry} pending={pending}>
          Retry
        </Button>
      </Td>
    </tr>
  )
}

/** The income vocabulary, in the console's words. */
const TYPE_LABELS = Object.freeze({
  referral: 'Referral',
  matching: 'Matching',
  payout_reversal: 'Reversal',
  adjustment: 'Adjustment',
})

function Tile({ label, value, hint, emphasis = false }) {
  return (
    <Panel className={`p-5 sm:p-6 ${emphasis ? 'bg-sage-50' : ''}`}>
      <p
        className={`text-xs font-semibold tracking-[0.12em] uppercase ${
          emphasis ? 'text-sage-700' : 'text-muted'
        }`}
      >
        {label}
      </p>
      <p className="mt-3 font-serif text-3xl text-ink">{value}</p>
      {hint && <p className="mt-1 text-xs text-muted">{hint}</p>}
    </Panel>
  )
}
