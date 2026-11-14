/**
 * Landing-page baseline guard — Requirement 2.2.
 *
 * R2.2 freezes the marketing landing page: when routing arrives (task 17.3) and
 * `Field`, `CONTROL_CLASSES`, `focusFirstError` and the `aria-live` status region
 * are lifted out of `OrderForm.jsx` into `src/components/form/` (task 17.4), the
 * rendered output and behaviour of `/` must not change. The design calls that
 * extraction "a pure move"; this file is the evidence.
 *
 * The snapshot alone is a poor guard — a 2,000-line diff tells you something
 * changed, not what broke. So the named assertions below pin the parts that the
 * extraction can plausibly break, and the snapshot catches everything else.
 * Task 17.5 re-runs this file unchanged.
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

// Every fallback product has `price: null`, so each one resolves to the flat
// DEFAULT_UNIT_PRICE of 2999 via `getUnitPrice`. Pinned as a literal here: if
// the price or the currency formatting changes, that is a real landing-page
// change and this test should be the thing that says so.
const UNIT_PRICE_LABEL = '₹2,999'

// The four in-page anchor targets R2.2 names explicitly. The header's primary
// "Join Now" call to action and the hero's now route to the MLM registration
// page (`/register`) rather than scrolling to the product order form — a
// deliberate change: "Join Now" means join the distributor network, and the
// product order form keeps its own submit button.
const ANCHOR_IDS = ['products', 'about', 'order', 'contact']

// Field name -> visible label, in the DOM order the form declares them. The
// order matters: `focusFirstError` walks it to decide where focus lands.
const FORM_FIELDS = [
  { name: 'fullName', label: 'Full name', role: 'textbox' },
  { name: 'phone', label: 'Phone number', role: 'textbox' },
  { name: 'address', label: 'Delivery address', role: 'textbox' },
  { name: 'productName', label: 'Product', role: 'combobox' },
  { name: 'quantity', label: 'Quantity', role: 'spinbutton' },
]

// Submitting an empty form leaves quantity alone — it defaults to '1', which is
// valid — so exactly these four fields report an error.
const EMPTY_SUBMIT_ERRORS = {
  fullName: 'Please enter your full name.',
  phone: 'Please enter a phone number so we can confirm your order.',
  address: 'Please enter the delivery address.',
  productName: 'Please choose a product.',
}

/**
 * Mount the landing page and wait for the catalogue to settle.
 *
 * `useProducts` starts at `loading: true`, which renders six skeleton cards and
 * no products. The state worth freezing is the settled one a visitor actually
 * reads, so every test here waits for the first real product card before
 * asserting anything.
 */
