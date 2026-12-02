/**
 * The member Overview page, and specifically the ORDER of its sections.
 *
 * Order is the whole subject here. Everything on this page already has its own
 * tests elsewhere or is a straight read of a field; what is easy to break
 * silently — and what a refactor of the render tree WILL break — is the
 * sequence. So these tests assert positions in the document, not the presence
 * of content.
 *
 * The rule being locked in: for an ACTIVE member, Earnings is first, above the
 * "your account is active" banner, which is above the account/team/referral/PIN
 * cards. For an INACTIVE member there is no Earnings panel at all and the
 * activation call to action leads.
 *
 * Positions are compared with `compareDocumentPosition` rather than by reading
 * CSS classes, because the thing that matters is what a member actually meets
 * first — on a phone, where there is one column, that is document order.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'

import { formatPrice } from '../../src/lib/format'

vi.mock('../../src/lib/api', () => ({
  fetchDownline: vi.fn(),
  fetchLegCounts: vi.fn(),
  fetchMyPins: vi.fn(),
  fetchSponsor: vi.fn(),
  fetchWalletSummary: vi.fn(),
}))

// Built once, outside the hook: `useQuery` lists `signOut` as a dependency, so
// a fresh object per render would refetch forever.
vi.mock('../../src/hooks/useAuth', () => {
  const auth = { signOut: vi.fn(), user: { id: 'u1', user_metadata: {} } }
  const noop = () => false
  return { useAuth: () => auth, useOnJvError: () => noop }
})

// `useMember` throws outside the dashboard layout, by design. Stubbing the
// module is cheaper and clearer than mounting the whole layout, which would
// drag in its own fetch and the auth provider.
const memberState = { member: null, status: 'active', reloadMember: vi.fn(), loading: false }
vi.mock('../../src/components/member/DashboardLayout', () => ({
  useMember: () => memberState,
}))

const api = await import('../../src/lib/api')
const { default: Overview } = await import('../../src/components/member/Overview')

const MEMBER = {
  id: 'm1',
  member_code: 'JEE200001',
  full_name: 'Ananya Sharma',
  email: 'ananya@example.test',
  mobile: '9876543210',
  status: 'active',
  kyc_status: 'verified',
  leg: 'left',
  intended_leg: 'left',
  activated_at: '2026-11-20T06:30:00.000Z',
  created_at: '2026-11-18T06:30:00.000Z',
}

const WALLET = {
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
}

/** `true` when `a` comes before `b` in document order. */
function comesBefore(a, b) {
  // DOCUMENT_POSITION_FOLLOWING === 4: b follows a.
  return Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
}

/** The panel or banner a heading belongs to. */
function sectionOf(text) {
  const node = screen.getByText(text)
  return node.closest('section') ?? node.closest('div[class*="rounded-"]') ?? node.parentElement
}

async function renderOverview({ status = 'active', downline = [] } = {}) {
  memberState.member = { ...MEMBER, status }
  memberState.status = status

  api.fetchWalletSummary.mockResolvedValue(WALLET)
  api.fetchDownline.mockResolvedValue(downline)
  api.fetchLegCounts.mockResolvedValue({ left: 14, right: 9 })
  api.fetchMyPins.mockResolvedValue([{ id: 'p1', status: 'unused' }])
  api.fetchSponsor.mockResolvedValue(null)

  const view = render(
    <MemoryRouter>
      <Overview />
    </MemoryRouter>,
  )

  // The account card renders synchronously from context; wait for it so every
  // assertion runs against a settled tree.
  await screen.findByText('Your account')
  return view
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.resetAllMocks()
})

describe('member Overview — section order', () => {
  it('puts Earnings first, above the active banner and every card', async () => {
    await renderOverview({ status: 'active' })

    const earnings = sectionOf('Earnings')
    const banner = sectionOf('Your account is active')
    const account = sectionOf('Your account')
    const team = sectionOf('Your team')

    // The point of the whole change.
    expect(comesBefore(earnings, banner)).toBe(true)
    expect(comesBefore(banner, account)).toBe(true)
    expect(comesBefore(account, team)).toBe(true)
  })

  it('shows the balance and this week’s earnings in that first panel', async () => {
    await renderOverview({ status: 'active' })

    const earnings = sectionOf('Earnings')
    expect(earnings).toHaveTextContent('Wallet balance')
    expect(earnings).toHaveTextContent(formatPrice(7400))
    // week_referral 1000 + week_matching 600.
    expect(earnings).toHaveTextContent(formatPrice(1600))
    expect(earnings).toHaveTextContent('2 of 40 pairs matched')
    // And the way through to the detail.
    expect(earnings.querySelector('a[href="/dashboard/wallet"]')).not.toBeNull()
  })

  it('keeps the rest of the page in its established order', async () => {
    await renderOverview({ status: 'active' })

    const order = ['Your account', 'Your team', 'Your referral link', 'E-PIN wallet'].map(
      (heading) => sectionOf(heading),
    )

    for (let i = 0; i < order.length - 1; i += 1) {
      expect(comesBefore(order[i], order[i + 1]), `${i} before ${i + 1}`).toBe(true)
    }
  })

  it('leads with the activation call to action for an inactive member, and no Earnings', async () => {
    await renderOverview({ status: 'inactive' })

    // No earnings panel, and the summary is never even asked for: a zero
    // balance shown to somebody not yet in the tree reads as "you have earned
    // nothing" when the truth is "you have not started".
    expect(screen.queryByText('Earnings')).not.toBeInTheDocument()
    expect(api.fetchWalletSummary).not.toHaveBeenCalled()

    const banner = sectionOf('Your account is not active yet')
    const account = sectionOf('Your account')
    expect(comesBefore(banner, account)).toBe(true)
  })

  it('renders one column on a phone, so the order is the order a member meets', async () => {
    await renderOverview({ status: 'active' })

    // The Earnings panel is OUTSIDE the two-column grid, which is what makes
    // "first" true on a narrow screen as well as a wide one. If it were moved
    // back inside, this grid would contain it and the assertion would fail.
    const grid = sectionOf('Your account').parentElement
    expect(grid.className).toContain('lg:grid-cols-2')
    expect(grid.contains(sectionOf('Earnings'))).toBe(false)
  })
})

