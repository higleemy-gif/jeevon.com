import { createContext, useCallback, useContext, useMemo, useState } from 'react'
import { Link, NavLink, Outlet } from 'react-router'
import { useAuth } from '../../hooks/useAuth'
import { useQuery } from '../../hooks/useQuery'
import { fetchMyMember } from '../../lib/api'
import { BRAND } from '../../config/site'
import {
  CloseIcon,
  LockIcon,
  MenuIcon,
  TicketIcon,
  TreeIcon,
  UserIcon,
  UsersIcon,
  WalletIcon,
} from '../icons'
import { Button, QueryState } from '../ui/Panel'

/**
 * The shell every member screen renders inside.
 *
 * It owns one thing beyond layout: the member's own `members` row, read once
 * here and handed down through context. Every child needs some of it — the
 * Member ID, the status, the leg, the profile fields — and five screens each
 * issuing their own identical select would be five round trips for one answer
 * that cannot differ between them.
 *
 * Note which state does *not* live here. `status` is also on the auth context,
 * put there by `session_state()` and refreshed every thirty seconds, and that is
 * the copy the guards and the activation gate read. The row fetched here is for
 * *display*; when the two could disagree — right after an activation — the
 * answer is to refresh both, which is what `reloadMember` below does.
 */

const MemberContext = createContext(null)

/**
 * The member row, plus a way to re-read it.
 *
 * Throws rather than returning null when called outside the layout, because the
 * alternative is a screen that renders `undefined.member_code` three lines later
 * with no clue where the problem started.
 */
export function useMember() {
  const value = useContext(MemberContext)
  if (!value) {
    throw new Error('useMember must be used inside the member DashboardLayout')
  }
  return value
}

/* -------------------------------------------------------------------------- */
/* Navigation                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * The member navigation.
 *
 * `end` on the overview entry only. Without it, `/dashboard` would match as a
 * prefix of every child path and the overview tab would be highlighted on all
 * six screens at once — the single most common `NavLink` mistake, and an
 * invisible one until you look at the nav while on a subpage.
 */
const NAV = [
  { to: '/dashboard', label: 'Overview', icon: UserIcon, end: true },
  { to: '/dashboard/pins', label: 'PIN wallet', icon: TicketIcon },
  { to: '/dashboard/tree', label: 'My tree', icon: TreeIcon },
  { to: '/dashboard/team', label: 'My team', icon: UsersIcon },
  { to: '/dashboard/wallet', label: 'Earnings', icon: WalletIcon },
  { to: '/dashboard/profile', label: 'Profile', icon: UserIcon },
]

function navClasses({ isActive }) {
  return `flex items-center gap-3 rounded-2xl px-4 py-3 text-sm font-medium transition-colors duration-200 ${
    isActive
      ? 'bg-sage-600 text-ivory shadow-soft'
      : 'text-ink-soft hover:bg-cream hover:text-ink'
  }`
}

/* -------------------------------------------------------------------------- */
/* The layout                                                                 */
/* -------------------------------------------------------------------------- */

export default function DashboardLayout() {
  const { user, member: liveMember, signOut, refresh } = useAuth()
  const [menuOpen, setMenuOpen] = useState(false)

  const authUserId = user?.id ?? null

  const read = useCallback(() => fetchMyMember(authUserId), [authUserId])
  const { data: row, error, loading, reload } = useQuery(read, { enabled: Boolean(authUserId) })

  /**
   * Re-read both copies of the member's state.
   *
   * Called after activation. Both halves matter: `reload` refreshes the row this
   * layout displays, and `refresh` refreshes the `status` on the auth context
   * that the PIN wallet's gate and the tree's lock both read. Refreshing one and
   * not the other is how a member ends up active on the overview and still
   * locked out of their tree.
   */
  const reloadMember = useCallback(async () => {
    await Promise.all([reload(), refresh()])
  }, [reload, refresh])

  // The live status wins over the fetched row's copy, because it is the one that
  // is thirty seconds fresh at worst and it is what the guards act on.
  const status = liveMember?.status ?? row?.status ?? 'inactive'

  const context = useMemo(
    () => ({ member: row, status, reloadMember, loading }),
    [row, status, reloadMember, loading],
  )

  return (
    <div className="min-h-screen bg-cream/40">
      {/* ---- Top bar ------------------------------------------------- */}
      <header className="sticky top-0 z-40 border-b border-sand/70 bg-ivory/90 backdrop-blur-md">
        <div className="container-page flex h-20 items-center justify-between gap-4">
          <Link to="/" className="flex shrink-0 items-center rounded-sm hover:opacity-80">
            <img
              src="/logo.png"
              alt={BRAND.name}
              width="461"
              height="320"
              className="h-12 w-auto mix-blend-multiply sm:h-14"
            />
          </Link>

          <div className="flex items-center gap-3">
            {/* The Member ID, visible on every screen. R19.2 asks for it on the
                overview; putting it in the chrome means a member reading it out
                over the phone does not have to navigate to find it. */}
            {row?.member_code && (
              <span className="hidden rounded-full border border-sand bg-cream px-4 py-2 font-mono text-sm font-semibold text-ink sm:inline">
                {row.member_code}
              </span>
            )}

            <Button variant="secondary" size="sm" onClick={() => signOut()}>
              Sign out
            </Button>

            <button
              type="button"
              onClick={() => setMenuOpen((open) => !open)}
              aria-expanded={menuOpen}
              aria-controls="member-nav"
              aria-label={menuOpen ? 'Close menu' : 'Open menu'}
              className="grid size-11 place-items-center rounded-full text-ink transition-colors hover:bg-cream lg:hidden"
            >
              {menuOpen ? <CloseIcon className="size-6" /> : <MenuIcon className="size-6" />}
            </button>
          </div>
        </div>
      </header>

      <div className="container-page flex flex-col gap-8 py-8 lg:flex-row lg:gap-10">
        {/* ---- Sidebar ----------------------------------------------- */}
        <nav
          id="member-nav"
          aria-label="Dashboard"
          className={`${menuOpen ? 'block' : 'hidden'} lg:block lg:w-60 lg:shrink-0`}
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
                {/* The tree is the one area genuinely unavailable before
                    activation, so it says so in the nav rather than only after
                    a member has clicked it and been turned away. */}
                {item.to === '/dashboard/tree' && status !== 'active' && (
                  <LockIcon className="ml-auto size-4 shrink-0 opacity-60" />
                )}
              </NavLink>
            ))}
          </div>
        </nav>

        {/* ---- The screen -------------------------------------------- */}
        <main className="min-w-0 flex-1">
          <QueryState loading={loading} error={error} onRetry={reload} rows={4}>
            <MemberContext.Provider value={context}>
              <Outlet />
            </MemberContext.Provider>
          </QueryState>
        </main>
      </div>
    </div>
  )
}
