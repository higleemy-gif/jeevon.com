/**
 * Landing-page baseline guard — Requirement 2.2.
 *
 * R2.2 freezes the marketing landing page: the rendered output and behaviour of
 * `/` must not drift without somebody deciding that it should. The snapshot
 * alone is a poor guard — a 2,000-line diff tells you something changed, not
 * what broke — so the named assertions below pin the parts that matter, and the
 * snapshot catches everything else.
 *
 * ── WHAT THIS FILE USED TO ASSERT, AND WHY IT DOES NOT ANY MORE ─────────────
 *
 * Most of this file was about the product ORDER FORM: its six controls, its
 * label associations, its inline errors, its focus-first-error behaviour, and
 * the product-card -> dropdown wiring. That form was deliberately taken off the
 * home page, so `#order` no longer exists and none of those assertions had
 * anything left to describe.
 *
 * `OrderForm.jsx` is still on disk and still correct; it is simply not mounted.
 * If it is ever put back, the deleted assertions are in this file's git history
 * and should come back with it. The accessibility wiring they protected now
 * lives in `src/components/form/` and is exercised by the registration form
 * instead, which is a much larger consumer of it.
 *
 * The three "Join Now" calls to action were removed in the same pass, so the
 * header's only route link is now Sign in.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'

import App from '../../src/App'
import { FALLBACK_PRODUCTS } from '../../src/data/products'
import { isSupabaseConfigured } from '../../src/lib/supabase'

/* -------------------------------------------------------------------------- */
/* What state is being captured, and why                                      */
/* -------------------------------------------------------------------------- */

// The catalogue and the price each card shows. Pinned as literals here: if a
// price or the currency formatting changes, that is a real landing-page change
// and this test should be the thing that says so.
const CATALOGUE = [
  { name: 'Raymond Suits', price: '₹4,500' },
  { name: 'Family Grocery Kit', price: '₹7,500' },
]

// The four in-page anchor targets. `order` was replaced by `team` when the order
// form came off the page and the team section went on.
const ANCHOR_IDS = ['products', 'about', 'team', 'contact']

// The people on the team section, in display order, with their titles.
const TEAM = [
  { name: 'Rajesh Bidika', role: 'CEO' },
  { name: 'Lingaraj Sikha', role: 'Management Head' },
  { name: 'Gopala Bibhor', role: 'Operation Head' },
  { name: 'Naik Takri', role: 'Advisor' },
]

/**
 * Mount the landing page and wait for the catalogue to settle.
 *
 * `useProducts` starts at `loading: true`, which renders skeleton cards and
 * no products. The state worth freezing is the settled one a visitor actually
 * reads, so every test here waits for the first real product card before
 * asserting anything.
 */
async function renderLandingPage() {
  // `App` contains `<Link>`s (the header's Sign in), so it must mount inside a
  // router. `MemoryRouter` keeps the test hermetic — no history, no URL — while
  // giving those links their context.
  const view = render(
    <MemoryRouter>
      <App />
    </MemoryRouter>,
  )

  await waitFor(() => {
    expect(screen.getAllByRole('article')).toHaveLength(FALLBACK_PRODUCTS.length)
  })

  return view
}

