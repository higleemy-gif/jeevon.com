/**
 * The application shell — routing, the guards, and the landing page's survival.
 *
 * Mounts the *real* tree from `main.jsx` — `BrowserRouter` -> `AuthProvider` ->
 * `AppRoutes` — against jsdom's own history, so every assertion here is about
 * the composition that actually ships rather than about a rearranged copy of it.
 *
 * The dom project blanks `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY`
 * (see `vitest.config.js`), so `supabase` is null and `isSupabaseConfigured` is
 * false. That is not a limitation here, it is the fixture: a client that cannot
 * restore a session is exactly the "visitor with no established session" that
 * R2.3 and R2.7 are about, and `AuthProvider` commits to `phase: 'ready'` with
 * `session: null` without waiting out its 3-second timer.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { BrowserRouter } from 'react-router'

import AuthProvider from '../../src/components/AuthProvider'
import AppRoutes from '../../src/routes'
import { FALLBACK_PRODUCTS } from '../../src/data/products'
import { REGISTRATION_FIELDS, REQUIRED_FIELDS } from '../../src/lib/validate'

/** Mount the shell at `path`, exactly as `main.jsx` composes it. */
function renderAt(path) {
  window.history.pushState({}, '', path)

  return render(
    <BrowserRouter>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </BrowserRouter>,
  )
}

beforeEach(() => {
  window.history.pushState({}, '', '/')
})

afterEach(() => {
  window.history.pushState({}, '', '/')
})

/* -------------------------------------------------------------------------- */
/* R2.2 — the landing page at "/"                                             */
/* -------------------------------------------------------------------------- */

describe('"/" (R2.2)', () => {
  it('renders the marketing page, not a loading fallback', async () => {
    renderAt('/')

    // The hero, the product grid and the team section: what a marketing
    // visitor came for.
    //
    // The order form USED to be the third assertion here. It was taken off the
    // home page deliberately, so `#order` no longer exists and the page's last
    // section before the footer is `#team`.
    expect(screen.getByRole('banner')).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getAllByRole('article')).toHaveLength(FALLBACK_PRODUCTS.length)
    })
    expect(document.querySelector('#team')).not.toBeNull()
    expect(document.querySelector('#order')).toBeNull()

    // `/` is not lazy, so the shared <Suspense> boundary must never have been
    // reached. A visitor sees the page, never a spinner.
    expect(screen.queryByRole('status', { name: /loading/i })).toBeNull()
    expect(document.querySelector('.animate-spin')).toBeNull()
  })

  it('keeps the four in-page anchor targets resolvable', () => {
    const { container } = renderAt('/')

    // `order` was replaced by `team` when the order form came off the page. The
    // footer's "Place an order" link went with it, so nothing points at `#order`
    // any more — which is the thing worth asserting, because a nav link to a
    // missing id is a click that silently does nothing.
    for (const id of ['products', 'about', 'team', 'contact']) {
      expect(container.querySelector(`#${id}`)).not.toBeNull()
    }

    const hrefs = [...container.querySelectorAll('a[href^="#"]')].map((a) =>
      a.getAttribute('href'),
    )
    expect(hrefs).not.toContain('#order')
  })

  it('leaves the section navigation as plain hash anchors, not <Link>s', () => {
    renderAt('/')

    const links = [...document.querySelectorAll('header nav[aria-label="Main"] a')]
    // Eight links across the two navs: three section anchors plus Sign in, each
    // appearing in both the desktop and mobile navs.
    //
    // It was ten until the Join Now buttons were removed from both navs. Sign in
    // is now the only route link in the header.
    expect(links).toHaveLength(8)

    const hashAnchors = links.filter((link) => link.getAttribute('href')?.startsWith('#'))
    const routeLinks = links.filter((link) => link.getAttribute('href')?.startsWith('/'))

    // The six section anchors must stay plain hash anchors. If these were ever
    // converted to <Link>, React Router would intercept the click, the pathname
    // would be rewritten and R2.2's "scroll within the already mounted page"
    // would break.
    expect(hashAnchors).toHaveLength(6)
    for (const link of hashAnchors) {
      expect(link.getAttribute('href')).toMatch(/^#(products|about|contact)$/)
    }

    // Sign in is a real navigation and is expected to be a route link. /register
    // is still reachable — from the login page, and from a referral link — just
    // not from the header.
    expect(new Set(routeLinks.map((link) => link.getAttribute('href')))).toEqual(
      new Set(['/login']),
    )
  })

  it('scrolls within the mounted page on an anchor click, without unmounting it', async () => {
    const user = userEvent.setup()
    renderAt('/')

    await waitFor(() => {
      expect(screen.getAllByRole('article')).toHaveLength(FALLBACK_PRODUCTS.length)
    })

    // Identity, not just presence: if the router had re-matched and remounted,
    // this would be a different node.
    const mainBefore = document.querySelector('main')
    const teamBefore = document.querySelector('#team')

    await user.click(screen.getByRole('link', { name: 'Products' }))

    expect(window.location.pathname).toBe('/')
    expect(window.location.hash).toBe('#products')
    expect(document.querySelector('main')).toBe(mainBefore)
    expect(document.querySelector('#team')).toBe(teamBefore)

    // Still the landing page, not a re-render into something else.
    expect(screen.getAllByRole('article')).toHaveLength(FALLBACK_PRODUCTS.length)
  })
})

