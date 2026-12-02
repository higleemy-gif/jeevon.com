import { useCallback } from 'react'
import { Link } from 'react-router'
import { useQuery } from '../../hooks/useQuery'
import { fetchIncomeSummary, fetchRecentIncome } from '../../lib/api'
import { formatPrice } from '../../lib/format'
import { formatDateTime } from '../../lib/dates'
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

  const summary = summaryQuery.data
  const recent = recentQuery.data ?? []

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
