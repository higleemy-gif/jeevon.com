/**
 * The account (avatar) menu in the member dashboard and admin console headers.
 *
 * Mounted through the real layouts rather than on its own, so these tests also
 * pin the wiring: the initials come from the member row's `full_name`, the
 * Member ID and status come from the same place the rest of the dashboard
 * reads them, and the old Member ID pill and plain "Sign out" button are gone.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'

import { buildReferralLink } from '../../src/lib/referral'
import { initialsOf, firstNameOf } from '../../src/lib/names'

vi.mock('../../src/lib/api', () => ({
  fetchMyMember: vi.fn(),
}))

// One object for the whole file, mutated per test. `useQuery` lists `signOut`
// as a dependency, so a fresh object per render would refetch forever.
const auth = {
  user: { id: 'u1', email: 'rakesh@example.test', user_metadata: {} },
  member: { memberCode: 'JEE100002', status: 'active', kycStatus: 'pending' },
  signOut: vi.fn(),
  refresh: vi.fn(),
}
vi.mock('../../src/hooks/useAuth', () => {
  const noop = () => false
  return { useAuth: () => auth, useOnJvError: () => noop, default: () => auth }
})

const updateUser = vi.fn()
vi.mock('../../src/lib/supabase', () => ({
  supabase: { auth: { updateUser: (...args) => updateUser(...args) } },
  isSupabaseConfigured: true,
}))

const api = await import('../../src/lib/api')
const { default: DashboardLayout } = await import('../../src/components/member/DashboardLayout')
const { default: AdminLayout } = await import('../../src/components/admin/AdminLayout')

const MEMBER = {
  id: 'm2',
  member_code: 'JEE100002',
  full_name: 'Rakesh Kumar Mohapatra',
  email: 'rakesh@example.test',
  status: 'active',
}

/** Prints where the router is, so navigation is observable. */
function Where({ label }) {
  const location = useLocation()
  return (
    <p data-testid="where">
      {label} {location.pathname}
      {location.hash}
    </p>
  )
}