/* -------------------------------------------------------------------------- */
/* R2.1 — the public auth routes                                              */
/* -------------------------------------------------------------------------- */

describe('the public auth routes (R2.1)', () => {
  it('renders the registration form at /register', async () => {
    renderAt('/register')

    expect(
      await screen.findByRole('heading', { name: 'Register as a distributor', level: 1 }),
    ).toBeInTheDocument()

    const form = document.querySelector('form')

    // R14.4: no E-PIN field anywhere, and the page says registration is free.
    expect(form.querySelector('[name="pin_code"]')).toBeNull()
    expect(form.querySelector('[name="epin"]')).toBeNull()
    expect(screen.getByText(/Registering is free/i)).toBeInTheDocument()

    // R14.1: every collected value is present as a named control, and the list
    // IS the form's contract — `REGISTRATION_FIELDS` drives `focusFirstError`,
    // so a field missing from the DOM is a field focus can never reach.
    for (const name of REGISTRATION_FIELDS) {
      expect(form.querySelector(`[name="${name}"]`), `no control named ${name}`).not.toBeNull()
    }

    // The four fields that were REMOVED from the form. The columns still exist
    // and are still nullable — only the form stopped asking — so the assertion
    // is about this page and not about the schema.
    for (const name of ['password', 'mother_name', 'marital_status', 'occupation']) {
      expect(form.querySelector(`[name="${name}"]`), `${name} should be gone`).toBeNull()
    }

    // No OTP field yet: the code step does not exist until the form has been
    // submitted.
    expect(form.querySelector('[name="otp"]')).toBeNull()

    // The Placement ID is present and optional — that is the whole point of it.
    const placement = form.querySelector('[name="placement_code"]')
    expect(placement).not.toBeRequired()
    expect(REQUIRED_FIELDS).not.toContain('placement_code')

    // R14.3: Left and Right, with neither preselected.
    const legs = [...form.querySelectorAll('[name="intended_leg"]')]
    expect(legs).toHaveLength(2)
    expect(legs.every((radio) => radio.type === 'radio')).toBe(true)
    expect(legs.some((radio) => radio.checked)).toBe(false)

    // R14.2: exactly these are required, every other field marked optional.
    // `email` is no longer among them: it is an optional profile field now.
    for (const name of REQUIRED_FIELDS) {
      expect(form.querySelector(`[name="${name}"]`), `${name} is not required`).toBeRequired()
    }
    expect(REQUIRED_FIELDS).not.toContain('email')
    expect(form.querySelector('[name="email"]')).not.toBeRequired()

    // Both declarations are required checkboxes, and neither starts ticked.
    for (const name of ['accept_terms', 'accept_single_id']) {
      const box = form.querySelector(`[name="${name}"]`)
      expect(box.type).toBe('checkbox')
      expect(box.checked).toBe(false)
    }

    // R14.7: nothing entered, so submission is refused.
    expect(screen.getByRole('button', { name: 'Send OTP' })).toBeDisabled()
  })

  it('pre-fills the Sponsor ID from ?ref= and leaves it editable (R2.5)', async () => {
    renderAt('/register?ref=JEE100002')

    const sponsor = await screen.findByRole('textbox', { name: 'Sponsor ID' })
    expect(sponsor).toHaveValue('JEE100002')
    expect(sponsor).not.toBeDisabled()
    expect(sponsor).not.toHaveAttribute('readonly')
  })

  it('ignores a malformed ?ref= and shows no sponsor name (R2.5)', async () => {
    renderAt('/register?ref=NOTACODE')

    const sponsor = await screen.findByRole('textbox', { name: 'Sponsor ID' })
    expect(sponsor).toHaveValue('')
    expect(screen.queryByText(/^Sponsor:/)).toBeNull()
  })

  it('pre-fills all three of ?ref=, &place= and &side= (placement links)', async () => {
    renderAt('/register?ref=JEE100002&place=JEE100457&side=right')

    const sponsor = await screen.findByRole('textbox', { name: 'Sponsor ID' })
    expect(sponsor).toHaveValue('JEE100002')

    // Editable, like the sponsor: a link is a suggestion, and the confinement
    // rule is re-checked server-side by `register_member` regardless.
    const placement = screen.getByRole('textbox', { name: /Placement ID/ })
    expect(placement).toHaveValue('JEE100457')
    expect(placement).not.toBeDisabled()
    expect(placement).not.toHaveAttribute('readonly')

    const right = document.querySelector('[name="intended_leg"][value="right"]')
    expect(right.checked).toBe(true)
  })

  it('drops &place= when the link carries no &side= (placement links)', async () => {
    // Both or neither: a Placement ID with no Position would pre-fill one field
    // and leave a required one blank, which reads as a half-broken form.
    renderAt('/register?ref=JEE100002&place=JEE100457')

    await screen.findByRole('textbox', { name: 'Sponsor ID' })

    expect(screen.getByRole('textbox', { name: /Placement ID/ })).toHaveValue('')
    expect(
      [...document.querySelectorAll('[name="intended_leg"]')].some((radio) => radio.checked),
    ).toBe(false)
  })

  it('renders the phone sign-in form at /login', async () => {
    renderAt('/login')

    expect(
      await screen.findByRole('heading', { name: 'Sign in to Jeevon', level: 1 }),
    ).toBeInTheDocument()

    // The mobile number is the only identity asked for on the first step, and
    // there is no password field to ask for a second one.
    const mobile = document.querySelector('[name="mobile"]')
    expect(mobile).toHaveAttribute('type', 'tel')
    expect(mobile).not.toBeDisabled()
    expect(document.querySelector('[name="password"]')).toBeNull()
    expect(document.querySelector('[name="email"]')).toBeNull()

    // The code field belongs to the second step, which an unsubmitted form has
    // not reached.
    expect(document.querySelector('[name="otp"]')).toBeNull()

    expect(screen.getByRole('button', { name: 'Send me a code' })).toHaveAttribute(
      'type',
      'submit',
    )
  })

  it('no longer serves /forgot-password', async () => {
    renderAt('/forgot-password')

    // Deleted along with the password. The member app's catch-all answers it,
    // which is the absence of a route rather than a redirect to one.
    expect(
      await screen.findByRole('heading', { name: /can.t find that page/i, level: 1 }),
    ).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Reset your password' })).toBeNull()
  })
})

