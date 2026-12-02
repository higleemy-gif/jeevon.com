import { useCallback, useState } from 'react'
import { Link } from 'react-router'
import { useQuery } from '../../hooks/useQuery'
import { fetchMyPayouts, fetchWalletSummary, fetchWalletTransactions } from '../../lib/api'
import { formatPrice } from '../../lib/format'
import { formatDate, formatDateTime } from '../../lib/dates'
import { AlertIcon, CheckCircleIcon, LockIcon, UsersIcon, WalletIcon } from '../icons'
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
 * The earnings wallet.
 *
 * Phase 1 shipped this screen as a placeholder over a table with no writer.
 * Phase 2a gave the table a writer, and this is the screen that explains what
 * it wrote.
 *
 * ITS JOB IS NOT TO SHOW A BALANCE. A number on its own invites exactly one
 * question — "why is it that number?" — and a member who cannot answer it
 * stops trusting the figure. So the balance is the smallest part of the page
 * and every panel under it answers a different half of the question: the
 * matching card says how close they are to the weekly cap and whether their
 * pairs are unlocked at all, the referral card says how many people joined on
 * their invitation, the transactions table names the member behind every
 * credit, and the payout history shows what was deducted on the way to the bank.
 *
 * THREE SEPARATE READS, DELIBERATELY. The summary is one RPC because its
 * figures must agree with each other; the transactions are paged because a
 * working business has hundreds of rows; the payouts are their own short list.
 * Each has its own `QueryState`, so a slow or failed payout read cannot blank
 * out a balance that loaded fine.
 */

/** How many statement rows per page. */
const PAGE_SIZE = 25

/**
 * The type badge for one wallet row.
 *
 * `tone` is a key into `StatusPill`'s palette and is chosen for COLOUR, not for
 * meaning: `approved` is the sage/green pair and `pending` the neutral one.
 * Income has no status of its own, and inventing a second palette next to the
 * existing one is how two greens that are almost the same end up on one page.
 *
 * The badge reads `income_type` and never the `note`. The note is prose written
 * by the database at the time and will be reworded; the enum will not.
 */
const INCOME_BADGE = Object.freeze({
  referral: { label: 'Referral', tone: 'approved' },
  matching: { label: 'Matching', tone: 'approved' },
  payout: { label: 'Payout', tone: 'pending' },
  admin_charge: { label: 'Admin charge', tone: 'pending' },
  tds: { label: 'TDS', tone: 'pending' },
  payout_reversal: { label: 'Reversal', tone: 'pending' },
  adjustment: { label: 'Adjustment', tone: 'pending' },
})

