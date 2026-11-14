/**
 * The arithmetic behind the genealogy chart's view: geometry constants, the
 * fit-to-viewport calculator, and the transforms the chart falls back to.
 *
 * Pure module: no React, no DOM, no I/O. That is deliberate and it is what
 * makes this feature testable at all. jsdom (the version this project tests
 * against) implements no `getBBox`, no `ResizeObserver`, no `visualViewport`
 * and no layout engine, so nothing about a rendered SVG can be measured in a
 * test. Splitting the maths out from the measuring means the part that can be
 * wrong in interesting ways runs under property tests with a hundred inputs,
 * and the part that touches the DOM is a handful of lines that either return a
 * box or return `null`.
 *
 * ## Coordinate spaces
 *
 * Two spaces are in play and mixing them up is the easiest mistake here.
 *
 * - **Layout space** is what `react-d3-tree` lays the hierarchy out in, using
 *   `NODE_SIZE` and `SEPARATION`. The root always sits at `(0, 0)` and a
 *   symmetric tree is symmetric about `x = 0`. A node's card is drawn centred
 *   on its own origin, so the root's card spans `±CARD.member.width / 2`
 *   horizontally and `±CARD.member.height / 2` vertically.
 * - **Viewport space** is CSS pixels of the container. `react-d3-tree` maps one
 *   to the other with `translate` and `zoom`: `viewport = layout * zoom +
 *   translate`.
 *
 * Every `content` box this module is handed is in layout space; every
 * `viewport` and every `translate` is in CSS pixels.
 *
 * ## Why the clamp matters more than the fit
 *
 * The admin network tree draws six levels by default, which spans 12 584
 * layout units between the outermost node origins — a content box about 12 708
 * units wide once the cards themselves are counted. Fitting that into a 1280 px
 * viewport needs a zoom of about 0.098, far below the 0.2 floor the zoom range
 * imposes. So "the tree is too big to fit" is the *normal* case for the admin
 * screen, not an edge case, and `computeFit` reports it explicitly through
 * `fitted: false` rather than quietly returning a transform that leaves the
 * root off screen.
 */

/** Pixel box reserved per node by `react-d3-tree`'s layout. */
export const NODE_SIZE = { x: 160, y: 140 }

/** Sibling / cousin spacing, as a multiple of `NODE_SIZE.x`. */
export const SEPARATION = { siblings: 1.15, nonSiblings: 1.35 }

/** The zoom values the chart will ever render at, inclusive. */
export const ZOOM_RANGE = { min: 0.2, max: 2 }

/** The zoom used before anything has been measured. */
export const DEFAULT_ZOOM = 0.7

/** How much one press of the zoom-in / zoom-out control moves the zoom. */
export const ZOOM_STEP = 0.2

/** Clearance between the content box and every edge of the viewport, in px. */
export const FIT_MARGIN = 16

/** Minimum clearance the root card keeps from every viewport edge, in px. */
export const ROOT_CLEARANCE = 8

/**
 * Card geometry, in the node's own coordinate space — equivalently, at zoom 1.
 * Each card is centred on its node's origin.
 */
export const CARD = {
  member: { width: 124, height: 48 },
  vacant: { width: 116, height: 44 },
}

/** Space kept between a label's bounding box and the inner edge of its card. */
export const LABEL_CLEARANCE = { x: 6, y: 2 }

/* -------------------------------------------------------------------------- */
/* Numeric guards                                                             */
/* -------------------------------------------------------------------------- */

/**
 * A width or height that can actually be divided by.
 *
 * `NaN <= 0` is `false`, so a plain `<= 0` check lets `NaN` through and every
 * number downstream of it becomes `NaN`. A caller that renders a `NaN`
 * transform gets a blank chart with no error, which is the worst possible
 * failure here — so the guard tests for a finite positive number rather than
 * for the absence of a non-positive one.
 */
function isPositive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/** A coordinate that can be arithmetic'd on. Non-numbers become 0. */
function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/**
 * Clamp into `[low, high]`, tolerating an inverted range.
 *
 * The range inverts when the viewport is narrower than the thing being kept
 * inside it with clearance — at which point centring is the only sensible
 * answer, and it is certainly better than returning `NaN` or honouring an
 * arbitrary one of the two bounds.
 */
function clampInto(value, low, high) {
  if (high < low) return (low + high) / 2
  return Math.min(high, Math.max(low, value))
}

