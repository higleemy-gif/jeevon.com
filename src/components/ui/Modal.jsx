import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useLocation } from 'react-router'

import { clampScroll } from '../../lib/treeView'
import { CloseIcon } from '../icons'

/**
 * A modal dialog: portal, focus trap, scroll lock, Escape, route-change close.
 *
 * Deliberately not a native `<dialog>`. `showModal()` would hand us focus
 * containment, Escape, the top layer and background inertness for free, and in
 * a browser it is the better primitive — but jsdom has no `showModal`, so every
 * one of those behaviours would have to be stubbed and then asserted against
 * the stub. Focus containment and Escape are the parts most likely to regress,
 * so they are written out here in plain JS that the test harness runs
 * faithfully: a portal into `<body>`, an explicit Tab cycle, an explicit
 * Escape listener, explicit focus save/restore and explicit background hiding.
 *
 * @param {object}   props
 * @param {string}   props.label            Accessible name of the dialog.
 * @param {() => void} props.onClose
 * @param {string}   [props.closeLabel='Close']  Accessible name of the close control.
 * @param {() => (HTMLElement|null)} [props.restoreFocusTo]
 *        Called on close to pick where focus goes. Falls back to the element
 *        that was focused when the dialog opened, then to no focus change.
 * @param {string}   [props.className='']   Extra classes for the dialog panel.
 * @param {React.ReactNode|((api: {viewport: {width: number, height: number}}) => React.ReactNode)} props.children
 *        A function child receives the live viewport box, so content that has
 *        to fit itself does not measure the window a second time.
 */
