// Browser APIs that jsdom does not implement but the Jeevon components call.
//
// These live in their own module rather than inline in a test file because every
// future DOM test mounts something that uses them: `Reveal` / `useReveal` is on
// every public page, anything that moves focus to an in-page section calls
// `scrollIntoView` behind a `prefers-reduced-motion` check, and anything that
// locks the page behind a dialog records `scrollX`/`scrollY` and calls
// `scrollTo` to put them back.
//
// What is deliberately *not* stubbed is as load-bearing as what is: `getBBox`,
// `ResizeObserver` and `visualViewport` stay missing, because their absence is
// the degenerate-measurement path the chart has to survive, and a harness
// without them tests that path better than a browser can.
//
// `tests/setup/dom.js` installs these for the whole `dom` project. A test that
// wants different behaviour (a visitor who prefers reduced motion, an element
// that never scrolls into view) should override the specific stub itself.

import { beforeEach, vi } from 'vitest'

/**
 * IntersectionObserver that reports every observed element as already visible.
 *
 * jsdom has no layout, so a faithful observer would report every element as
 * out of view forever and `useReveal` would leave the whole page at
 * `data-revealed="false"` — a snapshot of a hidden page. Reporting an
 * intersection on `observe()` puts the page in the state a real visitor sees
 * once it has scrolled, which is the state worth asserting against.
 *
 * The callback fires synchronously inside `observe()`, so the resulting
 * `setRevealed(true)` is flushed as part of the same `act()` that ran the
 * effect. Tests therefore see `revealed === true` without an extra `waitFor`.
 */
export class RevealingIntersectionObserver {
  constructor(callback, options = {}) {
    this.callback = callback
    this.root = options.root ?? null
    this.rootMargin = options.rootMargin ?? '0px'
    this.thresholds = Array.isArray(options.threshold)
      ? options.threshold
      : [options.threshold ?? 0]
    this.observed = new Set()
  }

  observe(element) {
    this.observed.add(element)
    this.callback(
      [
        {
          target: element,
          isIntersecting: true,
          intersectionRatio: 1,
          time: 0,
          boundingClientRect: element.getBoundingClientRect(),
          intersectionRect: element.getBoundingClientRect(),
          rootBounds: null,
        },
      ],
      this,
    )
  }

  unobserve(element) {
    this.observed.delete(element)
  }

  disconnect() {
    this.observed.clear()
  }

  takeRecords() {
    return []
  }
}

/**
 * `window.matchMedia`, which jsdom omits entirely.
 *
 * Reports every query as not matching, so `(prefers-reduced-motion: reduce)` is
 * false and the components take their animated path — the default for most
 * visitors. Both the legacy `addListener` pair and the modern
 * `addEventListener` pair are present because library code still probes for
 * either one.
 *
 * @param {(query: string) => boolean} [matches] Decides the result per query.
 */
export function createMatchMedia(matches = () => false) {
  return (query) => ({
    media: query,
    matches: matches(query),
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })
}

/**
 * Replace a read-only window scroll offset with a writable one.
 *
 * jsdom defines `scrollX` and `scrollY` as getters that always report 0 and has
 * no layout to make them report anything else, so a test cannot set up a page
 * that has been scrolled. Redefining each as a plain data property lets a test
 * say "the visitor was 240 px down the page" and lets the code under test read
 * it back, which is the whole premise of asserting a scroll restore.
 *
 * @param {'scrollX'|'scrollY'} name
 */
function defineScrollOffset(name) {
  Object.defineProperty(window, name, {
    value: 0,
    writable: true,
    enumerable: true,
    configurable: true,
  })
}

/**
 * Install the stubs on the current jsdom window.
 *
 * `scrollIntoView` becomes a spy rather than a no-op so a test can assert that
 * selecting a product actually scrolled the order section into view — that
 * call is part of the behaviour R2.2 freezes, not an implementation detail.
 * It is cleared before each test so counts never leak between them.
 *
 * `scrollTo` gets the same treatment, for the same reason plus one more: jsdom
 * does implement it, as a stub that logs a "Not implemented" notice on every
 * call. The spy both silences that noise and makes the restore observable. It
 * records the call and nothing else — it deliberately does not write the
 * offsets back, so a test that checks where the page was returned to is
 * reading the component's arithmetic rather than the stub's.
 */
export function installJsdomStubs() {
  globalThis.IntersectionObserver = RevealingIntersectionObserver
  window.IntersectionObserver = RevealingIntersectionObserver

  window.matchMedia = createMatchMedia()

  Element.prototype.scrollIntoView = vi.fn()

  defineScrollOffset('scrollX')
  defineScrollOffset('scrollY')
  window.scrollTo = vi.fn()

  beforeEach(() => {
    Element.prototype.scrollIntoView.mockClear()

    // Offsets reset as well as the spy: an unscrolled page is the default a
    // test should start from, so one test simulating a scrolled page cannot
    // leave the next one with a surprise origin.
    window.scrollTo.mockClear()
    window.scrollX = 0
    window.scrollY = 0
  })
}