describe('landing page (R2.2 baseline)', () => {
  beforeAll(() => {
    // `Footer` renders `new Date().getFullYear()`, so a raw full-output snapshot
    // would start failing on 1 January. Only `Date` is faked — the real
    // setTimeout is left in place so `waitFor` and user-event still work.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-06-15T10:00:00Z'))

    // This baseline is deliberately hermetic: no network, no Supabase, no
    // database. With no VITE_SUPABASE_* env vars, `useProducts` short-circuits
    // to FALLBACK_PRODUCTS without issuing a query. Asserted rather than
    // assumed, so that adding a .env.local later makes this file fail loudly
    // instead of quietly snapshotting whatever a live database returned.
    expect(isSupabaseConfigured).toBe(false)
  })

  afterAll(() => {
    vi.useRealTimers()
  })

  /* ------------------------------------------------------------------ */
  /* The snapshot                                                       */
  /* ------------------------------------------------------------------ */

  it('renders the full page identically to the committed baseline', async () => {
    const { container } = await renderLandingPage()

    // The settled, revealed, untouched page: catalogue loaded, every `Reveal`
    // at data-revealed="true" (the stubbed IntersectionObserver reports each
    // element as visible), no product selected. Not the loading state, and not
    // any post-interaction state — those are asserted behaviourally below,
    // where a failure can name itself.
    expect(container).toMatchSnapshot()
  })

  /* ------------------------------------------------------------------ */
  /* 1. In-page anchors                                                 */
  /* ------------------------------------------------------------------ */

  it('keeps the four in-page anchor targets resolvable', async () => {
    const { container } = await renderLandingPage()

    for (const id of ANCHOR_IDS) {
      expect(container.querySelector(`#${id}`), `no #${id} section`).not.toBeNull()
    }
  })

  it('has no link pointing at the removed order section', async () => {
    const { container } = await renderLandingPage()

    // The footer's "Place an order" link pointed at `#order`. Both are gone, and
    // a nav link to a missing id is a click that silently does nothing — which
    // is exactly the kind of breakage a visitor never reports.
    expect(container.querySelector('#order')).toBeNull()
    expect([...container.querySelectorAll('a[href="#order"]')]).toHaveLength(0)
  })

  it('points the header navigation at the three section anchors plus sign-in', async () => {
    await renderLandingPage()

    const header = document.querySelector('header')
    const hrefs = [...header.querySelectorAll('nav[aria-label="Main"] a')].map((a) =>
      a.getAttribute('href'),
    )

    // Two navs — desktop and the mobile panel — so each link appears twice. The
    // three section anchors stay as in-page hash links; Sign in routes to
    // /login. There is no "Join Now" any more.
    expect(new Set(hrefs)).toEqual(new Set(['#products', '#about', '#contact', '/login']))
    expect(hrefs).toHaveLength(8)
  })

  /* ------------------------------------------------------------------ */
  /* 2. No order form, and no "Join Now"                                */
  /* ------------------------------------------------------------------ */

  it('renders no form at all on the landing page', async () => {
    const { container } = await renderLandingPage()

    // The order form was the only `<form>` on `/`. Asserted as absent so a
    // later change cannot quietly reintroduce it, and so the removal is
    // documented by a test rather than only by a commit message.
    expect([...container.querySelectorAll('form')]).toHaveLength(0)
    expect(container.querySelector('[name="fullName"]')).toBeNull()
    expect(container.querySelector('[name="productName"]')).toBeNull()
  })

  it('offers no "Join Now" call to action anywhere', async () => {
    await renderLandingPage()

    expect([...document.querySelectorAll('a[href="/register"]')]).toHaveLength(0)
    expect(screen.queryByText('Join Now')).toBeNull()
    expect(screen.queryByText(/order now/i)).toBeNull()
  })

  /* ------------------------------------------------------------------ */
  /* 3. The catalogue                                                   */
  /* ------------------------------------------------------------------ */

  it('renders every catalogue product at its own price, with its photo', async () => {
    await renderLandingPage()

    const cards = screen.getAllByRole('article')
    expect(cards).toHaveLength(CATALOGUE.length)

    for (const product of CATALOGUE) {
      const card = cards.find((article) =>
        within(article).queryByRole('heading', { name: product.name }),
      )

      expect(card, `no card rendered for ${product.name}`).toBeDefined()
      expect(within(card).getByText(product.price)).toBeInTheDocument()

      // Served from `public/products/` by absolute URL; a relative path would
      // 404 in production.
      const photo = within(card).getByRole('img', { name: product.name })
      expect(photo.getAttribute('src')).toMatch(/^\/products\/[a-z-]+\.jpg$/)
    }
  })

  it('highlights a product card when its Order button is pressed', async () => {
    const user = userEvent.setup()
    await renderLandingPage()

    const product = FALLBACK_PRODUCTS[1]
    const card = screen
      .getAllByRole('article')
      .find((article) => within(article).queryByRole('heading', { name: product.name }))

    // With the order form gone, this button no longer scrolls anywhere or
    // pre-fills anything: selection is a visual highlight and nothing else.
    // That is a known dead end, recorded here rather than asserted as desirable.
    await user.click(within(card).getByRole('button', { name: `Order ${product.name}` }))

    // The corner badge and the button label both report it...
    expect(within(card).getAllByText('Selected')).toHaveLength(2)

    // ...and no other card claims it.
    expect(screen.getAllByText('Selected')).toHaveLength(2)

    // The accessible name no longer mentions an order form that does not exist.
    expect(
      within(card).queryByRole('button', { name: /select it in the order form/i }),
    ).toBeNull()
  })

  /* ------------------------------------------------------------------ */
  /* 4. The team section                                                */
  /* ------------------------------------------------------------------ */

  it('renders the four team members with their titles and photos', async () => {
    await renderLandingPage()

    const section = document.querySelector('#team')
    const scoped = within(section)

    expect(
      scoped.getByRole('heading', { name: 'The people behind Jeevon', level: 2 }),
    ).toBeInTheDocument()

    for (const person of TEAM) {
      expect(scoped.getByRole('heading', { name: person.name, level: 3 })).toBeInTheDocument()
      expect(scoped.getByText(person.role)).toBeInTheDocument()

      // The photo is served from `public/team/`, by absolute URL, the same way
      // the logo is. A relative path here would 404 in production.
      const photo = scoped.getByRole('img', { name: person.name })
      expect(photo.getAttribute('src')).toMatch(/^\/team\/[a-z-]+\.jpg$/)

      // Intrinsic dimensions, so the cards do not jump as the images arrive.
      expect(photo).toHaveAttribute('width')
      expect(photo).toHaveAttribute('height')
      expect(photo).toHaveAttribute('loading', 'lazy')
    }

    // Display order is CEO, Management Head, Operation Head, then Advisor.
    const names = scoped
      .getAllByRole('heading', { level: 3 })
      .map((heading) => heading.textContent.trim())
    expect(names).toEqual(TEAM.map((person) => person.name))
  })
})