async function renderLandingPage() {
  // `App` now contains `<Link>`s (the header and hero "Join Now" CTAs point at
  // `/register`), so it must mount inside a router. `MemoryRouter` keeps the
  // test hermetic — no history, no URL — while giving those links their context.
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

/** The order form's `<form>`, scoped so product-grid buttons never match. */
function orderForm() {
  return document.querySelector('#order form')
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
    // element as visible), order form empty, no product selected. Not the
    // loading state, and not any post-interaction state — those are asserted
    // behaviourally below, where a failure can name itself.
    expect(container).toMatchSnapshot()
  })

  /* ------------------------------------------------------------------ */
  /* 1. In-page anchors                                                 */
  /* ------------------------------------------------------------------ */

  it('keeps the four in-page anchor targets resolvable', async () => {
    const { container } = await renderLandingPage()

    for (const id of ANCHOR_IDS) {
      expect(container.querySelector(`#${id}`)).not.toBeNull()
    }
  })

  it('points the header navigation at the three section anchors plus join/sign-in', async () => {
    await renderLandingPage()

    const header = document.querySelector('header')
    const hrefs = [...header.querySelectorAll('nav[aria-label="Main"] a')].map((a) =>
      a.getAttribute('href'),
    )

    // Two navs — desktop and the mobile panel — so each link appears twice. The
    // three section anchors stay as in-page hash links; "Join Now" now routes
    // to /register and a new "Sign in" link routes to /login.
    expect(new Set(hrefs)).toEqual(
      new Set(['#products', '#about', '#contact', '/register', '/login']),
    )
    expect(hrefs).toHaveLength(10)
  })

  /* ------------------------------------------------------------------ */
  /* 2. The order form's controls                                       */
  /* ------------------------------------------------------------------ */

  it('exposes the six order-form controls by role and accessible name', async () => {
    await renderLandingPage()
    const form = within(orderForm())

    for (const field of FORM_FIELDS) {
      const control = form.getByRole(field.role, { name: field.label })
      expect(control).toHaveAttribute('name', field.name)
    }

    expect(form.getByRole('button', { name: 'Join Now' })).toHaveAttribute('type', 'submit')
  })

  it('does not collect an email address or order notes', async () => {
    await renderLandingPage()
    const form = orderForm()

    // Both were deliberately removed from the form. Asserted as absent so a
    // later change cannot quietly reintroduce them — the `orders` table's
    // `email` and `notes` columns are expected to stay NULL.
    expect(form.querySelector('[name="email"]')).toBeNull()
    expect(form.querySelector('[name="notes"]')).toBeNull()
    expect(form.querySelector('input[type="email"]')).toBeNull()
    expect(within(form).queryByRole('textbox', { name: /email/i })).toBeNull()
    expect(within(form).queryByRole('textbox', { name: /notes/i })).toBeNull()
  })

  /* ------------------------------------------------------------------ */
  /* 3. The accessibility wiring the Field extraction risks breaking     */
  /* ------------------------------------------------------------------ */

  it('associates every label with its control', async () => {
    await renderLandingPage()
    const form = orderForm()

    for (const field of FORM_FIELDS) {
      const control = form.querySelector(`[name="${field.name}"]`)
      const label = form.querySelector(`label[for="${control.id}"]`)

      expect(control.id).toBeTruthy()
      expect(label).not.toBeNull()
      // The `*` marker inside the label is aria-hidden, so it must not leak
      // into the accessible name.
      expect(control).toHaveAccessibleName(field.label)
    }
  })

  it('wires inline errors to their controls and focuses the first invalid field', async () => {
    const user = userEvent.setup()
    await renderLandingPage()
    const form = orderForm()

    await user.click(within(form).getByRole('button', { name: 'Join Now' }))

    for (const [name, message] of Object.entries(EMPTY_SUBMIT_ERRORS)) {
      const control = form.querySelector(`[name="${name}"]`)

      expect(control).toHaveAttribute('aria-invalid', 'true')

      const errorId = control.getAttribute('aria-describedby')
      expect(errorId).toBe(`${control.id}-error`)

      const error = form.querySelector(`#${CSS.escape(errorId)}`)
      expect(error).not.toBeNull()
      expect(error).toHaveTextContent(message)
      expect(control).toHaveAccessibleDescription(message)
    }

    // Quantity defaults to a valid '1', so it must stay clean.
    const quantity = form.querySelector('[name="quantity"]')
    expect(quantity).toHaveAttribute('aria-invalid', 'false')
    expect(form.querySelector(`#${CSS.escape(quantity.id)}-error`)).toBeNull()

    // Keyboard users must land on the first field that needs fixing.
    expect(form.querySelector('[name="fullName"]')).toHaveFocus()
  })

  /* ------------------------------------------------------------------ */
  /* 4. Product card -> order form                                      */
  /* ------------------------------------------------------------------ */

  it('selects a product in the order form when its card is ordered', async () => {
    const user = userEvent.setup()
    await renderLandingPage()

    const product = FALLBACK_PRODUCTS[2]
    const card = screen
      .getAllByRole('article')
      .find((article) => within(article).queryByRole('heading', { name: product.name }))

    await user.click(
      within(card).getByRole('button', {
        name: `Order ${product.name} — select it in the order form`,
      }),
    )

    // The dropdown now holds that product...
    const select = within(orderForm()).getByRole('combobox', { name: 'Product' })
    expect(select).toHaveValue(product.name)

    // ...the card shows its selected state twice over — the corner badge and
    // the button label...
    expect(within(card).getAllByText('Selected')).toHaveLength(2)
    expect(
      within(card).getByRole('button', {
        name: `Order ${product.name} — select it in the order form`,
      }),
    ).toHaveTextContent('Selected')

    // ...and no other card claims it.
    expect(screen.getAllByText('Selected')).toHaveLength(2)

    // The order section is scrolled to and its heading takes focus, so keyboard
    // and screen-reader users follow the jump.
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled()
    expect(document.getElementById('order-heading')).toHaveFocus()
  })

  /* ------------------------------------------------------------------ */
  /* 5. The catalogue                                                   */
  /* ------------------------------------------------------------------ */

  it('renders all six fallback products at the flat unit price', async () => {
    await renderLandingPage()

    const cards = screen.getAllByRole('article')
    expect(cards).toHaveLength(6)

    for (const product of FALLBACK_PRODUCTS) {
      const card = cards.find((article) =>
        within(article).queryByRole('heading', { name: product.name }),
      )

      expect(card, `no card rendered for ${product.name}`).toBeDefined()
      expect(within(card).getByText(UNIT_PRICE_LABEL)).toBeInTheDocument()
    }

    // Every product also offered in the dropdown, grouped by category.
    const select = within(orderForm()).getByRole('combobox', { name: 'Product' })
    expect(within(select).getAllByRole('option')).toHaveLength(FALLBACK_PRODUCTS.length + 1)
  })

  /* ------------------------------------------------------------------ */
  /* 6. The call to action                                              */
  /* ------------------------------------------------------------------ */

  it('routes every "Join Now" call to action to /register and never says "Order Now"', async () => {
    await renderLandingPage()

    // Three "Join Now" anchors now route to the registration page, in DOM
    // order: the header nav, the mobile menu and the hero.
    const joinLinks = [...document.querySelectorAll('a[href="/register"]')]
    expect(joinLinks.map((link) => link.textContent.trim())).toEqual([
      'Join Now',
      'Join Now',
      'Join Now',
    ])

    // Only two are in the accessibility tree: the mobile panel carries the
    // `hidden` attribute while the menu is collapsed, so role queries skip its
    // copy. Pinned here because it is easy to misread the count above as a bug.
    expect(screen.getAllByRole('link', { name: 'Join Now' })).toHaveLength(2)

    // Three links plus the product order form's own submit button.
    expect(screen.getAllByText('Join Now')).toHaveLength(4)
    expect(screen.queryByText(/order now/i)).toBeNull()

    // The only remaining in-page link to the order section is the footer's.
    const orderLinks = [...document.querySelectorAll('a[href="#order"]')]
    expect(orderLinks.map((link) => link.textContent.trim())).toEqual(['Place an order'])
  })
})
