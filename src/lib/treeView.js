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
 *   symmetric tree is symmetric about `x = 0`. A node's circle is drawn centred
 *   on its own origin, so the root's circle spans `±AVATAR.root` on both axes,
 *   and its labels hang below it.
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
 * layout units between the outermost node origins, and a little more once the
 * outermost circles and labels are counted. Fitting that into a 1280 px
 * viewport needs a zoom of about 0.1, far below the 0.2 floor the zoom range
 * imposes. So "the tree is too big to fit" is the *normal* case for the admin
 * screen, not an edge case, and `computeFit` reports it explicitly through
 * `fitted: false` rather than quietly returning a transform that leaves the
 * root off screen.
 */

import { MEMBER_STATUS_LABELS } from './status'

/**
 * Pixel box reserved per node by `react-d3-tree`'s layout.
 *
 * `y` is the distance between generations. It has to hold a circle, the two
 * labels under it and the elbow below those, with the elbow's crossbar well
 * clear of the names: at 165 the crossbar sits at least 30 units below the
 * lowest name, under the larger root circle as well.
 */
export const NODE_SIZE = { x: 160, y: 165 }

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

/** Minimum clearance the root circle keeps from every viewport edge, in px. */
export const ROOT_CLEARANCE = 8

/**
 * Circle geometry, in the node's own coordinate space (equivalently, at zoom
 * 1). Each circle is centred on its node's origin. Radii are the OUTER edge,
 * ring included: a member is a 64 px circle, the root an 80 px one.
 */
export const AVATAR = { member: 32, root: 40, ring: 3 }

/**
 * Where the two labels sit under a circle, measured down from its bottom edge,
 * and how far below the second label the connector starts.
 *
 * `code` and `name` are text baselines. `descent` is how far glyphs reach below
 * the 11 px name's baseline; `stemGap` is the clear space left under that
 * before the line to the children begins, so the line never touches a name.
 */
export const LABEL = { code: 18, name: 33, descent: 4, stemGap: 8 }

/** Font sizes of the two labels, in layout units. */
export const LABEL_FONT = { code: 12, name: 11 }

/** Names longer than this many characters are cut and end in an ellipsis. */
export const NAME_MAX_CHARS = 16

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
 * stays on when nothing ever can be: default zoom, the root circle centred
 * horizontally and sitting just below the top edge.
 *
 * This is deliberately the same state as the "cannot measure" fallback, so the
 * degenerate case is not a special branch anywhere — it is simply the first
 * pass never being superseded by a measured fit.
 *
 * The vertical offset is derived rather than hard-coded: the root circle's
 * scaled radius puts its *top* edge exactly `FIT_MARGIN` below the viewport
 * top, which keeps the root's clearance correct at any zoom instead of only at
 * the default one.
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
      y: FIT_MARGIN + AVATAR.root * scale,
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
 * clamped to keep the root circle, which sits at layout `(0, 0)`, inside the new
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

  const halfW = AVATAR.root * zoom
  const halfH = AVATAR.root * zoom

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
 * Shorten a name for the line under a circle: a long name keeps its first
 * `max` characters and gains one '…'. The full name is always available in the
 * hover card and the circle's accessible name, so nothing is lost by cutting it
 * here.
 *
 * A name only one character over `max` is shown whole: the ellipsis would take
 * that character's place, so cutting it would hide a letter and save no width.
 * Either way no drawn name is wider than `max + 1` characters.
 *
 * Counts characters (code points), not UTF-16 units, so a name is never cut
 * through the middle of a character outside the Basic Multilingual Plane.
 * Surrounding whitespace is dropped first, and a space left at the cut is not
 * kept in front of the ellipsis.
 *
 * @param {unknown} text
 * @param {number} [max=NAME_MAX_CHARS]
 * @returns {string}  `''` for a non-string or blank name.
 */
export function truncateName(text, max = NAME_MAX_CHARS) {
  if (typeof text !== 'string') return ''

  const chars = Array.from(text.trim())
  const limit = isPositive(max) ? Math.floor(max) : NAME_MAX_CHARS
  if (chars.length <= limit + 1) return chars.join('')

  return chars.slice(0, limit).join('').trimEnd() + ELLIPSIS
}

