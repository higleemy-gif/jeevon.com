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
import { REQUIRED_FIELDS } from '../../src/lib/validate'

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

    // The hero, the product grid and the team section: the three things a
    // marketing visitor came for. The order form used to be the third — it was
    // taken off the home page, and `#team` is what took its place.
    expect(screen.getByRole('banner')).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getAllByRole('article')).toHaveLength(FALLBACK_PRODUCTS.length)
    })
    expect(document.querySelector('#team')).not.toBeNull()

    // `/` is not lazy, so the shared <Suspense> boundary must never have been
    // reached. A visitor sees the page, never a spinner.
    expect(screen.queryByRole('status', { name: /loading/i })).toBeNull()
    expect(document.querySelector('.animate-spin')).toBeNull()
  })

  it('keeps the four in-page anchor targets resolvable', () => {
    const { container } = renderAt('/')

    for (const id of ['products', 'about', 'team', 'contact']) {
      expect(container.querySelector(`#${id}`)).not.toBeNull()
    }
  })

  it('leaves the section navigation as plain hash anchors, not <Link>s', () => {
    renderAt('/')

    const links = [...document.querySelectorAll('header nav[aria-label="Main"] a')]
    // Eight links across the two navs: three section anchors plus Sign in, each
    // appearing in both the desktop and mobile navs. There is no "Join Now" in
    // the header any more.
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

    // Sign in (/login), on the other hand, is a real navigation and is expected
    // to be a route link.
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

    // Every value the v2 form collects is present as a named control.
    for (const name of [
      'sponsor_code',
      'placement_code',
      'intended_leg',
      'full_name',
      'father_name',
      'gender',
      'dob',
      'mobile',
      'email',
      'address',
      'city',
      'state',
      'pincode',
      'pan',
      'bank_name',
      'bank_account_holder',
      'bank_account',
      'bank_account_confirm',
      'bank_ifsc',
      'nominee_name',
      'nominee_relation',
      'nominee_dob',
      'password',
      'password_confirm',
      'declaration_terms',
      'declaration_sponsor',
    ]) {
      expect(form.querySelector(`[name="${name}"]`), `no control named ${name}`).not.toBeNull()
    }

    // The three the v2 form stopped asking for. The COLUMNS and
    // `register_member` still handle them, so this is about the form's scope
    // rather than the schema's — which is why it is asserted rather than simply
    // left out of the list above.
    for (const name of ['mother_name', 'marital_status', 'occupation']) {
      expect(form.querySelector(`[name="${name}"]`), `${name} should be gone`).toBeNull()
    }

    // Left and Right, with neither preselected.
    const legs = [...form.querySelectorAll('[name="intended_leg"]')]
    expect(legs).toHaveLength(2)
    expect(legs.every((radio) => radio.type === 'radio')).toBe(true)
    expect(legs.some((radio) => radio.checked)).toBe(false)

    // Every required field is marked required; everything else is optional.
    for (const name of REQUIRED_FIELDS) {
      expect(form.querySelector(`[name="${name}"]`), `${name} must be required`).toBeRequired()
    }

    // The Placement ID is deliberately NOT required: blank means "under my
    // sponsor", which is the common case and the database's own default.
    expect(form.querySelector('[name="placement_code"]')).not.toBeRequired()

    // R14.7: nothing entered, so submission is refused.
    expect(screen.getByRole('button', { name: 'Register free' })).toBeDisabled()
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
    expect(screen.queryByText(/Joining under/i)).toBeNull()
  })

  it('renders the sign-in form at /login', async () => {
    renderAt('/login')

    expect(
      await screen.findByRole('heading', { name: 'Sign in to Jeevon', level: 1 }),
    ).toBeInTheDocument()
    // ONE field for either identifier. `type="text"` and not `type="email"`,
    // because a browser refuses to submit `JEE100042` from an email input and
    // shows its own validation bubble the member cannot read their way out of.
    const identifier = screen.getByRole('textbox', { name: 'Member ID or email' })
    expect(identifier).toHaveAttribute('name', 'identifier')
    expect(identifier).toHaveAttribute('type', 'text')

    // And the old email-only field is gone, so nothing is still posting to it.
    expect(document.querySelector('[name="email"]')).toBeNull()

    expect(document.querySelector('[name="password"]')).toHaveAttribute('type', 'password')
    expect(screen.getByRole('button', { name: 'Sign in' })).toHaveAttribute('type', 'submit')
  })

  it('renders the reset request at /forgot-password', async () => {
    renderAt('/forgot-password')

    expect(
      await screen.findByRole('heading', { name: 'Reset your password', level: 1 }),
    ).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Email address' })).toBeInTheDocument()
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