function renderDashboard({ member = MEMBER, status = 'active' } = {}) {
  auth.user = { id: 'u1', email: member?.email ?? null, user_metadata: {} }
  auth.member = { memberCode: member?.member_code ?? null, status, kycStatus: 'pending' }
  api.fetchMyMember.mockResolvedValue(member ? { ...member, status } : null)

  return render(
    <MemoryRouter initialEntries={['/dashboard']}>
      <Routes>
        <Route path="/dashboard" element={<DashboardLayout />}>
          <Route index element={<Where label="Overview" />} />
          <Route path="profile" element={<Where label="Profile" />} />
          <Route path="wallet" element={<Where label="Wallet" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  )
}

function renderAdmin(user) {
  auth.user = user
  auth.member = null

  return render(
    <MemoryRouter initialEntries={['/admin']}>
      <Routes>
        <Route path="/admin" element={<AdminLayout />}>
          <Route index element={<Where label="Members" />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  )
}

const trigger = () => screen.getByRole('button', { name: 'Account menu' })
const menu = () => screen.queryByRole('menu', { name: 'Account menu' })
const item = (name) => screen.getByRole('menuitem', { name })

/** Render, and wait until the member row has filled the avatar. */
async function renderLoadedDashboard(options) {
  const view = renderDashboard(options)
  await waitFor(() => expect(trigger()).toHaveTextContent('RM'))
  return view
}

beforeEach(() => {
  vi.clearAllMocks()
  auth.signOut.mockResolvedValue(undefined)
  updateUser.mockResolvedValue({ data: {}, error: null })
})

afterEach(() => {
  vi.useRealTimers()
})

/* -------------------------------------------------------------------------- */

describe('name helpers', () => {
  it('takes the first and last initials, and the first name', () => {
    expect(initialsOf('Rakesh Mahapatra')).toBe('RM')
    expect(initialsOf('Rakesh Kumar Mohapatra')).toBe('RM')
    expect(initialsOf('  rakesh  ')).toBe('R')
    expect(initialsOf('')).toBeNull()
    expect(initialsOf(null)).toBeNull()
    expect(firstNameOf('Rakesh Kumar Mohapatra')).toBe('Rakesh')
    expect(firstNameOf(undefined)).toBeNull()
  })
})

describe('the trigger', () => {
  it('shows the member’s initials and first name, and replaces the pill and Sign out button', async () => {
    await renderLoadedDashboard()

    const button = trigger()
    expect(button.tagName).toBe('BUTTON')
    expect(button).toHaveAttribute('aria-haspopup', 'menu')
    expect(button).toHaveAttribute('aria-expanded', 'false')
    expect(button.querySelector('[data-avatar]')).toHaveTextContent(/^RM$/)
    expect(button).toHaveTextContent('Rakesh')

    // The old header controls are gone.
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull()
    const header = screen.getByRole('banner')
    expect(within(header).queryByText('JEE100002')).toBeNull()
  })

  it('falls back to a person icon when there is no name', async () => {
    renderDashboard({ member: { ...MEMBER, full_name: null } })
    await waitFor(() => expect(api.fetchMyMember).toHaveBeenCalled())

    const avatar = trigger().querySelector('[data-avatar]')
    expect(avatar.querySelector('svg')).not.toBeNull()
    expect(avatar).toHaveTextContent('')
  })
})

describe('opening and closing', () => {
  it('opens on click with focus on the first entry, and closes on a second click', async () => {
    const user = userEvent.setup()
    await renderLoadedDashboard()

    await user.click(trigger())
    expect(menu()).toBeInTheDocument()
    expect(trigger()).toHaveAttribute('aria-expanded', 'true')
    expect(item('My profile')).toHaveFocus()

    await user.click(trigger())
    expect(menu()).toBeNull()
    expect(trigger()).toHaveAttribute('aria-expanded', 'false')
  })

  it('closes on a click outside', async () => {
    const user = userEvent.setup()
    await renderLoadedDashboard()

    await user.click(trigger())
    expect(menu()).toBeInTheDocument()

    await user.click(document.body)
    expect(menu()).toBeNull()
  })

  it('closes on Escape and returns focus to the avatar button', async () => {
    const user = userEvent.setup()
    await renderLoadedDashboard()

    await user.click(trigger())
    expect(menu()).toBeInTheDocument()

    await user.keyboard('{Escape}')
    expect(menu()).toBeNull()
    expect(trigger()).toHaveFocus()
  })

  it('closes after choosing an entry and returns focus to the avatar button', async () => {
    const user = userEvent.setup()
    await renderLoadedDashboard()

    await user.click(trigger())
    await user.click(item('My profile'))

    expect(menu()).toBeNull()
    expect(screen.getByTestId('where')).toHaveTextContent('Profile /dashboard/profile')
    expect(trigger()).toHaveFocus()
  })
})

describe('the header block', () => {
  it('shows the full name and Member ID, and copies the ID with "Copied" for two seconds', async () => {
    const user = userEvent.setup()
    await renderLoadedDashboard()

    await user.click(trigger())
    const panel = menu().parentElement
    expect(within(panel).getByText('Rakesh Kumar Mohapatra')).toBeInTheDocument()
    expect(within(panel).getByText('JEE100002')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Copy Member ID' }))

    await expect(navigator.clipboard.readText()).resolves.toBe('JEE100002')
    expect(within(panel).getByText('Copied')).toBeInTheDocument()
    // Copying the ID is not "choosing an entry": the menu stays open.
    expect(menu()).toBeInTheDocument()

    await waitFor(() => expect(within(panel).queryByText('Copied')).toBeNull(), {
      timeout: 3000,
    })
  })

  it.each([
    ['active', 'Active'],
    ['inactive', 'Pending activation'],
    ['blocked', 'Blocked'],
  ])('shows the %s status as "%s"', async (status, text) => {
    const user = userEvent.setup()
    await renderLoadedDashboard({ status })

    await user.click(trigger())
    const pill = menu().parentElement.querySelector('[data-status]')
    expect(pill).toHaveAttribute('data-status', status)
    expect(pill).toHaveTextContent(text)
  })
})

describe('the entries', () => {
  it('lists the entries in order, grouped by separators', async () => {
    const user = userEvent.setup()
    await renderLoadedDashboard()

    await user.click(trigger())
    const names = within(menu())
      .getAllByRole('menuitem')
      .map((entry) => entry.textContent)
    expect(names).toEqual([
      'My profile',
      'Wallet',
      'Copy referral link',
      'Bank & KYC details',
      'Change password',
      'Help & support',
      'Sign out',
    ])
    expect(within(menu()).getAllByRole('separator')).toHaveLength(2)
  })

  it('copies the same referral link as the Overview panel and says "Link copied"', async () => {
    const user = userEvent.setup()
    await renderLoadedDashboard()

    await user.click(trigger())
    await user.click(item('Copy referral link'))

    await expect(navigator.clipboard.readText()).resolves.toBe(buildReferralLink('JEE100002'))
    expect(await screen.findByText('Link copied')).toBeInTheDocument()
    expect(menu()).toBeNull()
  })

  it('takes Bank & KYC details to the bank section of the profile', async () => {
    const user = userEvent.setup()
    await renderLoadedDashboard()

    await user.click(trigger())
    await user.click(item('Bank & KYC details'))

    expect(screen.getByTestId('where')).toHaveTextContent('Profile /dashboard/profile#bank-details')
  })

  it('opens WhatsApp with the Jeevon support number for Help & support', async () => {
    const user = userEvent.setup()
    await renderLoadedDashboard()

    await user.click(trigger())
    const help = item('Help & support')
    expect(help).toHaveAttribute('href', expect.stringMatching(/^https:\/\/wa\.me\/918144247345\?text=/))
    expect(help).toHaveAttribute('target', '_blank')
    expect(help).toHaveAttribute('rel', expect.stringContaining('noopener'))
  })

  it('changes the password through supabase.auth.updateUser without asking for the old one', async () => {
    const user = userEvent.setup()
    await renderLoadedDashboard()

    await user.click(trigger())
    await user.click(item('Change password'))

    const dialog = screen.getByRole('dialog', { name: 'Change password' })
    const fresh = within(dialog).getByLabelText(/^New password/)
    const again = within(dialog).getByLabelText(/^Confirm new password/)
    expect(fresh).toHaveFocus()

    await user.type(fresh, 'short')
    await user.type(again, 'different')
    await user.click(within(dialog).getByRole('button', { name: 'Save password' }))
    expect(updateUser).not.toHaveBeenCalled()
    expect(within(dialog).getByText(/at least 8 characters/)).toBeInTheDocument()

    await user.clear(fresh)
    await user.clear(again)
    await user.type(fresh, 'correct-horse-9')
    await user.type(again, 'correct-horse-9')
    await user.click(within(dialog).getByRole('button', { name: 'Save password' }))

    expect(updateUser).toHaveBeenCalledWith({ password: 'correct-horse-9' })
    expect(await within(dialog).findByText('Your password has been changed.')).toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: 'Done' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(trigger()).toHaveFocus()
  })
})

describe('signing out', () => {
  it('asks first; Cancel keeps the session and returns focus to the avatar', async () => {
    const user = userEvent.setup()
    await renderLoadedDashboard()

    await user.click(trigger())
    await user.click(item('Sign out'))

    const confirm = screen.getByRole('alertdialog', { name: 'Sign out of Jeevon?' })
    const cancel = within(confirm).getByRole('button', { name: 'Cancel' })
    expect(cancel).toHaveFocus()

    await user.click(cancel)
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(auth.signOut).not.toHaveBeenCalled()
    expect(trigger()).toHaveFocus()
  })

  it('calls the existing sign-out once confirmed', async () => {
    const user = userEvent.setup()
    await renderLoadedDashboard()

    await user.click(trigger())
    await user.click(item('Sign out'))

    const confirm = screen.getByRole('alertdialog', { name: 'Sign out of Jeevon?' })
    await user.click(within(confirm).getByRole('button', { name: 'Sign out' }))

    expect(auth.signOut).toHaveBeenCalledTimes(1)
  })

  it('closes the confirm on Escape without signing out', async () => {
    const user = userEvent.setup()
    await renderLoadedDashboard()

    await user.click(trigger())
    await user.click(item('Sign out'))
    await user.keyboard('{Escape}')

    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(auth.signOut).not.toHaveBeenCalled()
  })
})

describe('keyboard', () => {
  it('opens with ArrowDown and moves with ArrowUp/ArrowDown, Home and End', async () => {
    const user = userEvent.setup()
    await renderLoadedDashboard()

    trigger().focus()
    await user.keyboard('{ArrowDown}')
    expect(menu()).toBeInTheDocument()
    expect(item('My profile')).toHaveFocus()

    await user.keyboard('{ArrowDown}')
    expect(item('Wallet')).toHaveFocus()

    await user.keyboard('{ArrowUp}')
    expect(item('My profile')).toHaveFocus()

    await user.keyboard('{End}')
    expect(item('Sign out')).toHaveFocus()

    // Wraps from the last entry to the top of the panel: the Copy Member ID
    // button, which is how a keyboard user reaches it.
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('button', { name: 'Copy Member ID' })).toHaveFocus()

    await user.keyboard('{Home}')
    await user.keyboard('{ArrowDown}')
    expect(item('My profile')).toHaveFocus()
  })

  it('opens at the last entry with ArrowUp', async () => {
    const user = userEvent.setup()
    await renderLoadedDashboard()

    trigger().focus()
    await user.keyboard('{ArrowUp}')
    expect(item('Sign out')).toHaveFocus()
  })

  it('selects with Enter, closing the menu and returning focus', async () => {
    const user = userEvent.setup()
    await renderLoadedDashboard()

    trigger().focus()
    await user.keyboard('{Enter}')
    expect(item('My profile')).toHaveFocus()

    await user.keyboard('{ArrowDown}')
    await user.keyboard('{Enter}')

    expect(menu()).toBeNull()
    expect(screen.getByTestId('where')).toHaveTextContent('Wallet /dashboard/wallet')
    expect(trigger()).toHaveFocus()
  })

  it('leaves the menu on Tab', async () => {
    const user = userEvent.setup()
    await renderLoadedDashboard()

    await user.click(trigger())
    expect(item('My profile')).toHaveFocus()

    await user.tab()
    expect(menu()).toBeNull()
    expect(document.activeElement?.getAttribute('role')).not.toBe('menuitem')
  })
})

describe('small screens', () => {
  it('is a bottom sheet with 48px rows below 640px, and a 280px dropdown above', async () => {
    const user = userEvent.setup()
    await renderLoadedDashboard()

    await user.click(trigger())
    const panel = menu().parentElement

    // Rendered into <body>, not inside the header, whose backdrop-filter would
    // otherwise pin a `fixed` sheet to the header.
    expect(screen.getByRole('banner').contains(panel)).toBe(false)
    expect(panel).toHaveClass('fixed', 'bottom-0', 'left-0', 'right-0', 'sm:w-[280px]')
    for (const entry of within(menu()).getAllByRole('menuitem')) {
      expect(entry).toHaveClass('min-h-12')
    }
  })
})

describe('the admin console', () => {
  it('shows the email, the Administrator label, Change password and Sign out only', async () => {
    const user = userEvent.setup()
    renderAdmin({ id: 'a1', email: 'owner@jeevon.test', user_metadata: {} })

    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull()

    // No name: the generic person icon.
    expect(trigger().querySelector('[data-avatar] svg')).not.toBeNull()

    await user.click(trigger())
    const panel = menu().parentElement
    expect(within(panel).getByText('owner@jeevon.test')).toBeInTheDocument()
    expect(within(panel).getByText('Administrator')).toBeInTheDocument()
    expect(within(menu()).getAllByRole('menuitem').map((entry) => entry.textContent)).toEqual([
      'Change password',
      'Sign out',
    ])
  })

  it('uses the admin’s name when the auth user carries one', async () => {
    const user = userEvent.setup()
    renderAdmin({
      id: 'a1',
      email: 'owner@jeevon.test',
      user_metadata: { full_name: 'Rajesh Bidika' },
    })

    expect(trigger().querySelector('[data-avatar]')).toHaveTextContent(/^RB$/)

    await user.click(trigger())
    const panel = menu().parentElement
    expect(within(panel).getByText('Rajesh Bidika')).toBeInTheDocument()
    expect(within(panel).getByText('owner@jeevon.test')).toBeInTheDocument()

    await user.click(item('Sign out'))
    const confirm = screen.getByRole('alertdialog', { name: 'Sign out of Jeevon?' })
    await user.click(within(confirm).getByRole('button', { name: 'Sign out' }))
    expect(auth.signOut).toHaveBeenCalledTimes(1)
  })
})