/* -------------------------------------------------------------------------- */
/* Circles and connectors                                                     */
/* -------------------------------------------------------------------------- */

/**
 * The three looks a member circle can have.
 *
 * Anything that is not `active` or `blocked` is drawn as pending, which is the
 * same fallback the account menu's status badge uses: the one other status a
 * member row can hold is `inactive`, and it is the safe reading of an unknown
 * one too, since it claims nothing the member has not done.
 *
 * @param {unknown} status
 * @returns {'active'|'pending'|'blocked'}
 */
export function statusTone(status) {
  if (status === 'active') return 'active'
  if (status === 'blocked') return 'blocked'
  return 'pending'
}

/**
 * The status as a word, for the hover card and the accessible name, so the
 * circle's colour is never the only place it is stated.
 *
 * @param {unknown} status
 * @returns {string}
 */
export function statusText(status) {
  return MEMBER_STATUS_LABELS[status] ?? MEMBER_STATUS_LABELS.inactive
}

/** Outer radius of a node's circle: the tree's own root is drawn larger. */
export function avatarRadius(node) {
  return node?.kind !== 'vacant' && node?.depth === 0 ? AVATAR.root : AVATAR.member
}

/**
 * Baselines of the two labels under a node's circle, in its own coordinates.
 *
 * @returns {{code: number, name: number}}
 */
export function labelBaselines(node) {
  const radius = avatarRadius(node)
  return { code: radius + LABEL.code, name: radius + LABEL.name }
}

/**
 * Where a node's connector to its children begins: below its labels, not at
 * the circle's edge.
 *
 * The labels are centred under the circle, so a line leaving the bottom of the
 * circle would run straight through the Member ID and the name. Starting it
 * `LABEL.stemGap` under the name is what keeps every line off every label.
 */
export function stemStart(node) {
  return labelBaselines(node).name + LABEL.descent + LABEL.stemGap
}

/**
 * The elbow connector between a parent and one child, for `react-d3-tree`'s
 * `pathFunc`.
 *
 * Down from under the parent's labels to a crossbar halfway, across to the
 * child, and down onto the top of the child's circle. The library's own "step"
 * path joins the two node centres, which only looked right while opaque cards
 * hid both ends.
 *
 * Coordinates that are not numbers are treated as 0, so a malformed link draws
 * a short stray line instead of a `NaN` path the browser rejects.
 *
 * @param {{source: {x: number, y: number, data?: object},
 *          target: {x: number, y: number, data?: object}}} link
 *        A `d3-hierarchy` link, as `react-d3-tree` hands it over.
 * @returns {string}  SVG path data.
 */
export function linkPath(link) {
  const sx = finite(link?.source?.x)
  const sy = finite(link?.source?.y)
  const tx = finite(link?.target?.x)
  const ty = finite(link?.target?.y)

  const start = sy + stemStart(link?.source?.data)
  const end = ty - avatarRadius(link?.target?.data)
  const bar = start + (end - start) / 2

  return `M${sx},${start} V${bar} H${tx} V${end}`
}

/**
 * One leg's team size as shown in the hover card: `12`, or `12+` when the
 * count stops at the levels that were fetched and there may be more below.
 *
 * @param {{count: number, partial?: boolean}|null|undefined} leg
 * @returns {string}
 */
export function formatTeamCount(leg) {
  const count = Number.isFinite(leg?.count) && leg.count > 0 ? Math.floor(leg.count) : 0
  return leg?.partial ? `${count}+` : String(count)
}

/**
 * The accessible name for a node: `"<Name>, <Member ID>, <status>"` for a
 * member, so the status that the circle's colour shows is also spoken.
 *
 * The name is the full, untruncated one, so a circle whose drawn name was
 * shortened is still identifiable to a screen reader. A blank name is left out
 * rather than announced as an empty field.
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

  const name = blank(node.fullName) ? '' : node.fullName.trim()
  // `name` is the builder's display key (the member code for a member node),
  // so it stands in when the code itself is missing.
  const code = blank(node.memberCode) ? (blank(node.name) ? '' : node.name) : node.memberCode

  const parts = [name, code].filter(Boolean)
  if (parts.length === 0) return 'Tree node'

  return [...parts, statusText(node.status)].join(', ')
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