export default function Wallet() {
  const readSummary = useCallback(() => fetchWalletSummary(), [])
  const summaryQuery = useQuery(readSummary)

  const [page, setPage] = useState(0)
  const readTransactions = useCallback(
    () => fetchWalletTransactions({ page, pageSize: PAGE_SIZE }),
    [page],
  )
  const transactionsQuery = useQuery(readTransactions)

  const readPayouts = useCallback(() => fetchMyPayouts(), [])
  const payoutsQuery = useQuery(readPayouts)

  const summary = summaryQuery.data
  const rows = transactionsQuery.data?.rows ?? []
  const total = transactionsQuery.data?.total ?? 0
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const payouts = payoutsQuery.data ?? []

  const weekTotal = Number(summary?.week_referral ?? 0) + Number(summary?.week_matching ?? 0)

  return (
    <>
      <PageHeader
        title="Earnings"
        intro="Your referral and matching income, credited the moment somebody in your team activates."
      />

      {/* ---- The four headline figures --------------------------------- */}
      <QueryState
        loading={summaryQuery.loading}
        error={summaryQuery.error}
        onRetry={summaryQuery.reload}
        rows={2}
      >
        <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-4">
          <BalanceCard value={summary?.balance} />
          <Figure label="Total earned" value={summary?.total_earned} hint="Referral and matching, all time" />
          <Figure label="Paid to bank" value={summary?.total_paid_out} hint="Across all weekly payouts" />
          <Figure
            label="This week"
            value={weekTotal}
            hint={`Referral ${formatPrice(summary?.week_referral ?? 0)} · Matching ${formatPrice(
              summary?.week_matching ?? 0,
            )}`}
          />
        </div>

        <div className="mt-6 grid gap-6 lg:grid-cols-2">
          <MatchingPanel summary={summary} />
          <ReferralPanel summary={summary} />
        </div>
      </QueryState>

      {/* ---- The statement -------------------------------------------- */}
      <Panel className="mt-6">
        <PanelHeader
          title="Transactions"
          hint="Every credit and debit on your wallet, newest first."
          action={
            <Button
              variant="secondary"
              size="sm"
              onClick={transactionsQuery.reload}
              pending={transactionsQuery.loading}
            >
              Refresh
            </Button>
          }
        />

        <div className="mt-5">
          <QueryState
            loading={transactionsQuery.loading}
            error={transactionsQuery.error}
            onRetry={transactionsQuery.reload}
            empty={rows.length === 0}
            emptyMessage="Nothing yet. Your first referral bonus lands the moment somebody you introduced activates their account."
            rows={4}
          >
            <TableShell label="Wallet transactions">
              <thead>
                <tr>
                  <Th>Date</Th>
                  <Th>Description</Th>
                  <Th>Type</Th>
                  <Th className="text-right">Amount</Th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <TransactionRow key={row.id} row={row} />
                ))}
              </tbody>
            </TableShell>

            {pageCount > 1 && (
              <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
                <p className="text-sm text-ink-soft">
                  Page {page + 1} of {pageCount} · {total} transaction{total === 1 ? '' : 's'}
                </p>
                <div className="flex gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={page === 0}
                    onClick={() => setPage((current) => Math.max(0, current - 1))}
                  >
                    Previous
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={page + 1 >= pageCount}
                    onClick={() => setPage((current) => current + 1)}
                  >
                    Next
                  </Button>
                </div>
              </div>
            )}
          </QueryState>
        </div>
      </Panel>

      {/* ---- Payout history ------------------------------------------- */}
      <Panel className="mt-6">
        <PanelHeader
          title="Payouts"
          hint="One row per week. The amounts are what was actually transferred."
        />

        <div className="mt-5">
          <QueryState
            loading={payoutsQuery.loading}
            error={payoutsQuery.error}
            onRetry={payoutsQuery.reload}
            empty={payouts.length === 0}
            emptyMessage="No payouts yet. The first one is made the week after you cross the minimum."
            rows={3}
          >
            <TableShell label="Payout history">
              <thead>
                <tr>
                  <Th>Week</Th>
                  <Th className="text-right">Gross</Th>
                  <Th className="text-right">Admin charge</Th>
                  <Th className="text-right">TDS</Th>
                  <Th className="text-right">Net paid</Th>
                  <Th>Status</Th>
                  <Th>Reference</Th>
                </tr>
              </thead>
              <tbody>
                {payouts.map((payout) => (
                  <tr key={payout.id}>
                    <Td className="whitespace-nowrap text-ink-soft">
                      {formatDate(payout.week_start)} – {formatDate(payout.week_end)}
                    </Td>
                    <Td className="text-right">{formatPrice(payout.gross)}</Td>
                    <Td className="text-right text-ink-soft">
                      −{formatPrice(payout.admin_charge)}
                    </Td>
                    <Td className="text-right text-ink-soft">−{formatPrice(payout.tds)}</Td>
                    <Td className="text-right font-semibold">{formatPrice(payout.net)}</Td>
                    <Td>
                      <StatusPill
                        value={payout.status === 'paid' ? 'approved' : payout.status}
                        className="whitespace-nowrap"
                      >
                        {PAYOUT_LABELS[payout.status] ?? payout.status}
                      </StatusPill>
                    </Td>
                    <Td className="font-mono text-xs text-ink-soft">{payout.reference ?? '—'}</Td>
                  </tr>
                ))}
              </tbody>
            </TableShell>
          </QueryState>
        </div>

        <p className="mt-6 rounded-2xl border border-sand/80 bg-cream/60 px-5 py-4 text-sm leading-relaxed text-ink-soft">
          Earnings are credited instantly. Payouts are made every week to your bank account for
          balances of {formatPrice(summary?.min_payout ?? 500)} or more.{' '}
          <Link
            to="/dashboard/profile"
            className="font-semibold text-sage-700 underline hover:text-sage-800"
          >
            Add your bank details in Profile
          </Link>
          .
        </p>
      </Panel>
    </>
  )
}

