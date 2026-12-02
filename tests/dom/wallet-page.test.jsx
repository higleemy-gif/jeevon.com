/**
 * The member Wallet screen.
 *
 * WHAT IS WORTH TESTING HERE, AND WHAT IS NOT. Not the layout, and not the
 * prose. What matters is that the screen cannot MISREPRESENT the database:
 *
 *   * a credit and a debit must be told apart in the TEXT, not only by colour,
 *     because a member reading this in greyscale still has to know which way
 *     the money went;
 *   * the type badge must come from `income_type` and never from the `note`,
 *     because the note is prose that will be reworded and the enum will not;
 *   * the matching cap must be shown against the cap the DATABASE reported,
 *     not against a 40 hard-coded in the component, or a plan change would
 *     silently make the screen lie;
 *   * a member who has not unlocked matching must be told the specific remedy,
 *     because "Matching: ₹0" with no explanation is the version of this panel
 *     that generates a support call.
 *
 * The three reads are mocked at the `lib/api` boundary — the same boundary
 * `useQuery` calls through — so these tests exercise the real `useQuery`, the
 * real `QueryState` and the real formatters, and only the network is fake.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'

import { formatPrice } from '../../src/lib/format'

vi.mock('../../src/lib/api', () => ({
  fetchWalletSummary: vi.fn(),
  fetchWalletTransactions: vi.fn(),
  fetchMyPayouts: vi.fn(),
}))

/**
 * `useQuery` asks the auth context for `signOut`, to end the session on JV004.
 * Nothing in these tests raises one, so a stub is enough — and it keeps the
 * whole AuthProvider, its poll and its Supabase client out of the test.
 *
 * The returned object is built ONCE, outside the hook, because `useQuery` puts
 * `signOut` in its dependency list: a new function identity on every render
 * rebuilds the read callback, re-runs its effect, and refetches forever.
 */
vi.mock('../../src/hooks/useAuth', () => {
  const auth = { signOut: vi.fn() }
  const noop = () => false
  return { useAuth: () => auth, useOnJvError: () => noop }
})

const api = await import('../../src/lib/api')
const { default: Wallet } = await import('../../src/components/member/Wallet')

/** A summary with every figure present, so a test can override just one. */
function summary(overrides = {}) {
  return {
    member_code: 'JEE200001',
    balance: '7400.00',
    total_earned: '9400.00',
    referral_total: '7500.00',
    matching_total: '1900.00',
    total_paid_out: '2000.00',
    week_start: '2026-11-30',
    week_referral: '1000.00',
    week_matching: '600.00',
    week_pairs: 2,
    weekly_pair_cap: 40,
    left_count: 14,
    right_count: 9,
    left_carry: 5,
    right_carry: 0,
    carry_forward_cap: 500,
    direct_left: 3,
    direct_right: 2,
    pairs_total: 9,
    pairs_paid: 8,
    pairs_flushed: 1,
    matching_unlocked: true,
    referral_amount: '500.00',
    pair_amount: '300.00',
    min_payout: '500.00',
    bank_ready: true,
    ...overrides,
  }
}

const TRANSACTIONS = [
  {
    id: 't1',
    type: 'credit',
    amount: '500.00',
    note: 'Referral bonus — JEE200042 joined on your invitation',
    income_type: 'referral',
    pairs: null,
    week_start: '2026-11-30',
    payout_id: null,
    created_at: '2026-11-30T06:30:00.000Z',
  },
  {
    id: 't2',
    type: 'credit',
    amount: '600.00',
    note: 'Matching bonus — 2 pairs (JEE200042 joined your left team)',
    income_type: 'matching',
    pairs: 2,
    week_start: '2026-11-30',
    payout_id: null,
    created_at: '2026-11-30T06:31:00.000Z',
  },
  {
    id: 't3',
    type: 'debit',
    amount: '1862.00',
    note: 'Weekly payout for 23 Nov 2026 to 29 Nov 2026',
    income_type: 'payout',
    pairs: null,
    week_start: '2026-11-23',
    payout_id: 'p1',
    created_at: '2026-11-30T07:00:00.000Z',
  },
  {
    id: 't4',
    type: 'debit',
    amount: '100.00',
    note: 'Administration charge (5%) on 23 Nov 2026 payout',
    income_type: 'admin_charge',
    pairs: null,
    week_start: '2026-11-23',
    payout_id: 'p1',
    created_at: '2026-11-30T07:00:01.000Z',
  },
  {
    id: 't5',
    type: 'debit',
    amount: '38.00',
    note: 'TDS (2%) on 23 Nov 2026 payout',
    income_type: 'tds',
    pairs: null,
    week_start: '2026-11-23',
    payout_id: 'p1',
    created_at: '2026-11-30T07:00:02.000Z',
  },
]