/* -------------------------------------------------------------------------- */
/* R2.3 — the guards, with no session                                         */
/* -------------------------------------------------------------------------- */

describe('the guards with no established session (R2.3)', () => {
  it('redirects /dashboard to /login and retains the path', async () => {
    renderAt('/dashboard')

    await waitFor(() => {
      expect(window.location.pathname).toBe('/login')
    })

    expect(
      await screen.findByRole('heading', { name: 'Sign in to Jeevon', level: 1 }),
    ).toBeInTheDocument()

    // The retained path, rendered so the redirect does not feel arbitrary.
    expect(screen.getByText('/dashboard')).toBeInTheDocument()

    // `replace`, so the back button does not bounce straight back into the guard.
    expect(screen.queryByText(/Coming next/i)).toBeNull()
  })

  it('retains the query string along with the path', async () => {
    renderAt('/dashboard/tree?depth=4')

    await waitFor(() => {
      expect(window.location.pathname).toBe('/login')
    })

    expect(await screen.findByText('/dashboard/tree?depth=4')).toBeInTheDocument()
  })

  it('treats /admin as not found on the member app — the console is a separate origin', async () => {
    renderAt('/admin/members')

    // The member app (the default build, and what tests run as) deliberately
    // mounts no /admin route: the admin console lives on admin.jeevon.shop. So
    // /admin here is a plain "page not found", not a detour through member
    // sign-in and not the privilege panel.
    expect(
      await screen.findByRole('heading', { name: /can’t find that page/i, level: 1 }),
    ).toBeInTheDocument()

    expect(window.location.pathname).toBe('/admin/members')
    expect(screen.queryByText(/Administrator privileges required/i)).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Sign in to Jeevon' })).toBeNull()
  })
})