/* -------------------------------------------------------------------------- */
/* Zoom                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Clamp a zoom value into `ZOOM_RANGE`.
 *
 * `±Infinity` clamps to the nearer bound on its own. `NaN` and anything
 * non-numeric cannot be clamped meaningfully and yield `DEFAULT_ZOOM`, because
 * every caller of this function is about to put the result in a transform and
 * none of them can do anything useful with `NaN`.
 *
 * @param {number} value
 * @returns {number}  Always within `ZOOM_RANGE`.
 */
export function clampZoom(value) {
  const zoom = Number(value)
  if (Number.isNaN(zoom)) return DEFAULT_ZOOM
  return Math.min(ZOOM_RANGE.max, Math.max(ZOOM_RANGE.min, zoom))
}

/* -------------------------------------------------------------------------- */
/* Fit                                                                        */
/* -------------------------------------------------------------------------- */

/**
 * The fit transform for a content box inside a viewport.
 *
 * Returns the zoom and the `react-d3-tree` `translate` that places `content`
 * centred in `viewport` with `margin` px of clearance on every edge, zoom
 * clamped to `ZOOM_RANGE`. When the clamp bites — the tree is too wide or tall
 * to fit even at the minimum zoom, which is the normal admin case at six levels
 * or more — `fitted` is `false` and the transform instead keeps the content
 * box's horizontal centre on the viewport's horizontal midpoint and pins the
 * content's top edge `margin` px below the viewport top. The root sits at
 * layout `(0, 0)` and is the horizontal centre of a symmetric tree, so that
 * branch still lands the root on screen near the midpoint; the rest of the tree
 * is reached by panning, which is unrestricted.
 *
 * Pure. No DOM. A viewport or content box without a finite positive width and
 * height — or a content box with a non-finite origin — yields `null`, so the
 * caller's degenerate path is a null check rather than a judgement about
 * whether a box looks plausible. Never returns `NaN`.
 *
 * @param {{x: number, y: number, width: number, height: number}} content
 *        Bounding box of everything drawn — cards, borders and labels — in
 *        layout coordinates.
 * @param {{width: number, height: number}} viewport  CSS pixels.
 * @param {object} [options]
 * @param {number} [options.margin=FIT_MARGIN]
 * @returns {{zoom: number, translate: {x: number, y: number}, fitted: boolean}|null}
 */
export function computeFit(content, viewport, { margin = FIT_MARGIN } = {}) {
  if (!content || !viewport) return null
  if (!isPositive(viewport.width) || !isPositive(viewport.height)) return null
  if (!isPositive(content.width) || !isPositive(content.height)) return null
  // A box whose origin is not a number cannot be placed. Repairing it to 0 would
  // produce a confident-looking transform for a box nobody knows the position
  // of; `null` sends the caller down the same path as any other failed
  // measurement.
  if (!Number.isFinite(content.x) || !Number.isFinite(content.y)) return null

  // A negative or non-finite margin is not a clearance, so it falls back to the
  // default rather than eating into the viewport from the outside.
  const inset = isPositive(margin) || margin === 0 ? margin : FIT_MARGIN

  const usableW = Math.max(1, viewport.width - 2 * inset)
  const usableH = Math.max(1, viewport.height - 2 * inset)
  const raw = Math.min(usableW / content.width, usableH / content.height)
  const zoom = clampZoom(raw)
  const fitted = raw >= ZOOM_RANGE.min

  const cx = content.x + content.width / 2
  const cy = content.y + content.height / 2

  return {
    zoom,
    fitted,
    translate: fitted
      ? {
          x: viewport.width / 2 - cx * zoom,
          y: viewport.height / 2 - cy * zoom,
        }
      : {
          // Too big even at the minimum zoom: keep the horizontal centring, pin
          // the top edge so the root is on screen, and let the user pan for the
          // rest.
          x: viewport.width / 2 - cx * zoom,
          y: inset - content.y * zoom,
        },
  }
}

