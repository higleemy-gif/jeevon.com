/**
 * The admin Payouts screen.
 *
 * THIS IS THE SCREEN THAT MOVES MONEY, so the tests are about the guard rails
 * rather than the layout:
 *
 *   * the week must be a MONDAY, and must be expressible only as a Monday. The
 *     database refuses anything else with JV400; a date input would let an
 *     administrator author the mistake and read an error, and a list of real
 *     weeks cannot express it at all. The test checks the default is a Monday
 *     and that it is a FINISHED week.
 *   * creating payouts must be CONFIRMED. It debits every eligible member's
 *     wallet, and a mis-clicked week is a lot of rows.
 *   * marking rows paid must REQUIRE a reference, because a payout marked paid
 *     with no UTR cannot be reconciled against a bank statement.
 *   * the preview totals must be sums of the ELIGIBLE rows only, not of every
 *     row shown — the ineligible ones are displayed so an administrator can see
 *     why they were skipped, and adding them to the total would overstate the
 *     bank run.
 *   * the CSV must quote every field, including the account number, or a
 *     spreadsheet turns a sixteen-digit account into `1.23457E+15`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'

import { formatPrice } from '../../src/lib/format'

vi.mock('../../src/lib/api', () => ({
  fetchPayoutPreview: vi.fn(),
  fetchPayouts: vi.fn(),
  createPayouts: vi.fn(),
  markPayoutsPaid: vi.fn(),
  cancelPayout: vi.fn(),
}))

/**
 * The auth context, stubbed to the one thing `useQuery` asks it for.
 *
 * THE CONTEXT OBJECT MUST BE STABLE ACROSS RENDERS, and that is not a detail.
 * `useQuery` builds its read callback with `signOut` in the dependency list, so
 * a factory returning `{ signOut: vi.fn() }` fresh on every call hands back a
 * new function identity each render, the callback is rebuilt, its effect
 * re-runs, and the component refetches forever. The first version of this file
 * did exactly that and the symptom was a call count of six where two were
 * expected — a render loop wearing the costume of a flaky assertion.
 */
vi.mock('../../src/hooks/useAuth', () => {
  const auth = { signOut: vi.fn() }
  const noop = () => false
  return { useAuth: () => auth, useOnJvError: () => noop }
})

const api = await import('../../src/lib/api')
const payoutsModule = await import('../../src/components/admin/Payouts')
const Payouts = payoutsModule.default
const { buildPayoutCsv } = payoutsModule

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

/** Earning, banked, over the minimum: the one row that will be paid. */
const ELIGIBLE = {
  member_id: 'm1',
  member_code: 'JEE200001',
  full_name: 'Ananya Sharma',
  mobile: '9876543210',
  status: 'active',
  gross: '2000.00',
  admin_charge: '100.00',
  tds: '38.00',
  net: '1862.00',
  bank_name: 'HDFC Bank',
  bank_account_holder: 'Ananya Sharma',
  bank_account: '001122334455',
  bank_ifsc: 'HDFC0001234',
  bank_ready: true,
  meets_minimum: true,
  already_created: false,
  eligible: true,
}

/** Earning, but no bank details on file. Skipped; the balance waits. */
const NO_BANK = {
  member_id: 'm2',
  member_code: 'JEE200002',
  full_name: 'Rahul Verma',
  mobile: '9876500002',
  status: 'active',
  gross: '1000.00',
  admin_charge: '50.00',
  tds: '19.00',
  net: '931.00',
  bank_name: null,
  bank_account_holder: null,
  bank_account: null,
  bank_ifsc: null,
  bank_ready: false,
  meets_minimum: true,
  already_created: false,
  eligible: false,
}

/** Banked, but under the minimum payout. Carried to a later week. */
const BELOW_MIN = {
  member_id: 'm3',
  member_code: 'JEE200003',
  full_name: 'Priya Nair',
  mobile: '9876500003',
  status: 'active',
  gross: '400.00',
  admin_charge: '20.00',
  tds: '7.60',
  net: '372.40',
  bank_name: 'SBI',
  bank_account_holder: 'Priya Nair',
  bank_account: '998877665544',
  bank_ifsc: 'SBIN0001111',
  bank_ready: true,
  meets_minimum: false,
  already_created: false,
  eligible: false,
}

