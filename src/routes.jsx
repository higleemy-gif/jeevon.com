import { lazy, Suspense } from 'react'
import { Navigate, Route, Routes } from 'react-router'
import App from './App'
import RequireAuth from './components/RequireAuth'
import RequireAdmin from './components/RequireAdmin'
import SessionLoading from './components/SessionLoading'
import NotFound from './components/NotFound'
import { IS_ADMIN_APP } from './config/appRole'

/**
 * The route table.
 *
 * Three rules govern this file, and the first is the one with teeth.
 *
 * **`/` is not lazy and never suspends.** `App` is imported statically, so a
 * marketing visitor downloads the landing page in the initial chunk exactly as
 * they do today and never sees a loading fallback. The `<Suspense>` boundary
 * below wraps `<Routes>` rather than each lazy element — one boundary, not six —
 * and because `App` is not a lazy component it cannot trigger it.
 *
 * **The anchors are left alone.** `Header.jsx` uses plain `<a href="#products">`
 * and must keep doing so. `BrowserRouter` only intercepts `<Link>` and
 * `<NavLink>`, so a plain anchor updates `location.hash` without touching the
 * pathname, `<Routes>` re-matches `/` to the same element, React reconciles the
 * same component instances, and the landing page is never unmounted — which is
 * precisely what R2.2 requires. Converting those anchors to `<Link>` would be
 * the change that breaks it.
 *
 * **No scroll-reset effect lives here.** There is deliberately none at all. If
 * one is ever added for the dashboard it keys on `location.pathname` *alone* —
 * never on `location.hash` and never on `location.key` — because a reset keyed
 * on either would scroll the landing page to the top every time a visitor
 * clicked a nav link, and R2.2 forbids exactly that.
 *
 * `BrowserRouter` also takes no `basename`: the app is served from the domain
 * root and a basename would silently break every absolute path.
 */

/* -------------------------------------------------------------------------- */
/* Code-splitting boundaries                                                  */
/* -------------------------------------------------------------------------- */

/**
 * The `auth` chunk: the three public auth pages plus `lib/validate.js` and the
 * form primitives they share with the landing page.
 *
 * Split because most visitors never sign in, and the registration form is the
 * largest form in the application — twenty-three fields and its own validator.
 * Rollup emits this as one chunk because all three modules are reached only
 * through these three `import()` calls.
 */
const RegisterPage = lazy(() => import('./components/auth/RegisterPage'))
const LoginPage = lazy(() => import('./components/auth/LoginPage'))
const ForgotPasswordPage = lazy(() => import('./components/auth/ForgotPasswordPage'))

/**
 * The member dashboard chunk: the layout and its six screens. Split from the
 * marketing bundle because a visitor who never signs in should never download
 * it, and from the admin chunk because most members are not administrators.
 */
const DashboardLayout = lazy(() => import('./components/member/DashboardLayout'))
const Overview = lazy(() => import('./components/member/Overview'))
const PinWallet = lazy(() => import('./components/member/PinWallet'))
const TreeView = lazy(() => import('./components/member/TreeView'))
const DirectReferrals = lazy(() => import('./components/member/DirectReferrals'))
const Wallet = lazy(() => import('./components/member/Wallet'))
const Profile = lazy(() => import('./components/member/Profile'))

/**
 * The admin chunk: `react-d3-tree` is not in here — it belongs to the member
 * tree — so the admin bundle carries only its own tables and forms.
 */
const AdminLayout = lazy(() => import('./components/admin/AdminLayout'))
const MemberList = lazy(() => import('./components/admin/MemberList'))
const PinStock = lazy(() => import('./components/admin/PinStock'))
const RequestQueue = lazy(() => import('./components/admin/RequestQueue'))
const NetworkTree = lazy(() => import('./components/admin/NetworkTree'))
const IncomeOverview = lazy(() => import('./components/admin/IncomeOverview'))
const Payouts = lazy(() => import('./components/admin/Payouts'))

export default function AppRoutes() {
  return (
    <Suspense fallback={<SessionLoading />}>
      <Routes>
        {IS_ADMIN_APP ? (
          /* ======================= ADMIN APP ========================= */
          /* Served on admin.jeevon.shop. It exposes ONLY the admin console
             and its own sign-in. There is no member dashboard and no
             marketing landing here, so an admin front door is never mixed up
             with a member one. `/` and any unknown path resolve to /admin,
             which sends an unauthenticated visitor to the admin sign-in. */
          <>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/forgot-password" element={<ForgotPasswordPage />} />

            <Route element={<RequireAuth />}>
              <Route element={<RequireAdmin />}>
                <Route path="/admin" element={<AdminLayout />}>
                  <Route index element={<MemberList />} />
                  <Route path="tree" element={<NetworkTree />} />
                  <Route path="pins" element={<PinStock />} />
                  <Route path="requests" element={<RequestQueue />} />
                  <Route path="income" element={<IncomeOverview />} />
                  <Route path="payouts" element={<Payouts />} />
                  <Route path="*" element={<NotFound />} />
                </Route>
              </Route>
            </Route>

            <Route path="*" element={<Navigate to="/admin" replace />} />
          </>
        ) : (
          /* ======================= MEMBER APP ======================== */
          /* Served on jeevon.shop. Marketing landing, the public auth pages
             and the member dashboard. There is deliberately NO /admin route
             here: the admin console lives on its own origin, so visiting
             /admin on the member site is simply "page not found" rather than
             a detour through the member sign-in. */
          <>
            {/* The landing page, unchanged. Not lazy, by design. */}
            <Route path="/" element={<App />} />

            <Route path="/register" element={<RegisterPage />} />
            <Route path="/login" element={<LoginPage />} />
            <Route path="/forgot-password" element={<ForgotPasswordPage />} />

            {/* `RequireAuth` admits an `inactive` member (R2.8) and ejects a
                `blocked` one (R2.9). It also mounts the live-state poll, so the
                poll exists only while a guarded route is on screen. */}
            <Route element={<RequireAuth />}>
              <Route path="/dashboard" element={<DashboardLayout />}>
                <Route index element={<Overview />} />
                <Route path="pins" element={<PinWallet />} />
                <Route path="tree" element={<TreeView />} />
                <Route path="team" element={<DirectReferrals />} />
                <Route path="wallet" element={<Wallet />} />
                <Route path="profile" element={<Profile />} />
                <Route path="*" element={<NotFound />} />
              </Route>
            </Route>

            {/* The SPA fallback's catch-all. */}
            <Route path="*" element={<NotFound />} />
          </>
        )}
      </Routes>
    </Suspense>
  )
}

