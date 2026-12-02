/**
 * The admin Income screen, and specifically its alert list.
 *
 * The tiles are arithmetic the database already did, so there is little to
 * check about them beyond that they are wired to the right field. The part
 * worth testing is the ENGINE ERROR list, because it is the only thing on this
 * screen that is a call to action:
 *
 *   * it must be ABSENT when nothing is wrong. A panel reading "0 errors" on a
 *     healthy system trains an administrator to scroll past the exact place a
 *     real problem will appear.
 *   * it must show the RAW database error. The audience is whoever has to fix
 *     the cause, and "something went wrong" has never helped them.
 *   * Retry must send the member id the row carries, and must report the two
 *     outcomes differently — credited now, versus already credited and the
 *     stale row simply closed.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'

import { formatPrice } from '../../src/lib/format'

vi.mock('../../src/lib/api', () => ({
  fetchIncomeSummary: vi.fn(),
  fetchRecentIncome: vi.fn(),
  fetchIncomeErrors: vi.fn(),
  retryActivationIncome: vi.fn(),
}))

// Built once, outside the hook: `useQuery` puts `signOut` in its dependency
// list, so a fresh object per render would refetch forever.
vi.mock('../../src/hooks/useAuth', () => {
  const auth = { signOut: vi.fn() }
  const noop = () => false
  return { useAuth: () => auth, useOnJvError: () => noop }
})

const api = await import('../../src/lib/api')
const { default: IncomeOverview } = await import('../../src/components/admin/IncomeOverview')

const SUMMARY = {
  members_total: 42,
  members_active: 31,
  activations: 31,
  referral_paid: '15500.00',
  matching_paid: '3600.00',
  pairs_total: 13,
  pairs_paid: 12,
  pairs_flushed: 1,
  wallet_balance: '11238.00',
  payouts_pending: 2,
  payouts_pending_net: '3724.00',
  payouts_paid: 5,
  payouts_paid_net: '9310.00',
  admin_charges: '500.00',
  tds_total: '190.00',
}

const CREDIT = {
  id: 'w1',
  type: 'credit',
  amount: '500.00',
  note: 'Referral bonus — JEE200042 joined on your invitation',
  income_type: 'referral',
  pairs: null,
  week_start: '2026-11-30',
  created_at: '2026-11-30T06:30:00.000Z',
  member: { member_code: 'JEE200001', full_name: 'Ananya Sharma' },
}

const ENGINE_ERROR = {
  id: 'e1',
  member_id: 'm9',
  member_code: 'JEE200099',
  full_name: 'Rahul Verma',
  error:
    'new row for relation "member_business" violates check constraint "member_business_pairs_add_up" [23514]',
  created_at: '2026-12-01T04:00:00.000Z',
  resolved_at: null,
  activated_at: '2026-12-01T04:00:00.000Z',
}

async function renderIncome({ errors = [], recent = [CREDIT] } = {}) {
  api.fetchIncomeSummary.mockResolvedValue(SUMMARY)
  api.fetchRecentIncome.mockResolvedValue(recent)
  api.fetchIncomeErrors.mockResolvedValue(errors)

  const view = render(
    <MemoryRouter>
      <IncomeOverview />
    </MemoryRouter>,
  )

  await screen.findByRole('region', { name: 'Recent income credits' })
  return view
}

/** The tile a label belongs to, so a figure is read in its own context. */
function tile(label) {
  return screen.getByText(label).closest('section')
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.resetAllMocks()
})