function payoutRow(overrides = {}) {
  return {
    id: 'p1',
    member_id: 'm1',
    member_code: 'JEE200001',
    full_name: 'Ananya Sharma',
    mobile: '9876543210',
    week_start: '2026-11-23',
    week_end: '2026-11-29',
    gross: '2000.00',
    admin_charge: '100.00',
    tds: '38.00',
    net: '1862.00',
    bank_name: 'HDFC Bank',
    bank_account_holder: 'Ananya Sharma',
    bank_account: '001122334455',
    bank_ifsc: 'HDFC0001234',
    status: 'pending',
    reference: null,
    created_at: '2026-12-01T05:00:00.000Z',
    handled_at: null,
    ...overrides,
  }
}

async function renderPayouts({ preview = [ELIGIBLE, NO_BANK, BELOW_MIN], rows = [] } = {}) {
  api.fetchPayoutPreview.mockResolvedValue(preview)
  api.fetchPayouts.mockResolvedValue(rows)

  const view = render(
    <MemoryRouter>
      <Payouts />
    </MemoryRouter>,
  )

  await screen.findByRole('region', { name: 'Payout preview' })
  return view
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.resetAllMocks()
})

/* -------------------------------------------------------------------------- */

describe('admin Payouts screen', () => {
  it('defaults to the last finished IST week, and that week starts on a Monday', async () => {
    await renderPayouts()

    expect(api.fetchPayoutPreview).toHaveBeenCalledTimes(1)
    const week = api.fetchPayoutPreview.mock.calls[0][0]

    // `YYYY-MM-DD`, which is what the RPC's `date` parameter takes.
    expect(week).toMatch(/^\d{4}-\d{2}-\d{2}$/)

    // A Monday. `getUTCDay` on a date-only value parsed as UTC, so no timezone
    // can shift it across a day boundary.
    expect(new Date(`${week}T00:00:00Z`).getUTCDay()).toBe(1)

    // And FINISHED: the week's Sunday is already in the past, so the database
    // will not refuse it with JV401.
    const sunday = new Date(`${week}T00:00:00Z`).getTime() + 6 * 86_400_000
    expect(sunday).toBeLessThan(Date.now())

    // The dropdown offers only whole weeks, so a non-Monday is unutterable.
    const select = screen.getByRole('combobox', { name: 'Week' })
    expect(select).toHaveValue(week)
    expect(within(select).getAllByRole('option').length).toBeGreaterThan(1)
  })

  it('re-reads the preview when a different week is chosen', async () => {
    const user = userEvent.setup()
    await renderPayouts()

    const select = screen.getByRole('combobox', { name: 'Week' })
    const options = within(select).getAllByRole('option')
    const secondWeek = options[1].getAttribute('value')

    await user.selectOptions(select, secondWeek)

    expect(api.fetchPayoutPreview).toHaveBeenLastCalledWith(secondWeek)
    // A week earlier, to the day.
    const first = api.fetchPayoutPreview.mock.calls[0][0]
    expect(new Date(`${first}T00:00:00Z`).getTime() - new Date(`${secondWeek}T00:00:00Z`).getTime())
      .toBe(7 * 86_400_000)
  })

  it('shows each row’s deductions and totals only the eligible ones', async () => {
    await renderPayouts()

    const table = screen.getByRole('region', { name: 'Payout preview' })

    // All three members are shown, so an administrator can see who was skipped
    // and why rather than wondering where somebody went.
    expect(within(table).getByText('JEE200001')).toBeInTheDocument()
    expect(within(table).getByText('JEE200002')).toBeInTheDocument()
    expect(within(table).getByText('JEE200003')).toBeInTheDocument()

    // The reasons, as flags.
    expect(within(table).getByText('No bank details')).toBeInTheDocument()
    expect(within(table).getByText('Below minimum')).toBeInTheDocument()

    // The totals row sums the ELIGIBLE rows only: one member, ₹2,000 gross.
    // Summing all three would promise the bank ₹3,400 and send ₹1,862.
    const footer = within(table).getByText('1 eligible member').closest('tr')
    expect(footer).toHaveTextContent(formatPrice(2000))
    expect(footer).toHaveTextContent(`−${formatPrice(100)}`)
    expect(footer).toHaveTextContent(`−${formatPrice(38)}`)
    expect(footer).toHaveTextContent(formatPrice(1862))
  })

  it('warns about members whose balance has nowhere to go', async () => {
    await renderPayouts()

    expect(
      screen.getByText(/1 member with a balance has no bank details/),
    ).toBeInTheDocument()
  })

  it('will not create payouts until the dialog is confirmed', async () => {
    const user = userEvent.setup()
    api.createPayouts.mockResolvedValue({
      created: 1,
      total_gross: '2000.00',
      total_net: '1862.00',
      skipped_no_bank: 1,
      skipped_below_min: 1,
      already_existing: 0,
    })
    await renderPayouts()

    await user.click(screen.getByRole('button', { name: 'Create payouts' }))

    // The dialog is open and NOTHING has been written yet.
    const dialog = screen.getByRole('dialog', { name: 'Confirm payout creation' })
    expect(api.createPayouts).not.toHaveBeenCalled()

    // It states the consequence in both directions: the net that goes out, and
    // the gross that leaves the wallets.
    expect(dialog).toHaveTextContent(formatPrice(1862))
    expect(dialog).toHaveTextContent(formatPrice(2000))

    await user.click(within(dialog).getByRole('button', { name: 'Create 1 payout' }))

    expect(api.createPayouts).toHaveBeenCalledTimes(1)

    // The outcome lands in the page's `aria-live` region, so it is announced
    // rather than only drawn. `StatusRegion` carries `aria-live="polite"` and
    // no role — a success waits for a pause in speech instead of interrupting
    // — so it is found by its text and read as a whole.
    const outcome = await screen.findByText(/Created/)
    expect(outcome.closest('[aria-live="polite"]')).not.toBeNull()
    expect(outcome).toHaveTextContent('Created 1 payout')
    // Including who was skipped and why: a run that quietly pays fewer people
    // than the preview promised is the one an administrator must notice.
    expect(outcome).toHaveTextContent('1 skipped for missing bank details')
    expect(outcome).toHaveTextContent('1 below the minimum, carried to next week')
  })

  it('writes nothing when the confirmation is dismissed', async () => {
    const user = userEvent.setup()
    await renderPayouts()

    await user.click(screen.getByRole('button', { name: 'Create payouts' }))
    const dialog = screen.getByRole('dialog', { name: 'Confirm payout creation' })
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    expect(api.createPayouts).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('offers no Create button when nobody is eligible', async () => {
    await renderPayouts({ preview: [NO_BANK, BELOW_MIN] })

    expect(screen.getByRole('button', { name: 'Create payouts' })).toBeDisabled()
    expect(screen.getByText('0 eligible members')).toBeInTheDocument()
  })

  it('requires a bank reference before any row can be marked paid', async () => {
    const user = userEvent.setup()
    api.markPayoutsPaid.mockResolvedValue({ marked: 1 })
    await renderPayouts({ rows: [payoutRow()] })

    const markButton = screen.getByRole('button', { name: 'Mark selected as paid' })
    // Nothing selected yet.
    expect(markButton).toBeDisabled()

    await user.click(screen.getByRole('checkbox', { name: 'Select payout for JEE200001' }))
    expect(markButton).toBeEnabled()

    await user.click(markButton)
    const dialog = screen.getByRole('dialog', { name: 'Record the bank reference' })

    // An empty reference cannot be submitted. The database would refuse it with
    // JV410; refusing it here means an administrator never has to read that.
    const submit = within(dialog).getByRole('button', { name: 'Mark as paid' })
    expect(submit).toBeDisabled()

    await user.type(within(dialog).getByLabelText('Bank reference (UTR)'), 'UTR12345')
    expect(submit).toBeEnabled()

    await user.click(submit)
    expect(api.markPayoutsPaid).toHaveBeenCalledWith(['p1'], 'UTR12345')
  })

  it('cannot select a payout that is already settled', async () => {
    await renderPayouts({
      rows: [payoutRow({ status: 'paid', reference: 'UTR777', handled_at: '2026-12-01T06:00:00Z' })],
    })

    expect(screen.getByRole('checkbox', { name: 'Select payout for JEE200001' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Mark selected as paid' })).toBeDisabled()
    // The recorded reference is shown, so the row explains itself.
    expect(screen.getByText('UTR777')).toBeInTheDocument()
    // A settled payout offers no Cancel.
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
  })

  it('cancels a pending payout through the RPC that credits the gross back', async () => {
    const user = userEvent.setup()
    api.cancelPayout.mockResolvedValue({
      id: 'p1',
      member_id: 'm1',
      week_start: '2026-11-23',
      gross: '2000.00',
      status: 'cancelled',
    })
    await renderPayouts({ rows: [payoutRow()] })

    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(api.cancelPayout).toHaveBeenCalledWith('p1')
    // Both tables are re-read, because a cancellation changes the preview too:
    // the gross is back in the wallet and the member is a candidate again.
    expect(api.fetchPayoutPreview).toHaveBeenCalledTimes(2)
    expect(api.fetchPayouts).toHaveBeenCalledTimes(2)
  })

  it('renders the error the database raised rather than a generic failure', async () => {
    const user = userEvent.setup()
    // JV402 — the payout was already paid or already cancelled.
    const error = new Error('payout is paid and cannot be cancelled')
    error.code = 'JV402'
    api.cancelPayout.mockRejectedValue(error)
    await renderPayouts({ rows: [payoutRow()] })

    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Only a pending payout can be cancelled.',
    )
  })

  it('disables the CSV download until there is something to download', async () => {
    await renderPayouts({ rows: [] })
    expect(screen.getByRole('button', { name: 'Download CSV' })).toBeDisabled()
  })

  it('enables the CSV download once the week has payouts', async () => {
    await renderPayouts({ rows: [payoutRow()] })
    expect(screen.getByRole('button', { name: 'Download CSV' })).toBeEnabled()
  })
})

describe('the bank file', () => {
  it('quotes every field and writes the amount as a plain decimal', () => {
    const csv = buildPayoutCsv([payoutRow()])
    const [header, line] = csv.split('\r\n')

    expect(header).toBe(
      '"Member ID","Name","Mobile","Account holder","Account number","IFSC","Bank","Net amount","Payout ID"',
    )

    // The account number is QUOTED, which is what stops a spreadsheet reading
    // it as a number and saving it back as 1.12233E+11.
    expect(line).toContain('"001122334455"')
    // The amount is what a bank portal wants, not what a member wants to read:
    // 1862.00, never ₹1,862.
    expect(line).toContain('"1862.00"')
    expect(line).not.toContain('₹')
    // The payout id travels with the row, so the bank's response can be matched
    // back to it — and so Razorpay Payouts can be driven off the same file.
    expect(line).toContain('"p1"')
  })

  it('escapes a quote and flattens a newline inside a field', () => {
    const csv = buildPayoutCsv([
      payoutRow({ full_name: 'A "Nickname" B', bank_account_holder: 'Line one\nLine two' }),
    ])

    expect(csv).toContain('"A ""Nickname"" B"')
    // A line break inside a field is legal CSV and is rejected by roughly every
    // bank portal, so it is flattened rather than escaped.
    expect(csv).toContain('"Line one Line two"')
    expect(csv.split('\r\n')).toHaveLength(2)
  })

  it('falls back to the member’s own name when no account holder is recorded', () => {
    const csv = buildPayoutCsv([payoutRow({ bank_account_holder: null })])
    // Twice: once as Name, once as Account holder.
    expect(csv.match(/"Ananya Sharma"/g)).toHaveLength(2)
  })
})