/**
 * The transform used before anything has been measured, and the one the chart
 * stays on when nothing ever can be: default zoom, the root card centred
 * horizontally and sitting just below the top edge.
 *
 * This is deliberately the same state as the "cannot measure" fallback, so the
 * degenerate case is not a special branch anywhere — it is simply the first
 * pass never being superseded by a measured fit.
 *
 * The vertical offset is derived rather than hard-coded: half the root card's
 * scaled height puts the card's *top* edge exactly `FIT_MARGIN` below the
 * viewport top, which keeps the root's clearance correct at any zoom instead of
 * only at the default one.
 *
 * @param {{width: number, height: number}} viewport
 * @param {number} [zoom=DEFAULT_ZOOM]
 * @returns {{zoom: number, translate: {x: number, y: number}}}
 */
export function rootCentredTransform(viewport, zoom = DEFAULT_ZOOM) {
  const scale = clampZoom(zoom)
  const width = isPositive(viewport?.width) ? viewport.width : 0

  return {
    zoom: scale,
    translate: {
      x: width / 2,
      y: FIT_MARGIN + (CARD.member.height / 2) * scale,
    },
  }
}

/**
 * Re-centre on the same content without changing the zoom, for a viewport
 * resize or an orientation change.
 *
 * The zoom is returned untouched, which is the whole point: a resize must not
 * silently re-fit and throw away the zoom the user chose. The pan shifts by
 * half the change in each viewport dimension, so whatever layout point was at
 * the centre of the old viewport is at the centre of the new one.
 *
 * That shift alone can push the root off screen when the viewport shrinks a
 * lot — a landscape-to-portrait rotation halves the height — so the result is
 * clamped to keep the root card, which sits at layout `(0, 0)`, inside the new
 * viewport with `ROOT_CLEARANCE` on every edge.
 *
 * @param {{zoom: number, translate: {x: number, y: number}}} view
 * @param {{width: number, height: number}} from  viewport before
 * @param {{width: number, height: number}} to    viewport after
 * @returns {{zoom: number, translate: {x: number, y: number}}}
 */
export function reanchor(view, from, to) {
  const zoom = clampZoom(view?.zoom)

  const fromW = isPositive(from?.width) ? from.width : 0
  const fromH = isPositive(from?.height) ? from.height : 0
  const toW = isPositive(to?.width) ? to.width : 0
  const toH = isPositive(to?.height) ? to.height : 0

  const shiftedX = finite(view?.translate?.x) + (toW - fromW) / 2
  const shiftedY = finite(view?.translate?.y) + (toH - fromH) / 2

  const halfW = (CARD.member.width / 2) * zoom
  const halfH = (CARD.member.height / 2) * zoom

  return {
    zoom,
    translate: {
      x: clampInto(shiftedX, halfW + ROOT_CLEARANCE, toW - halfW - ROOT_CLEARANCE),
      y: clampInto(shiftedY, halfH + ROOT_CLEARANCE, toH - halfH - ROOT_CLEARANCE),
    },
  }
}
/* -------------------------------------------------------------------------- */
/* Labels                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Average glyph advance width, as a fraction of the font size, used to estimate
 * the rendered width of a label.
 *
 * Exported because the test oracle has to estimate the same widths this module
 * does; a second copy of the number in a test file would be a second thing to
 * keep in step.
 *
 * Inter's lowercase advances average nearer 0.5 em and its digits 0.55 em, so
 * 0.62 deliberately over-estimates. That direction matters: R7.2 says the drawn
 * string must never be wider than the space available, and the only way to be
 * sure of that without measuring is to assume the text is wider than it is. The
 * cost is that a name is occasionally cut one character earlier than it had to
 * be, which is invisible next to a name that overflows its card.
 */
export const AVG_GLYPH_RATIO = 0.62

/** The single character appended to a shortened label. */
const ELLIPSIS = '\u2026'

/**
 * A string value that carries no visible text.
 *
 * `trim()` is enough here and a hand-rolled character class would be worse:
 * JavaScript's definition of whitespace already covers the space, the tab, both
 * line terminators and the non-breaking space (U+00A0), which is exactly the set
 * R7.6 and R7.7 mean by "contains only whitespace".
 */
function blank(value) {
  return typeof value !== 'string' || value.trim() === ''
}