export default function Modal({
  label,
  onClose,
  closeLabel = 'Close',
  restoreFocusTo,
  className = '',
  children,
}) {
  const [container] = useState(createContainer)
  const [viewport, setViewport] = useState(readViewport)

  const panelRef = useRef(null)
  const closeRef = useRef(null)

  // Both callbacks are read through refs inside the listeners. A caller that
  // passes a fresh arrow function on every render must not cause the listeners
  // to be torn down and re-attached mid-open: that is how a focus trap loses a
  // keystroke.
  const onCloseRef = useRef(onClose)
  const restoreFocusToRef = useRef(restoreFocusTo)
  onCloseRef.current = onClose
  restoreFocusToRef.current = restoreFocusTo

  /* -- the portal node ----------------------------------------------------- */

  // A container of our own rather than `<body>` itself, because the background
  // walk below has to be able to tell the dialog apart from the page it covers.
  // Appended in a layout effect so it is in the document before the first
  // paint, and removed on unmount so nothing is left behind in `<body>`.
  useLayoutEffect(() => {
    document.body.append(container)
    return () => container.remove()
  }, [container])

  /* -- scroll lock and background hiding ----------------------------------- */

  // Declared before the focus effects so its cleanup — unhiding the background
  // and unlocking the page — runs *before* focus is restored. Restoring focus
  // to an element that is still `inert` would silently do nothing.
  useEffect(() => {
    const recorded = { x: window.scrollX, y: window.scrollY }
    const previousOverflow = document.body.style.overflow
    const restoreBackground = hideBackground(container)

    document.body.style.overflow = 'hidden'

    return () => {
      restoreBackground()
      document.body.style.overflow = previousOverflow

      // Clamped, because the page behind can have grown shorter or narrower
      // while the dialog was open, and the recorded offset would then be
      // unreachable.
      const target = clampScroll(recorded, documentScrollExtent())
      if (typeof window.scrollTo === 'function') window.scrollTo(target.x, target.y)
    }
  }, [container])

  /* -- focus recovery ------------------------------------------------------ */

  // Last line of defence behind the Tab cycle: anything that lands focus
  // outside the panel — a programmatic `focus()`, a browser find bar, a
  // keyboard the trap did not see — is pulled straight back to the close
  // control. Declared before the focus-restore effect so its cleanup runs
  // first, and the deliberate focus move on close is not undone by it.
  useEffect(() => {
    function onFocusIn(event) {
      const panel = panelRef.current
      if (!panel || panel.contains(event.target)) return
      closeRef.current?.focus()
    }

    document.addEventListener('focusin', onFocusIn)
    return () => document.removeEventListener('focusin', onFocusIn)
  }, [])

  /* -- initial focus and focus restore ------------------------------------- */

  useEffect(() => {
    const opener = document.activeElement
    closeRef.current?.focus()

    return () => {
      const target = restoreFocusToRef.current?.() ?? opener
      if (canTakeFocus(target)) target.focus()
    }
  }, [])

  /* -- Escape and the Tab cycle -------------------------------------------- */

  // Bound to the panel, not the document. "Escape while focus is inside the
  // dialog" is then true by construction rather than by relying on the trap
  // having held.
  useEffect(() => {
    const panel = panelRef.current
    if (!panel) return undefined

    function onKeyDown(event) {
      if (event.defaultPrevented) return

      if (event.key === 'Escape') {
        event.preventDefault()
        onCloseRef.current?.()
        return
      }

      if (event.key !== 'Tab') return

      // Recomputed on every Tab rather than cached at open. The content of this
      // dialog is a chart whose node cards appear and disappear with zoom, and
      // the hierarchy itself can change underneath it.
      const focusable = focusableWithin(panel)
      if (focusable.length === 0) {
        event.preventDefault()
        return
      }

      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement
      const inside = focusable.includes(active)
      const atEdge = event.shiftKey ? active === first : active === last

      // `!inside` is the same wrap-around case seen from the other side: focus
      // is somewhere this cycle does not own, so the next Tab re-enters the
      // cycle at the end it was heading towards.
      if (atEdge || !inside) {
        event.preventDefault()
        const target = event.shiftKey ? last : first
        target.focus()
      }
    }

    panel.addEventListener('keydown', onKeyDown)
    return () => panel.removeEventListener('keydown', onKeyDown)
  }, [])

  /* -- close on route change ----------------------------------------------- */

  const location = useLocation()
  const sameRoute = useRef(true)

  // The dialog is component state, never a route and never a `history.pushState`
  // entry, so a back action navigates away from the host screen rather than
  // stepping through the dialog. The flip side is that a navigation would
  // otherwise leave it open over the next screen, hence this effect. It skips
  // its first run — opening is not a route change — and calls `onClose` from an
  // effect rather than during render, so the navigation is neither blocked nor
  // deferred.
  useEffect(() => {
    if (sameRoute.current) {
      sameRoute.current = false
      return
    }
    onCloseRef.current?.()
  }, [location.key])

  /* -- live viewport size --------------------------------------------------- */

  // `visualViewport` is what is actually visible once mobile browser chrome and
  // an on-screen keyboard have taken their share; `innerWidth`/`innerHeight` is
  // the fallback where it does not exist. Debounced on the trailing edge, well
  // inside the windows the resize and orientation criteria allow.
  useEffect(() => {
    let timer = 0

    function settle() {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        const next = readViewport()
        setViewport((current) =>
          current.width === next.width && current.height === next.height ? current : next,
        )
      }, VIEWPORT_SETTLE_MS)
    }

    window.addEventListener('resize', settle)
    window.addEventListener('orientationchange', settle)
    const visual = window.visualViewport
    visual?.addEventListener('resize', settle)
    visual?.addEventListener('scroll', settle)

    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('resize', settle)
      window.removeEventListener('orientationchange', settle)
      visual?.removeEventListener('resize', settle)
      visual?.removeEventListener('scroll', settle)
    }
  }, [])

  /* -- render --------------------------------------------------------------- */

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      tabIndex={-1}
      className={`fixed inset-0 z-50 overflow-hidden bg-ivory ${className}`}
      style={{ width: '100vw', height: '100dvh' }}
    >
      {/*
        First in the DOM, so initial focus and the Tab cycle agree on where the
        cycle starts without any extra ordering logic. Absolutely positioned, so
        being first does not cost the content any room.
      */}
      <div className={`absolute top-0 right-0 z-10 flex gap-2 ${CONTROL_INSET}`}>
        <button
          ref={closeRef}
          type="button"
          onClick={() => onCloseRef.current?.()}
          aria-label={closeLabel}
          className="inline-flex size-11 items-center justify-center rounded-full border border-sand bg-ivory text-ink shadow-soft transition-colors duration-200 hover:border-sage-300 hover:bg-cream focus:outline-2 focus:outline-offset-2 focus:outline-sage-600"
        >
          <CloseIcon className="size-5" />
        </button>
      </div>

      <div className="h-full w-full">
        {typeof children === 'function' ? children({ viewport }) : children}
      </div>
    </div>,
    container,
  )
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/** Trailing-edge debounce for viewport changes, in ms. */
const VIEWPORT_SETTLE_MS = 120