const PAYOUTS = [
  {
    id: 'p1',
    week_start: '2026-11-23',
    week_end: '2026-11-29',
    gross: '2000.00',
    admin_charge: '100.00',
    tds: '38.00',
    net: '1862.00',
    status: 'paid',
    reference: 'UTR9988776655',
    created_at: '2026-11-30T07:00:00.000Z',
    handled_at: '2026-12-01T05:00:00.000Z',
  },
]

async function renderWallet({ summaryRow = summary(), transactions = TRANSACTIONS, total } = {}) {
  api.fetchWalletSummary.mockResolvedValue(summaryRow)
  api.fetchWalletTransactions.mockResolvedValue({
    rows: transactions,
    total: total ?? transactions.length,
  })
  api.fetchMyPayouts.mockResolvedValue(PAYOUTS)

  const view = render(
    <MemoryRouter>
      <Wallet />
    </MemoryRouter>,
  )

  // The statement table is the last of the three reads to settle, so waiting
  // for its region means every panel has rendered.
  await screen.findByRole('region', { name: 'Wallet transactions' })
  return view
}

/** The card a headline label belongs to, so a figure is read in its context. */
function card(label) {
  return screen.getByText(label).closest('section')
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.resetAllMocks()
})

describe('member Wallet screen', () => {
  it('shows the balance, the totals and this week split by income type', async () => {
    await renderWallet()

    // Scoped to each card, because the same amount legitimately appears twice
    // on this page — ₹2,000 is both the lifetime "Paid to bank" figure and the
    // gross of the one payout in the history table — and an unscoped text query
    // would be testing that coincidence rather than the card.
    //
    // Compared through `formatPrice` rather than against a literal "₹7,400", so
    // the assertion survives a currency or locale change in `.env` instead of
    // breaking on it.
    expect(card('Wallet balance')).toHaveTextContent(formatPrice(7400))
    expect(card('Total earned')).toHaveTextContent(formatPrice(9400))
    expect(card('Paid to bank')).toHaveTextContent(formatPrice(2000))

    // This week is the SUM of the two income types, with the split in the hint.
    const thisWeek = card('This week')
    expect(thisWeek).toHaveTextContent(formatPrice(1600))
    expect(thisWeek).toHaveTextContent(
      `Referral ${formatPrice(1000)} · Matching ${formatPrice(600)}`,
    )
  })

  it('reports the weekly pair count against the cap the database sent, not a hard-coded 40', async () => {
    await renderWallet({ summaryRow: summary({ week_pairs: 7, weekly_pair_cap: 25 }) })

    expect(screen.getByText('/ 25 pairs')).toBeInTheDocument()
    expect(
      screen.getByText('Pairs past 25 in one week are not paid. The week runs Monday to Sunday.'),
    ).toBeInTheDocument()
  })

  it('shows the left and right team counts with their carry-forward', async () => {
    await renderWallet()

    expect(screen.getByText('Left team')).toBeInTheDocument()
    expect(screen.getByText('Right team')).toBeInTheDocument()
    expect(screen.getByText('5 carried forward')).toBeInTheDocument()
    expect(screen.getByText('0 carried forward')).toBeInTheDocument()
  })

  it('says matching is unlocked, and by how many directs', async () => {
    await renderWallet()

    expect(screen.getByText('Unlocked ✓')).toBeInTheDocument()
    expect(
      screen.getByText(/you have sponsored 3 on your left and 2 on your right/),
    ).toBeInTheDocument()
  })

  it('gives a locked member the specific remedy, not a zero', async () => {
    await renderWallet({
      summaryRow: summary({ matching_unlocked: false, direct_left: 2, direct_right: 0 }),
    })

    expect(screen.queryByText('Unlocked ✓')).not.toBeInTheDocument()
    expect(
      screen.getByText(/Sponsor 1 member on your Left and 1 on your Right to unlock matching/),
    ).toBeInTheDocument()
    // And it says the counting continues, because the carry-forward is the
    // thing a member would otherwise assume they were losing.
    expect(screen.getByText(/nothing is lost/)).toBeInTheDocument()
  })

  it('reports the referral total against the number of direct joinings', async () => {
    await renderWallet()

    const panel = screen.getByText('Referral bonus').closest('section')
    expect(panel).toHaveTextContent(formatPrice(7500))
    // direct_left 3 + direct_right 2.
    expect(panel).toHaveTextContent('from 5 direct joinings')
  })

  it('signs every amount in the text and badges it from income_type', async () => {
    await renderWallet()

    const table = screen.getByRole('region', { name: 'Wallet transactions' })
    const rows = within(table).getAllByRole('row')

    // Header plus the five transactions.
    expect(rows).toHaveLength(6)

    // The badges come from `income_type`. Each appears exactly once here.
    for (const badge of ['Referral', 'Matching', 'Payout', 'Admin charge', 'TDS']) {
      expect(within(table).getByText(badge)).toBeInTheDocument()
    }

    // The sign is in the text, not only in the colour class.
    expect(within(table).getByText(`+${formatPrice(500)}`)).toBeInTheDocument()
    expect(within(table).getByText(`+${formatPrice(600)}`)).toBeInTheDocument()
    expect(within(table).getByText(`−${formatPrice(1862)}`)).toBeInTheDocument()
    expect(within(table).getByText(`−${formatPrice(100)}`)).toBeInTheDocument()
    expect(within(table).getByText(`−${formatPrice(38)}`)).toBeInTheDocument()

    // The matching row says how many pairs it covers, because one row can
    // cover several and the amount alone cannot be divided back out.
    expect(within(table).getByText('(2 pairs)')).toBeInTheDocument()
  })

  it('pages the statement and asks the server for the next page', async () => {
    const user = userEvent.setup()
    await renderWallet({ total: 60 })

    expect(screen.getByText('Page 1 of 3 · 60 transactions')).toBeInTheDocument()
    expect(api.fetchWalletTransactions).toHaveBeenLastCalledWith({ page: 0, pageSize: 25 })

    const previous = screen.getByRole('button', { name: 'Previous' })
    expect(previous).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'Next' }))

    // Paged SERVER-side. A client-side slice of 60 rows would mean fetching
    // every row a member has ever earned to show twenty-five of them.
    expect(api.fetchWalletTransactions).toHaveBeenLastCalledWith({ page: 1, pageSize: 25 })
  })

  it('shows the payout history with its deductions and the bank reference', async () => {
    await renderWallet()

    const table = screen.getByRole('region', { name: 'Payout history' })
    expect(within(table).getByText(formatPrice(2000))).toBeInTheDocument()
    expect(within(table).getByText(`−${formatPrice(100)}`)).toBeInTheDocument()
    expect(within(table).getByText(`−${formatPrice(38)}`)).toBeInTheDocument()
    expect(within(table).getByText(formatPrice(1862))).toBeInTheDocument()
    expect(within(table).getByText('Paid')).toBeInTheDocument()
    // The UTR, so a member can match the row to their bank statement.
    expect(within(table).getByText('UTR9988776655')).toBeInTheDocument()
  })

  it('closes with the payout rule and a link to the bank details form', async () => {
    await renderWallet()

    expect(
      screen.getByText(
        new RegExp(
          `Payouts are made every week to your bank account for balances of ${formatPrice(
            500,
          ).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} or more`,
        ),
      ),
    ).toBeInTheDocument()

    const link = screen.getByRole('link', { name: 'Add your bank details in Profile' })
    expect(link).toHaveAttribute('href', '/dashboard/profile')
  })

  it('renders an empty statement as an invitation rather than a malfunction', async () => {
    api.fetchWalletSummary.mockResolvedValue(summary({ balance: '0.00', total_earned: '0.00' }))
    api.fetchWalletTransactions.mockResolvedValue({ rows: [], total: 0 })
    api.fetchMyPayouts.mockResolvedValue([])

    render(
      <MemoryRouter>
        <Wallet />
      </MemoryRouter>,
    )

    expect(
      await screen.findByText(
        /Your first referral bonus lands the moment somebody you introduced activates/,
      ),
    ).toBeInTheDocument()
    // No error panel: empty is not a failure.
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