/**
 * Shorten a label to fit a card, appending a single ellipsis when it does not.
 *
 * Width is estimated as `text.length * fontSize * AVG_GLYPH_RATIO` rather than
 * measured, because the chart has to decide what to draw before the SVG exists
 * and there is no text-measurement API for text that has not been laid out. The
 * estimate over-states the width (see `AVG_GLYPH_RATIO`), so a string this
 * function says fits does fit.
 *
 * Three properties hold for every input, and the callers and the tests depend on
 * all three:
 *
 * - The result is never longer than `text`, so shortening cannot make a label
 *   overflow a card it already fitted.
 * - The estimated width of the result is within `available`, which is R7.2.
 * - The operation is idempotent: because the result's estimated width is within
 *   budget, feeding it back in returns it unchanged. That is what lets a caller
 *   re-truncate on every render without a label eroding one character at a time.
 *
 * Degenerate inputs resolve towards *not* mangling the text. A non-string, or a
 * budget that cannot hold even a single character, yields `''` — the only case
 * where the result lacks the trailing ellipsis despite being shorter than the
 * input, since there is no room to draw one. A `fontSize` that is not a finite
 * positive number means no width can be estimated at all, so the text is
 * returned unchanged rather than truncated against a meaningless budget.
 *
 * Counting is in UTF-16 code units, matching the estimate's `text.length`. An
 * astral character therefore counts as two glyphs' worth of width, which errs in
 * the same safe direction as the ratio.
 *
 * @param {string} text
 * @param {{fontSize: number, available: number}} box
 *        `fontSize` in the same units as `available`; `available` is the card
 *        width less twice `LABEL_CLEARANCE.x`.
 * @returns {string}  Never longer than `text`; ends with a single '…' when it
 *                    was shortened and there was room for one.
 */
export function truncateLabel(text, box) {
  if (typeof text !== 'string') return ''

  const fontSize = box?.fontSize
  const available = box?.available

  // Nothing can be estimated without a font size, so leave the caller's text
  // alone instead of truncating it against a budget that means nothing.
  if (!isPositive(fontSize)) return text

  const glyph = fontSize * AVG_GLYPH_RATIO
  // `available` of 0, negative or non-finite all mean the same thing: no room.
  const maxChars = isPositive(available) ? Math.floor(available / glyph) : 0

  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text

  // One character of the budget goes to the ellipsis itself.
  const kept = text.slice(0, maxChars - 1).replace(/\u2026+$/, '')
  return kept + ELLIPSIS
}

/**
 * The accessible name for a node card.
 *
 * This is the full, untruncated name plus the member code (R7.3), so a card
 * whose drawn name was shortened is still identifiable to a screen reader, and
 * the code alone when the name is absent, empty or whitespace-only (R7.7). The
 * phrasing of both the member and the vacant-slot wording is the phrasing the
 * chart already used, so no existing accessible name changes meaning — only the
 * blank-name fallback is new.
 *
 * The name is used exactly as given, untrimmed, because "the full untruncated
 * name" is a promise about what reaches assistive technology and the accessible
 * name computation collapses surrounding whitespace anyway.
 *
 * Always returns a non-empty string: a node missing the fields its own kind is
 * supposed to carry still has to be announced as something, and an empty
 * `aria-label` would fall back to announcing the raw SVG contents.
 *
 * @param {object} node  A node from the built hierarchy (`src/lib/tree.js`).
 * @returns {string}  Always non-empty.
 */
export function nodeAccessibleName(node) {
  if (!node || typeof node !== 'object') return 'Tree node'

  if (node.kind === 'vacant') {
    const leg = blank(node.leg) ? '' : node.leg
    const parent = blank(node.parentCode) ? '' : node.parentCode
    if (leg && parent) return `Open slot on the ${leg} of ${parent}`
    if (leg) return `Open slot on the ${leg}`
    return 'Open slot'
  }

  const code = blank(node.memberCode) ? '' : node.memberCode
  const name = blank(node.fullName) ? '' : node.fullName

  if (name && code) return `${name}, ${code}`
  if (code) return code
  if (name) return name
  // Neither field survived. `name` is the builder's display key (the member code
  // for a member node), so it is the last thing worth announcing before giving
  // up on identifying the node at all.
  return blank(node.name) ? 'Tree node' : node.name
}
/* -------------------------------------------------------------------------- */
/* Scroll restore                                                             */
/* -------------------------------------------------------------------------- */

/**
 * One axis of the scroll restore: the recorded offset, held inside what the
 * document can actually scroll.
 *
 * An unknown maximum — missing, `NaN`, `Infinity` — is treated as no limit
 * rather than as zero. The clamp exists only to avoid asking for an offset the
 * document cannot reach, so when nobody knows the extent, honouring what was
 * recorded is strictly better than throwing the user back to the top of the
 * page.
 *
 * A negative maximum means the axis cannot scroll at all (the content is
 * shorter than the viewport), which yields 0, never a negative offset.
 */