describe('admin Income screen', () => {
  it('shows the outstanding liability and the plan’s running totals', async () => {
    await renderIncome()

    // The one figure here that is not historical: money owed and not yet
    // transferred.
    expect(tile('Wallet balances')).toHaveTextContent(formatPrice(11238))
    expect(tile('Referral paid')).toHaveTextContent(formatPrice(15500))
    expect(tile('Referral paid')).toHaveTextContent('31 activations')
    expect(tile('Matching paid')).toHaveTextContent(formatPrice(3600))
    expect(tile('Matching paid')).toHaveTextContent('12 pairs paid')
    // Flushed pairs are a count, not an amount: they are the pairs nobody was
    // paid for, and the number is how an operator judges the weekly cap.
    expect(tile('Pairs flushed')).toHaveTextContent('1')
    expect(tile('Admin charges')).toHaveTextContent(formatPrice(500))
    expect(tile('TDS withheld')).toHaveTextContent(formatPrice(190))
  })

  it('lists recent credits against the member who earned them', async () => {
    await renderIncome()

    const table = screen.getByRole('region', { name: 'Recent income credits' })
    expect(within(table).getByText('JEE200001')).toBeInTheDocument()
    expect(within(table).getByText('Ananya Sharma')).toBeInTheDocument()
    expect(within(table).getByText('Referral')).toBeInTheDocument()
    expect(within(table).getByText(`+${formatPrice(500)}`)).toBeInTheDocument()
  })

  it('shows no error panel at all when the engine has not failed', async () => {
    await renderIncome({ errors: [] })

    expect(screen.queryByRole('region', { name: 'Income engine errors' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    expect(screen.queryByText(/earned no income/)).not.toBeInTheDocument()
  })

  it('surfaces a failed activation with the raw database error', async () => {
    await renderIncome({ errors: [ENGINE_ERROR] })

    expect(screen.getByText('1 activation earned no income')).toBeInTheDocument()

    const table = screen.getByRole('region', { name: 'Income engine errors' })
    expect(within(table).getByText('JEE200099')).toBeInTheDocument()
    expect(within(table).getByText('Rahul Verma')).toBeInTheDocument()
    // The SQLSTATE and the constraint name, verbatim. This is the one screen in
    // the application where that belongs.
    expect(within(table).getByText(/member_business_pairs_add_up/)).toBeInTheDocument()
    expect(within(table).getByText(/23514/)).toBeInTheDocument()

    // And it says the activation itself is intact, so nobody goes looking for
    // a half-written tree.
    expect(screen.getByText(/keeps their place in the tree/)).toBeInTheDocument()
    expect(screen.getByText(/Nothing was half-written/)).toBeInTheDocument()
  })

  it('pluralises the heading honestly', async () => {
    await renderIncome({
      errors: [ENGINE_ERROR, { ...ENGINE_ERROR, id: 'e2', member_id: 'm8' }],
    })
    expect(screen.getByText('2 activations earned no income')).toBeInTheDocument()
  })

  it('retries with the member id from the row and re-reads every panel', async () => {
    const user = userEvent.setup()
    api.retryActivationIncome.mockResolvedValue({
      member_id: 'm9',
      member_code: 'JEE200099',
      credited: true,
      already_credited: false,
      errors_resolved: 1,
    })
    await renderIncome({ errors: [ENGINE_ERROR] })

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    // The member id, not the error id: the RPC re-runs the engine for an
    // activation, and a member has at most one.
    expect(api.retryActivationIncome).toHaveBeenCalledWith('m9')

    expect(await screen.findByText('Income credited and the error marked resolved.'))
      .toBeInTheDocument()

    // The summary and the credit list are re-read too, because a successful
    // retry changes both — the liability went up and a new credit exists.
    expect(api.fetchIncomeErrors).toHaveBeenCalledTimes(2)
    expect(api.fetchIncomeSummary).toHaveBeenCalledTimes(2)
    expect(api.fetchRecentIncome).toHaveBeenCalledTimes(2)
  })

  it('says so plainly when the credit was already there and only the row was stale', async () => {
    const user = userEvent.setup()
    api.retryActivationIncome.mockResolvedValue({
      member_id: 'm9',
      member_code: 'JEE200099',
      credited: false,
      already_credited: true,
      errors_resolved: 1,
    })
    await renderIncome({ errors: [ENGINE_ERROR] })

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    // Different wording, because "credited" would be a lie: nothing moved, the
    // engine was not re-run, and the row was closed.
    expect(await screen.findByText('Already credited — the error has been marked resolved.'))
      .toBeInTheDocument()
  })

  it('renders the database’s own refusal when a retry has nothing to do', async () => {
    const user = userEvent.setup()
    const error = new Error('no unresolved income error for member JEE200099')
    error.code = 'JV411'
    api.retryActivationIncome.mockRejectedValue(error)
    await renderIncome({ errors: [ENGINE_ERROR] })

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'There is nothing to retry for that member. It may already have been credited.',
    )
    // The row stays, because nothing was resolved.
    expect(screen.getByRole('region', { name: 'Income engine errors' })).toBeInTheDocument()
  })

  it('keeps the row and shows the cause when the retry fails again', async () => {
    const user = userEvent.setup()
    const error = new Error('still broken')
    error.code = '23514'
    api.retryActivationIncome.mockRejectedValue(error)
    await renderIncome({ errors: [ENGINE_ERROR] })

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    // A failed retry must not look like a successful one.
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.queryByText(/marked resolved/)).not.toBeInTheDocument()
    // And no panel was re-read, because nothing changed.
    expect(api.fetchIncomeErrors).toHaveBeenCalledTimes(1)
  })
})