/**
 * Keeps the close control's whole 44 px touch target clear of a notch or a
 * home indicator, while never letting the inset collapse below the 8 px the
 * layout wants on a screen that reports no insets at all.
 *
 * Utility classes rather than an inline `style`, for one reason beyond
 * consistency: jsdom's CSS parser discards a `max()` padding value outright, so
 * an inline style would leave the safe-area handling with nothing a test could
 * observe. A class name is a string either way.
 */
const CONTROL_INSET =
  'pt-[max(0.5rem,env(safe-area-inset-top))] pr-[max(0.5rem,env(safe-area-inset-right))]'

/**
 * What counts as focusable for the Tab cycle.
 *
 * `[tabindex]` is included and the negative values are filtered out below,
 * because the chart's node cards are `<g tabindex="0">` elements — an SVG group
 * matches no element-name selector in this list.
 */
const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'summary',
  'iframe',
  'audio[controls]',
  'video[controls]',
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]',
].join(',')

function createContainer() {
  const node = document.createElement('div')
  node.setAttribute('data-modal-root', '')
  return node
}

/** The visible viewport box, in CSS pixels. Never zero-sized if it can help it. */
function readViewport() {
  const visual = typeof window === 'undefined' ? null : window.visualViewport

  if (visual && visual.width > 0 && visual.height > 0) {
    return { width: visual.width, height: visual.height }
  }

  return { width: window.innerWidth, height: window.innerHeight }
}

/** The document's current maximum reachable scroll offsets, for the restore clamp. */
function documentScrollExtent() {
  const root = document.scrollingElement ?? document.documentElement

  return {
    maxX: root ? root.scrollWidth - root.clientWidth : Number.NaN,
    maxY: root ? root.scrollHeight - root.clientHeight : Number.NaN,
  }
}

/**
 * Hide everything behind the dialog from assistive technology and from input.
 *
 * Both attributes, on purpose. `inert` is the correct answer — it takes the
 * subtree out of the accessibility tree, out of the tab order and out of
 * pointer dispatch in one go — but jsdom does not reflect it, so a test cannot
 * observe its effect. `aria-hidden` is what a test can see. Setting both costs
 * a line and leaves the browser with the right behaviour and the harness with
 * something to assert.
 *
 * The walk covers direct children of `<body>` only — hiding a subtree hides
 * everything inside it — and skips the portal node, which would otherwise hide
 * the dialog from the very screen reader it was opened for.
 *
 * @param {Element} exclude  The portal container.
 * @returns {() => void}  Restores every attribute to exactly its prior state.
 */
function hideBackground(exclude) {
  const recorded = []

  for (const element of Array.from(document.body.children)) {
    if (element === exclude) continue

    recorded.push({
      element,
      ariaHidden: element.getAttribute('aria-hidden'),
      inert: element.getAttribute('inert'),
    })

    element.setAttribute('aria-hidden', 'true')
    element.setAttribute('inert', '')
  }

  return () => {
    for (const entry of recorded) {
      // An element that already carried one of these attributes keeps it, with
      // its original value. Blindly removing would silently un-hide something
      // the page meant to keep hidden.
      restoreAttribute(entry.element, 'aria-hidden', entry.ariaHidden)
      restoreAttribute(entry.element, 'inert', entry.inert)
    }
  }
}

function restoreAttribute(element, name, value) {
  if (value === null) element.removeAttribute(name)
  else element.setAttribute(name, value)
}

/**
 * The live list of focusable elements inside the panel, in tab order.
 *
 * Document order is tab order here because nothing in the dialog carries a
 * positive `tabindex`; introducing one would be its own bug.
 *
 * @param {Element} panel
 * @returns {Element[]}
 */
function focusableWithin(panel) {
  return Array.from(panel.querySelectorAll(FOCUSABLE_SELECTOR)).filter((element) => {
    const tabindex = element.getAttribute('tabindex')
    if (tabindex !== null && Number(tabindex) < 0) return false
    if (element.hasAttribute('disabled') || element.getAttribute('aria-hidden') === 'true') {
      return false
    }
    return !element.closest('[inert],[hidden]')
  })
}

/**
 * Whether focus can actually be handed to this element.
 *
 * `<body>` is excluded because it is what `document.activeElement` reports when
 * nothing is focused. Focusing it is not a restore, it is a blur, and the
 * contract on close is to make no focus change rather than to clear focus.
 */
function canTakeFocus(element) {
  return Boolean(
    element &&
      element !== document.body &&
      typeof element.focus === 'function' &&
      element.isConnected &&
      !element.hasAttribute?.('disabled') &&
      !element.closest?.('[inert]'),
  )
}