/** Human wording for a payout's status. The database spelling never shows. */
const PAYOUT_LABELS = Object.freeze({
  pending: 'Awaiting transfer',
  paid: 'Paid',
  cancelled: 'Cancelled',
})

/* -------------------------------------------------------------------------- */
/* Cards                                                                      */
/* -------------------------------------------------------------------------- */

/** The balance, given more weight than the other three because it is the one. */
function BalanceCard({ value }) {
  return (
    <Panel className="bg-sage-50 p-5 sm:p-6">
      <div className="flex items-center gap-3">
        <div className="grid size-10 shrink-0 place-items-center rounded-xl bg-sage-600">
          <WalletIcon className="size-5 text-ivory" />
        </div>
        <p className="text-xs font-semibold tracking-[0.12em] text-sage-700 uppercase">
          Wallet balance
        </p>
      </div>
      <p className="mt-3 font-serif text-3xl text-ink">{formatPrice(value ?? 0)}</p>
      <p className="mt-1 text-xs text-sage-800">Available for the next weekly payout</p>
    </Panel>
  )
}

function Figure({ label, value, hint }) {
  return (
    <Panel className="p-5 sm:p-6">
      <p className="text-xs font-semibold tracking-[0.12em] text-muted uppercase">{label}</p>
      <p className="mt-3 font-serif text-3xl text-ink">{formatPrice(value ?? 0)}</p>
      {hint && <p className="mt-1 text-xs text-muted">{hint}</p>}
    </Panel>
  )
}

/**
 * The matching bonus, explained.
 *
 * The unlock line is the most important sentence on this page for a member who
 * is not earning pairs yet, because the remedy is specific and actionable:
 * sponsor one person on each side. "Matching: ₹0" with no explanation is the
 * version of this panel that generates a support call.
 */
function MatchingPanel({ summary }) {
  const unlocked = Boolean(summary?.matching_unlocked)
  const weekPairs = Number(summary?.week_pairs ?? 0)
  const cap = Number(summary?.weekly_pair_cap ?? 0)
  const progress = cap > 0 ? Math.min(100, Math.round((weekPairs / cap) * 100)) : 0

  return (
    <Panel>
      <PanelHeader
        title="Matching bonus"
        hint={`${formatPrice(summary?.pair_amount ?? 0)} for every pair — one active ID on your left and one on your right.`}
      />

      <div className="mt-5 rounded-2xl border border-sand/80 bg-cream/60 px-5 py-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <p className="text-sm font-semibold text-ink">Pairs this week</p>
          <p className="font-serif text-2xl text-ink">
            {weekPairs} <span className="text-base text-muted">/ {cap} pairs</span>
          </p>
        </div>
        {/* The cap, as a bar. `aria-hidden` because the numbers above already
            say it; a progressbar role here would announce the same fact twice. */}
        <div aria-hidden="true" className="mt-3 h-2 overflow-hidden rounded-full bg-sand">
          <div className="h-full rounded-full bg-sage-600" style={{ width: `${progress}%` }} />
        </div>
        <p className="mt-2 text-xs text-muted">
          Pairs past {cap} in one week are not paid. The week runs Monday to Sunday.
        </p>
      </div>

      <div className="mt-5 grid grid-cols-2 gap-4">
        <Count legend="Left team" value={summary?.left_count} note={`${summary?.left_carry ?? 0} carried forward`} />
        <Count legend="Right team" value={summary?.right_count} note={`${summary?.right_carry ?? 0} carried forward`} />
      </div>

      <div
        className={`mt-5 flex items-start gap-3 rounded-2xl border px-4 py-3 text-sm ${
          unlocked
            ? 'border-sage-200 bg-sage-50 text-sage-800'
            : 'border-sand bg-cream/60 text-ink-soft'
        }`}
      >
        {unlocked ? (
          <CheckCircleIcon className="mt-0.5 size-4 shrink-0 text-sage-600" />
        ) : (
          <LockIcon className="mt-0.5 size-4 shrink-0 text-muted" />
        )}
        <p>
          {unlocked ? (
            <>
              <strong className="font-semibold">Unlocked ✓</strong> — you have sponsored{' '}
              {summary?.direct_left} on your left and {summary?.direct_right} on your right.
            </>
          ) : (
            'Sponsor 1 member on your Left and 1 on your Right to unlock matching. Your team keeps counting in the meantime — nothing is lost.'
          )}
        </p>
      </div>

      {Number(summary?.pairs_flushed ?? 0) > 0 && (
        <p className="mt-3 flex items-start gap-2 text-xs text-muted">
          <AlertIcon className="mt-0.5 size-3.5 shrink-0" />
          {summary.pairs_paid} pair{summary.pairs_paid === 1 ? '' : 's'} paid in total,{' '}
          {summary.pairs_flushed} not paid because of the weekly cap.
        </p>
      )}
    </Panel>
  )
}

