import { useState } from 'react'
import { Link, NavLink, Outlet } from 'react-router'
import { useAuth } from '../../hooks/useAuth'
import { BRAND } from '../../config/site'
import AccountMenu from '../account/AccountMenu'
import {
  BankIcon,
  CloseIcon,
  KeyIcon,
  MenuIcon,
  TicketIcon,
  TreeIcon,
  UsersIcon,
  WalletIcon,
} from '../icons'

/**
 * The administrator console shell.
 *
 * Unlike the member layout this one fetches nothing: an administrator is not
 * necessarily a member, so there is no "my row" to read, and every admin screen
 * fetches the slice of the whole system it needs. The layout is chrome and
 * navigation, and the privilege check that admits anyone here at all already
 * happened in `RequireAdmin` one level up.
 *
 * It is visually distinct from the member dashboard on purpose — a darker ink
 * header rather than ivory — because an administrator who also has a member
 * account needs to know at a glance which hat they have on. Acting on the wrong
 * one is how a member gets blocked by somebody who meant to block a different
 * member.
 */
const NAV = [
  { to: '/admin', label: 'Members', icon: UsersIcon, end: true },
  { to: '/admin/tree', label: 'Network tree', icon: TreeIcon },
  { to: '/admin/pins', label: 'E-PIN stock', icon: TicketIcon },
  { to: '/admin/requests', label: 'PIN requests', icon: TicketIcon },
  { to: '/admin/income', label: 'Income', icon: WalletIcon },
  { to: '/admin/payouts', label: 'Payouts', icon: BankIcon },
]

function navClasses({ isActive }) {
  return `flex items-center gap-3 rounded-2xl px-4 py-3 text-sm font-medium transition-colors duration-200 ${
    isActive ? 'bg-sage-600 text-ivory shadow-soft' : 'text-ink-soft hover:bg-cream hover:text-ink'
  }`
}

/** The administrator's account menu: change password, then sign out. */
const ADMIN_MENU_SECTIONS = Object.freeze([
  [{ key: 'password', label: 'Change password', icon: KeyIcon, action: 'change-password' }],
])

export default function AdminLayout() {
  const { user, signOut } = useAuth()
  const [menuOpen, setMenuOpen] = useState(false)

  // An administrator has no `members` row, so the name, if any, comes from the
  // auth user's metadata. Without one the menu shows the email address.
  const metadata = user?.user_metadata ?? {}
  const adminName = metadata.full_name || metadata.name || null

  return (
    <div className="min-h-screen bg-cream/40">
      <header className="sticky top-0 z-40 border-b border-ink/10 bg-ink">
        <div className="container-page flex h-20 items-center justify-between gap-4">
          <div className="flex items-center gap-4">
            <Link to="/" className="flex shrink-0 items-center rounded-sm hover:opacity-80">
              <img
                src="/logo.png"
                alt={BRAND.name}
                width="461"
                height="320"
                className="h-11 w-auto brightness-0 invert sm:h-12"
              />
            </Link>
            <span className="rounded-full border border-ivory/25 px-3 py-1 text-xs font-semibold tracking-[0.12em] text-ivory/90 uppercase">
              Admin console
            </span>
          </div>

          <div className="flex items-center gap-2 sm:gap-3">
            <button
              type="button"
              onClick={() => setMenuOpen((open) => !open)}
              aria-expanded={menuOpen}
              aria-controls="admin-nav"
              aria-label={menuOpen ? 'Close menu' : 'Open menu'}
              className="grid size-11 place-items-center rounded-full text-ivory transition-colors hover:bg-ivory/10 lg:hidden"
            >
              {menuOpen ? <CloseIcon className="size-6" /> : <MenuIcon className="size-6" />}
            </button>

            <AccountMenu
              name={adminName}
              email={user?.email ?? null}
              roleLabel="Administrator"
              sections={ADMIN_MENU_SECTIONS}
              tone="dark"
              onSignOut={() => signOut()}
            />
          </div>
        </div>
      </header>

      <div className="container-page flex flex-col gap-8 py-8 lg:flex-row lg:gap-10">
        <nav
          id="admin-nav"
          aria-label="Admin"
          className={`${menuOpen ? 'block' : 'hidden'} lg:block lg:w-56 lg:shrink-0`}
        >
          <div className="flex flex-col gap-1 rounded-[1.75rem] border border-sand/80 bg-ivory p-3 shadow-soft lg:sticky lg:top-28">
            {NAV.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                onClick={() => setMenuOpen(false)}
                className={navClasses}
              >
                <item.icon className="size-5 shrink-0" />
                {item.label}
              </NavLink>
            ))}
          </div>
        </nav>

        <main className="min-w-0 flex-1">
          <Outlet />
        </main>
      </div>
    </div>
  )
}