/* -------------------------------------------------------------------------- */
/* The SPA fallback's catch-all                                               */
/* -------------------------------------------------------------------------- */

describe('the catch-all', () => {
  it('renders "page not found" for a path the route table does not name', async () => {
    renderAt('/this-route-does-not-exist')

    expect(
      await screen.findByRole('heading', { name: /can’t find that page/i, level: 1 }),
    ).toBeInTheDocument()

    // It issues no query and offers the way back.
    const back = screen.getByRole('link', { name: 'Back to Jeevon' })
    expect(back).toHaveAttribute('href', '/')
  })

  it('does not swallow the landing page', async () => {
    renderAt('/')

    await waitFor(() => {
      expect(screen.getAllByRole('article')).toHaveLength(FALLBACK_PRODUCTS.length)
    })
    expect(screen.queryByRole('heading', { name: /can’t find that page/i })).toBeNull()
  })
})

/* -------------------------------------------------------------------------- */
/* R2.6 — no new palette or font                                              */
/* -------------------------------------------------------------------------- */

describe('the new pages reuse the existing tokens (R2.6)', () => {
  it('draws every colour class on the auth pages from the @theme palette', async () => {
    renderAt('/login')
    await screen.findByRole('heading', { name: 'Sign in to Jeevon', level: 1 })

    // The token families in src/index.css. A class naming any other colour
    // family would mean a palette was introduced, which R2.6 forbids.
    const allowed =
      /^(ivory|cream|sand|ink|ink-soft|muted|sage-(50|100|200|300|400|500|600|700|800|900)|blush-(50|100|200|300|400|500)|transparent|current|inherit)(\/\d+)?$/

    const offenders = new Set()

    for (const element of document.querySelectorAll('*')) {
      for (const className of element.classList) {
        const match = /^(?:hover:|focus:|focus-visible:|sm:|md:|disabled:)*(?:bg|text|border|outline|divide|accent|ring)-(.+)$/.exec(
          className,
        )
        if (!match) continue

        const value = match[1]
        // Skip the non-colour utilities that share these prefixes, e.g.
        // `text-sm`, `border-t`, `text-balance`, `bg-no-repeat`,
        // `outline-none`, `outline-offset-2`.
        if (
          /^(xs|sm|base|lg|xl|\dxl|balance|center|left|right|no-repeat|none|offset-\d|\[|t|b|l|r|x|y|\d)/.test(
            value,
          )
        ) {
          continue
        }
        if (!allowed.test(value)) offenders.add(className)
      }
    }

    expect([...offenders]).toEqual([])
  })
})