/** The referral bonus: a total and the number of people behind it. */
function ReferralPanel({ summary }) {
  const directs = Number(summary?.direct_left ?? 0) + Number(summary?.direct_right ?? 0)

  return (
    <Panel>
      <PanelHeader
        title="Referral bonus"
        hint={`${formatPrice(summary?.referral_amount ?? 0)} every time somebody you introduced activates, wherever they are placed.`}
      />

      <div className="mt-5 flex items-center gap-4 rounded-2xl border border-sand/80 bg-cream/60 px-5 py-5">
        <UsersIcon className="size-8 shrink-0 text-sage-600" />
        <div>
          <p className="font-serif text-3xl text-ink">{formatPrice(summary?.referral_total ?? 0)}</p>
          <p className="text-sm text-ink-soft">
            from {directs} direct joining{directs === 1 ? '' : 's'}
          </p>
        </div>
      </div>

      <p className="mt-5 text-sm leading-relaxed text-ink-soft">
        Spillover moves where a new member sits in the tree, never who gets the referral bonus. If
        somebody joins on your invitation and lands six lines below you, the bonus is still yours.
      </p>

      <div className="mt-5">
        <Link
          to="/dashboard/team"
          className="text-sm font-semibold text-sage-700 underline hover:text-sage-800"
        >
          See who joined through you
        </Link>
      </div>
    </Panel>
  )
}

function Count({ legend, value, note }) {
  return (
    <div className="rounded-2xl border border-sand/80 bg-ivory px-4 py-4 text-center">
      <p className="text-xs font-semibold tracking-[0.12em] text-muted uppercase">{legend}</p>
      <p className="mt-2 font-serif text-3xl text-ink">{value ?? 0}</p>
      <p className="mt-1 text-xs text-muted">{note}</p>
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* The statement row                                                          */
/* -------------------------------------------------------------------------- */

function TransactionRow({ row }) {
  const credit = row.type === 'credit'
  const badge = INCOME_BADGE[row.income_type] ?? { label: 'Adjustment', tone: 'pending' }

  return (
    <tr>
      <Td className="whitespace-nowrap text-ink-soft">{formatDateTime(row.created_at)}</Td>
      <Td>
        {row.note ?? badge.label}
        {row.pairs > 0 && (
          <span className="ml-2 text-xs text-muted">
            ({row.pairs} pair{row.pairs === 1 ? '' : 's'})
          </span>
        )}
      </Td>
      <Td>
        <StatusPill value={badge.tone} className="whitespace-nowrap">
          {badge.label}
        </StatusPill>
      </Td>
      {/* The sign is the whole meaning of the row, so it is in the text and not
          only in the colour. A member reading this in greyscale, or with a
          colour vision deficiency, still sees which way the money went. */}
      <Td
        className={`text-right font-semibold whitespace-nowrap ${
          credit ? 'text-sage-700' : 'text-ink-soft'
        }`}
      >
        {credit ? '+' : '−'}
        {formatPrice(row.amount)}
      </Td>
    </tr>
  )
}