/* -------------------------------------------------------------------------- */
/* The referral link's placement picker                                       */
/* -------------------------------------------------------------------------- */

/** `get_downline(null)` shape: the caller at depth 0, then their team. */
const DOWNLINE = [
  {
    member_id: 'm1',
    member_code: 'JEE200001',
    full_name: 'Ananya Sharma',
    depth: 0,
    leg: null,
    placement_parent_id: null,
  },
  {
    member_id: 'm2',
    member_code: 'JEE200002',
    full_name: 'Bharat Rao',
    depth: 1,
    leg: 'left',
    placement_parent_id: 'm1',
  },
  {
    member_id: 'm3',
    member_code: 'JEE200003',
    full_name: 'Chitra Devi',
    depth: 1,
    leg: 'right',
    placement_parent_id: 'm1',
  },
]

/** The read-only input the panel shows the link in. */
function referralLink() {
  return screen.getByLabelText('Your referral link')
}

describe('member Overview — referral placement picker', () => {
  it('shares a sponsor-only link until a placement is chosen', async () => {
    await renderOverview({ status: 'active' })

    expect(referralLink().value).toContain('ref=JEE200001')
    expect(referralLink().value).not.toContain('place=')
    expect(referralLink().value).not.toContain('side=')

    // The downline is only fetched once the picker is opened, so a member who
    // never touches it pays nothing for it.
    expect(api.fetchDownline).not.toHaveBeenCalled()
  })

  it('adds place and side once both are picked', async () => {
    await renderOverview({ status: 'active', downline: DOWNLINE })
    const user = userEvent.setup()

    await user.click(screen.getByRole('button', { name: /place them under a specific member/i }))

    await waitFor(() => {
      expect(api.fetchDownline).toHaveBeenCalled()
    })

    // The whole team is offered, the member themself included — placing
    // somebody directly under yourself on a named side is the common case.
    const placeUnder = await screen.findByLabelText('Place under')
    await waitFor(() => {
      expect(placeUnder.querySelectorAll('option')).toHaveLength(DOWNLINE.length + 1)
    })

    await user.selectOptions(placeUnder, 'JEE200002')

    // A placement with no side yet is not enough: it would pre-fill the
    // Placement ID and leave the required Position blank.
    expect(referralLink().value).not.toContain('place=')

    await user.selectOptions(screen.getByLabelText('Side'), 'left')

    await waitFor(() => {
      expect(referralLink().value).toContain('ref=JEE200001&place=JEE200002&side=left')
    })
  })

  it('labels a slot it can see as taken, and an empty one as free', async () => {
    await renderOverview({ status: 'active', downline: DOWNLINE })
    const user = userEvent.setup()

    await user.click(screen.getByRole('button', { name: /place them under a specific member/i }))
    const placeUnder = await screen.findByLabelText('Place under')
    await waitFor(() => {
      expect(placeUnder.querySelectorAll('option')).toHaveLength(DOWNLINE.length + 1)
    })

    // Under the member themself, both legs are filled by the two depth-1 rows.
    await user.selectOptions(placeUnder, 'JEE200001')
    const side = screen.getByLabelText('Side')
    expect(side).toHaveTextContent('Left — looks taken')
    expect(side).toHaveTextContent('Right — looks taken')

    // Under Bharat, nothing is visible beneath him, so both legs look free.
    // "Looks", not "is": `get_downline` sees only active members and is depth
    // capped, and `validate_placement` is the authority at registration time.
    await user.selectOptions(placeUnder, 'JEE200002')
    expect(side).toHaveTextContent('Left — looks free')
    expect(side).toHaveTextContent('Right — looks free')
  })

  it('does not offer the picker to an inactive member', async () => {
    await renderOverview({ status: 'inactive' })

    expect(
      screen.queryByRole('button', { name: /place them under a specific member/i }),
    ).not.toBeInTheDocument()
    expect(api.fetchDownline).not.toHaveBeenCalled()
  })
})