function clampAxis(offset, max) {
  const value = Math.max(0, finite(offset))
  if (!Number.isFinite(max)) return value
  return Math.min(value, Math.max(0, max))
}

/**
 * Where to scroll the document back to when the Expanded_View closes.
 *
 * Returns the offset recorded at open time on each axis, or that axis's maximum
 * when the recorded offset is beyond it — which is R3.9: the page behind can
 * have grown shorter or narrower while the view was open (a lazy section
 * collapsing, a route-adjacent re-render), and a restore that overshoots would
 * leave the caller passing an unreachable offset to `window.scrollTo`.
 *
 * Pure, and that is the point: the alternative is asserting scroll restoration
 * against a layout engine, and jsdom has none. Keeping the arithmetic here
 * means R3.5 and R3.9 are property-testable, and the `Modal` side is one call
 * plus one `scrollTo`.
 *
 * Both axes are independent — a document that still scrolls vertically but no
 * longer horizontally restores the vertical offset exactly and clamps only the
 * horizontal one.
 *
 * Never returns `NaN` and never returns a negative offset, so the result is
 * always an offset `window.scrollTo` can be handed directly.
 *
 * @param {{x: number, y: number}} recorded
 *        The offsets captured when the view opened, in CSS pixels.
 * @param {{maxX: number, maxY: number}} extent
 *        The document's current maximum reachable offsets — typically
 *        `scrollWidth - clientWidth` and `scrollHeight - clientHeight`. A
 *        non-finite maximum is treated as unbounded.
 * @returns {{x: number, y: number}}  Each within `[0, max]`.
 */
export function clampScroll(recorded, extent) {
  return {
    x: clampAxis(recorded?.x, extent?.maxX),
    y: clampAxis(recorded?.y, extent?.maxY),
  }
}

/* -------------------------------------------------------------------------- */
/* Tap versus drag                                                            */
/* -------------------------------------------------------------------------- */

/**
 * How far a pointer may travel between down and up and still count as a tap,
 * in CSS pixels. Straight from R4.7.
 */
export const TAP_SLOP_PX = 10

/** How long a pointer may be held and still count as a tap, in ms. R4.7. */
export const TAP_MAX_MS = 500

/**
 * Whether a completed pointer interaction on a node card was a tap (select) or
 * a drag (pan).
 *
 * This is the whole of R4.8. The chart drops `onClick` entirely, because on
 * touch it fires after a pan and would select a node the user was only panning
 * past, so this predicate is the only thing standing between a pan and a
 * spurious selection.
 *
 * Distance is radial — `hypot(dx, dy)`, not `|dx| + |dy|` — so the slop is a
 * circle of radius `TAP_SLOP_PX` around the press point. Summing the axes
 * instead would make the allowance depend on direction: a drift of 7 px on each
 * axis is 9.9 px of travel and so a tap, but sums to 14 and would be called a
 * drag. The circle treats every direction alike.
 *
 * A non-finite `dx`, `dy` or `elapsed` returns `false`. Coercing those to 0 the
 * way `finite` does would be wrong here: it would turn an unmeasurable gesture
 * into a selection, and the safe default for a gesture nobody can measure is to
 * pan rather than to select. `Infinity` elapsed falls out as `false` on its own.
 *
 * A negative `elapsed` — a clock that went backwards between the two events —
 * is treated as 0, which changes no outcome (it was already within the
 * allowance) and keeps the comparison from depending on the sign.
 *
 * Both bounds are inclusive, so a gesture of exactly 10 px or exactly 500 ms is
 * a tap. R4.7 says "at most".
 *
 * @param {{dx: number, dy: number, elapsed: number}} gesture
 *        Travel in CSS pixels and duration in ms, between `pointerdown` and the
 *        matching `pointerup`.
 * @returns {boolean}  `true` only for a gesture that is a selection.
 */
export function isTap(gesture) {
  const dx = gesture?.dx
  const dy = gesture?.dy
  const elapsed = gesture?.elapsed

  if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(elapsed)) {
    return false
  }

  return Math.hypot(dx, dy) <= TAP_SLOP_PX && Math.max(0, elapsed) <= TAP_MAX_MS
}
