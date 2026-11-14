# Design Document

## Overview

Two problems, one component. `src/components/member/TreeChart.jsx` draws the genealogy for both
`/dashboard/tree` and `/admin/tree`. Members press its `⤢` control expecting the tree to open large
and instead get a zoom reset, and every label on every card renders as heavy near-black type no
matter what weight the source asks for.

The second problem turned out to have a cause that is not about font weight at all, and the
investigation is recorded in full below because the fix is unobvious and a future reader will
otherwise "correct" it back. The short version: `react-d3-tree` paints a 2 px black **stroke** on our
label text through CSS inheritance. Changing `fontWeight` cannot fix it.

The work splits into four changes, in rough order of risk:

| # | Change | Where |
|---|---|---|
| 1 | Stop the inherited stroke; move all chart paint onto palette tokens | `src/index.css`, `TreeChart.jsx` |
| 2 | Add a pure fit-to-view calculator and a node-label layout helper | `src/lib/treeView.js` (new) |
| 3 | Add a reusable modal primitive (portal, focus trap, scroll lock, Escape, route-change close) | `src/components/ui/Modal.jsx` (new) |
| 4 | Wire the Expand_Control and Expanded_View into the chart; add a lazy-load error boundary | `TreeChart.jsx`, `src/components/ui/LazyBoundary.jsx` (new) |

Deliberately **not** in scope, to keep the change small:

- `src/lib/tree.js` is untouched. The hierarchy builders and `summarise` already do their job.
- No data layer change. The Expanded_View draws the `data` prop it was already given (R1.3).
- `TreeChart.jsx` **stays** at `src/components/member/TreeChart.jsx`. Moving it to a shared folder
  would be tidier — it is imported by `admin/NetworkTree.jsx` via `lazy(() => import('../member/TreeChart'))`
  — but a move touches two import sites and the lazy-chunk boundary for zero behavioural gain.
  R8.1 is about one component serving both screens, which is already true. Recorded as a known wart
  rather than fixed here.
- The hand-rolled overlay in `admin/MemberList.jsx` is **not** migrated to the new `Modal`. It should
  be, eventually; doing it now doubles the review surface. See "Deferred" at the end.

### Research findings

Four things were checked in the installed code before this design was written. All four changed the
design.

**Finding 1 — the heavy text is a painted stroke, not a font weight.** `node_modules/react-d3-tree/lib/cjs/globalCss.js`
is a template string that `Tree/index.js:479` renders as a live `<style>` element inside the
component. It declares:

```css
.rd3t-node      { cursor: pointer; fill: #777; stroke: #000; stroke-width: 2; }
.rd3t-leaf-node { cursor: pointer; fill: transparent; stroke: #000; stroke-width: 1; }
```

`Node/index.js` (its `render`) wraps **every** custom node in a `<g>` carrying `rd3t-node` (branch) or
`rd3t-leaf-node` (leaf), and our `renderNode` output is a child of that `<g>`. `stroke` and
`stroke-width` are *inherited* SVG presentation properties. Our `<text>` elements set `fill` but
declare no stroke at all, so they inherit `stroke: #000; stroke-width: 2`. A 2 px stroke centred on
the outline of an 11–12 px Inter glyph floods the counters and swallows the fill: the result is
near-black and visibly heavier than any face.

The decisive evidence is that *both* labels look equally heavy. The member code is drawn at
`fontWeight={600}` and the member name at the default 400, yet the deployed screenshots show no
difference between them. A font-weight explanation cannot produce that; a uniform 2 px stroke can.
The rects look correct precisely because they *do* set `stroke` and `strokeWidth` explicitly and so
never inherit.

`.rd3t-label__title { font-weight: bolder }` is a red herring — those classes belong to the library's
`DefaultNodeElement`, which `renderCustomNodeElement` replaces.

**Finding 2 — a Tailwind utility cannot override the library on the same element.** Tailwind v4 emits
utilities inside a real `@layer utilities`. The library's rules are injected **unlayered**, and
unlayered declarations win over layered ones regardless of specificity or source order. This matters
in exactly one place: the link `<path>`, where `Link/index.js:125` builds `['rd3t-link', pathClassFunc(...)]`,
so `.rd3t-link { stroke: #000 }` and any utility class land on the *same* element — and the utility
loses. (It does **not** matter for our `<text>`, because `.rd3t-node` matches an *ancestor*; a
declaration on the element itself always beats an inherited value, whatever the layers.)

Related: the existing `pathClassFunc={() => 'jeevon-tree-link'}` is dead. A repo-wide search finds
`jeevon-tree-link` only at that one call site — no rule has ever existed for it. Every link in both
trees is currently stroked `#000`.

**Finding 3 — the font is fine.** `index.html` loads Inter as a variable font over `wght@300..700`, so
real 400 and 500 faces exist and no browser synthesis occurs. `src/index.css` already sets
`font-synthesis-weight: none` on `body`, which inherits into the SVG. R6.8 therefore needs no new
mechanism; it needs a test that pins the existing one.

**Finding 4 — jsdom 29.1.1 (the version this project tests against) implements almost none of the
browser APIs this feature would lean on.** Probed directly:

| API | Present in jsdom 29.1.1 |
|---|---|
| `HTMLDialogElement.prototype.showModal` / `.close` | no |
| `<dialog>` Escape → `cancel`/`close` events | no |
| `inert` property reflection | no (`setAttribute('inert', '')` still works) |
| `SVGGraphicsElement.prototype.getBBox` | no |
| `ResizeObserver` | no |
| `window.visualViewport` | no |

This finding alone decides the modal mechanism (see Architecture) and forces the fit-to-view maths to
be split into a pure, measurement-free calculator plus a thin measuring adapter.

**Finding 5 — the layout extent of these trees is analytically exact.** `buildTree`/`buildNetworkTree`
synthesise a `vacant` child into every empty slot down to `maxDepth`, so wherever real members exist
the hierarchy is a *perfect* binary tree. Running `d3-hierarchy`'s `tree()` with this project's
`nodeSize={x:160,y:140}` and `separation={siblings:1.15,nonSiblings:1.35}` reproduces a closed form
to within floating-point error:

```
spanX(D) = 160 × (1.15 × 2^(D−1) + 1.35 × (2^(D−1) − 1))      spanY(D) = 140 × D
```

| D | leaves | root x | measured spanX | formula | spanY |
|---|---|---|---|---|---|
| 0 | 1 | 0 | 0 | 0 | 0 |
| 1 | 2 | 0 | 184 | 184 | 140 |
| 4 | 16 | 0 | 2 984 | 2 984 | 560 |
| 6 | 64 | 0 | 12 584 | 12 584 | 840 |
| 10 | 1 024 | 0 | 204 584 | 204 584 | 1 400 |

Two consequences shape the design. The root sits at layout `(0, 0)` and the tree is symmetric about
`x = 0`, which is why the existing `translate = { x: width/2, y: 90 }` centres it. And the admin
default of 6 levels spans 12 584 units: on a 1280 px viewport that needs zoom ≈ 0.098, below the 0.2
floor. **R2.3 is the normal case for the admin screen, not an edge case** — it must be built first,
not bolted on.

The formula is *not* used as the production extent source, because it only holds for perfect trees
and a member with a sparse downline gets terminal `vacant` nodes that stop the recursion early.
Measurement is the production path; the formula's value is as a test oracle (see Testing Strategy).

## Architecture

### Module layout

```mermaid
graph TD
  TV["member/TreeView.jsx<br/>(host)"] --> LB
  NT["admin/NetworkTree.jsx<br/>(host)"] --> LB
  LB["ui/LazyBoundary.jsx<br/>catches chunk failure, offers retry"] --> TC
  TC["member/TreeChart.jsx<br/>owns inline chart + expand state"]
  TC --> CH["TreeCanvas<br/>(in TreeChart.jsx)<br/>react-d3-tree + node renderer"]
  TC --> MD["ui/Modal.jsx<br/>portal, focus trap, scroll lock,<br/>Escape, route-change close"]
  MD --> CH
  TC --> TVW["lib/treeView.js<br/>computeFit, fitContentBox,<br/>truncateLabel, nodeAccessibleName"]
  CH --> TVW
  CSS["index.css<br/>.jeevon-tree override block"] -.paints.-> CH
```

`TreeChart` renders `TreeCanvas` twice — once inline, once inside `Modal` when expanded — from the
same `data` prop. One component, one node renderer, one set of paint rules, which is what R1.3 (same
hierarchy, zero extra requests), R6.6 (same typography in both) and R8.1 (no host-specific prop) all
reduce to.

### Decision: portal + manual focus management, not native `<dialog>`

A native `<dialog>` with `showModal()` would give focus containment, Escape, the top layer and
background inertness for free, and on the live site it is the better primitive. It is rejected here
for one reason: jsdom 29.1.1 has no `showModal` (Finding 4). Choosing it would mean stubbing
`showModal`/`close` in the test setup and then asserting against the stub — the focus trap and
Escape handling of Requirement 9, the part most likely to regress, would have **no** real coverage.

Requirement 9 is six acceptance criteria about focus and assistive technology. A mechanism whose
correctness cannot be tested in this project's harness is the wrong mechanism for it. So:
`createPortal` into `document.body`, with explicit focus save/restore, an explicit Tab cycle, an
explicit Escape listener and explicit background hiding — all plain JS that jsdom runs faithfully.

The existing overlay in `admin/MemberList.jsx` is **not** the pattern to copy. It is a `fixed inset-0`
div with `role="dialog" aria-modal="true"` and a backdrop button, and it has no focus trap, no focus
restore, no scroll lock and no background hiding. It satisfies none of R3.4, R3.5, R9.2, R9.3, R9.6 or
R9.7. A small shared `Modal` primitive is introduced instead, so the second modal in this codebase
pays the cost once and `MemberList` can adopt it later.

### What `Modal` owns

| Concern | Mechanism | Requirement |
|---|---|---|
| Full viewport, above everything | `createPortal` to `document.body`; `position: fixed; inset: 0`; `width: 100vw; height: 100dvh` | R2.1, R9.4 |
| Dynamic viewport on mobile | `100dvh`, plus a `visualViewport` resize listener when the API exists | R4.9 |
| Dialog semantics | `role="dialog"`, `aria-modal="true"`, `aria-label` from the caller | R9.1 |
| Initial focus | focus the close control in a post-paint effect | R9.2 |
| Focus trap | `keydown` on the panel: Tab/Shift+Tab cycle over the live focusable list | R9.3 |
| Focus recovery | `focusin` on `document`: if the target is outside the panel, refocus the close control | R9.7 |
| Focus restore | capture `document.activeElement` on open; restore on close, with a caller-supplied fallback | R3.4, R3.7 |
| Escape | `keydown` on the panel (not `document`), so it only fires when focus is inside | R3.3 |
| Background hidden from AT | `aria-hidden="true"` **and** `inert` on every body child except the portal node | R9.6, R9.4 |
| Scroll lock + restore | record `window.scrollX/scrollY`, set `body { overflow: hidden }`, restore on close, clamped to the document's current maximum | R3.5, R3.9, R4.2 |
| Close on route change | `useLocation()`; a `useEffect` on `location.key` calls `onClose` | R3.6 |
| No history entry | the Expanded_View is component state, never a route or `history.pushState` | R3.8 |

Two of these deserve a note. **Escape is bound to the panel, not the document**, because R3.3 says
"while keyboard focus is inside the Expanded_View" — with a focus trap those are the same set, but
binding to the panel makes the requirement true by construction rather than by coincidence.

**Background hiding uses both `aria-hidden` and `inert`.** `inert` alone is the correct modern answer
and handles pointer events and focus too, but jsdom does not reflect it, so a test cannot observe its
*effect*; `aria-hidden` is what the R9.6 test asserts. Setting both costs one line and means the
browser gets the right behaviour while the harness gets an observable signal. The sibling-walk is
restricted to direct children of `<body>` and skips the portal container, and every attribute it adds
is recorded so cleanup restores exactly the prior state (an element that already had `aria-hidden` is
left with it).

### Decision: measure the rendered layout, do not predict it

R2.2 wants initial zoom and pan such that every node box, border and label sits inside the viewport
with ≥ 16 px clearance. Two ways to get the content extent:

1. **Analytically**, from depth and leaf count (Finding 5). Exact for perfect trees, wrong for sparse
   ones, and silently wrong — Reingold–Tilford can push unequal subtrees further apart than the
   separation values alone predict.
2. **By measurement.** `react-d3-tree` draws every node into a single `<g class="rd3t-g">`. Calling
   `getBBox()` on that group returns the union of everything drawn — cards, borders and labels — in
   *layout* coordinates, because `getBBox` reports a box in the element's own user space, before its
   own transform. That is precisely the box R2.2 talks about, including the "border and every label"
   clause, with no formula to get wrong.

Measurement wins. The fit therefore runs in two passes: open at a provisional transform, then on the
next animation frame measure and set the real one. The provisional transform is deliberately chosen
to be the **R2.8 fallback state** (default zoom 0.7, root centred horizontally), so the degenerate
path is not a special case — it is just the first pass never being superseded.

The measurement is confined to one adapter function, `readContentBox(container)`, which returns
`null` whenever it cannot produce a box with positive width and height (no `.rd3t-g`, no `getBBox`,
zero-size container — all true in jsdom). Everything downstream of it is pure.

### Control flow on open and close

```mermaid
sequenceDiagram
  participant U as User
  participant TC as TreeChart
  participant M as Modal
  participant C as TreeCanvas (expanded)

  U->>TC: activate Expand_Control
  TC->>TC: snapshot inline {zoom, translate} from viewRef (R1.6)
  TC->>TC: setExpanded(true) — ignored if already true (R1.8) or data empty (R1.7)
  TC->>M: mount via portal
  M->>M: record activeElement + scroll offsets; lock scroll; hide background
  M->>C: render with provisional fit (zoom 0.7, root centred) — R2.8
  M->>M: focus close control (R9.2)
  C-->>C: rAF: readContentBox() -> computeFit() -> set zoom/translate (R2.2 / R2.3)
  U->>C: drag / wheel / pinch -> onUpdate keeps live transform in a ref
  U->>C: tap node -> onSelect(node) once (R5.1), view unchanged (R5.4)
  U->>M: Escape, or close control, or route change
  M->>M: unhide background; unlock scroll; restore offsets (clamped)
  M->>TC: onClose()
  TC->>TC: setExpanded(false); restore the inline snapshot (R1.6)
  TC->>TC: focus Expand_Control, else inline panel, else nothing (R3.4 / R3.7)
```

### Paint: how colours and weights actually land

R6.4 and R8.5 require every colour to equal a Palette_Token value, and the seven hex literals in
`TreeChart.jsx` (`#3f5a3c`, `#8a8f84`, `#9aa093`, `#aab0a2`, `#dce3d7`, `#eef3ec`, `#8aa786`) match
none of them. Three mechanisms were considered:

| Mechanism | Verdict |
|---|---|
| Tailwind `fill-*` / `stroke-*` classes on the SVG elements | Works for `<text>` and `<rect>`, **fails for the link `<path>`** where the unlayered `.rd3t-link` wins (Finding 2). Also unobservable in jsdom, which loads no CSS. |
| Inline `style={{ fill: 'var(--color-sage-700)' }}` | Wins the cascade everywhere it is applied, but cannot reach the link `<path>` — `react-d3-tree` exposes `pathClassFunc` and no style hook. |
| **One scoped CSS block in `src/index.css`, keyed on a `.jeevon-tree` root class** | Reaches every element including the link, defeats the unlayered rules by specificity, and keeps all seven values in the one file where the tokens live. **Chosen.** |

`TreeChart`'s container div gains `className="jeevon-tree …"`. `src/index.css` gains an **unlayered**
block (outside `@layer`, so it sits in the same layer as the library's injected rules, where
specificity decides):

```css
/* react-d3-tree injects its stylesheet as a live <style> element inside the
   component (lib/cjs/globalCss.js, rendered at Tree/index.js:479). Those rules
   are UNLAYERED, so they beat anything in Tailwind's @layer utilities — a
   `stroke-sand` class on a link path loses to `.rd3t-link`. They are therefore
   overridden here, unlayered too, by raising specificity with .jeevon-tree.
   
   The one that matters: .rd3t-node sets `stroke: #000; stroke-width: 2` on the
   <g> that wraps every custom node, and stroke is an INHERITED SVG property, so
   every label inherited a 2px black outline. That, not font-weight, is why node
   text rendered as heavy near-black glyphs. */
.jeevon-tree .rd3t-node,
.jeevon-tree .rd3t-leaf-node {
  fill: none;
  stroke: none;
  stroke-width: 0;
}

.jeevon-tree .rd3t-link,
.jeevon-tree .rd3t-link.jeevon-tree-link {
  fill: none;
  stroke: var(--color-sand);
  stroke-width: 1.5;
}

/* Belt and braces for R6.5/R6.7: even if a future library version strokes text
   directly, a label never carries a stroke and never exceeds Normal_Weight. */
.jeevon-tree .jeevon-tree-label {
  stroke: none;
  stroke-width: 0;
  paint-order: fill;
  font-family: inherit;
}
.jeevon-tree .jeevon-tree-label--code { font-weight: 500; fill: var(--color-sage-700); }
.jeevon-tree .jeevon-tree-label--name { font-weight: 400; fill: var(--color-muted); }
.jeevon-tree .jeevon-tree-label--slot { font-weight: 500; fill: var(--color-muted); }
.jeevon-tree .jeevon-tree-label--leg  { font-weight: 400; fill: var(--color-muted); }

.jeevon-tree .jeevon-node-card        { fill: var(--color-ivory);   stroke: var(--color-sand); stroke-width: 1; }
.jeevon-tree .jeevon-node-card--root  { fill: var(--color-sage-50); stroke: var(--color-sage-400); stroke-width: 1.5; }
.jeevon-tree .jeevon-node-card--vacant{ fill: var(--color-cream);   stroke: var(--color-sage-200); stroke-width: 1; stroke-dasharray: 4 4; }
.jeevon-tree .jeevon-node-card--selected { stroke-width: 2.5; }
.jeevon-tree .jeevon-node-card--member.jeevon-node-card--selected { fill: var(--color-sage-100); }
.jeevon-tree .jeevon-node-card--vacant.jeevon-node-card--selected { fill: var(--color-sage-50); }
```

Note the two belt-and-braces details. The redundant-looking `.rd3t-link.jeevon-tree-link` selector
exists so the override still wins if a future `react-d3-tree` raises its own specificity, and it
finally gives the dead `jeevon-tree-label`-era class a purpose. `paint-order: fill` makes any stroke
that does sneak in paint *under* the fill rather than thickening the glyph edge.

Node text keeps **no** `fill` or `fontWeight` attribute in JSX; both come from these classes. The
member code moves from weight 600 to 500 — 600 is outside Normal_Weight (R6.1) — and with the stroke
gone, 500 reads as emphasis rather than shouting.

Contrast, for R6.4: `--color-sage-700` (`#455b44`) on `--color-ivory` (`#fcfaf7`) is ≈ 7.4:1, and
`--color-muted` (`#7c8377`) on ivory is ≈ 3.9:1; on `--color-cream` (`#f5f1ea`) muted is ≈ 3.7:1. All
clear the 3:1 floor.

Chart **controls** are ordinary HTML buttons in our own DOM, untouched by the library's stylesheet, so
they keep using normal Tailwind utilities (`bg-ivory`, `text-ink`, `border-sand`) and the existing
`app-shell` palette test already governs them once its regex is widened.

## Components and Interfaces

### `src/lib/treeView.js` (new, pure)

No React, no DOM. This is where the arithmetic lives so it can be property-tested in the `unit`
project.

```js
/** Geometry the chart is laid out with. Single source of truth for both the
 *  component and the test oracle. */
export const NODE_SIZE = { x: 160, y: 140 }
export const SEPARATION = { siblings: 1.15, nonSiblings: 1.35 }
export const ZOOM_RANGE = { min: 0.2, max: 2 }
export const DEFAULT_ZOOM = 0.7
export const ZOOM_STEP = 0.2
export const FIT_MARGIN = 16          // R2.2
export const ROOT_CLEARANCE = 8       // R2.3, R7.4

/** Card geometry, in the node's own coordinate space (R7.1 "at zoom 1"). */
export const CARD = {
  member: { width: 124, height: 48 },
  vacant: { width: 116, height: 44 },
}
export const LABEL_CLEARANCE = { x: 6, y: 2 }   // R7.1, R7.5

/**
 * Clamp a zoom value into ZOOM_RANGE.
 * @param {number} value
 * @returns {number}
 */
export function clampZoom(value)

/**
 * The fit transform for a content box inside a viewport.
 *
 * Returns the zoom and the react-d3-tree `translate` that places `content`
 * centred in `viewport` with `margin` px of clearance, zoom clamped to
 * ZOOM_RANGE. When the clamp bites (the tree is too wide to fit even at the
 * minimum zoom — the normal admin case at 6+ levels), `fitted` is false and the
 * transform instead centres the content box's horizontal centre and aligns its
 * top edge `margin` px below the viewport top, which is the R2.3 contract.
 *
 * Pure. No DOM. `viewport` of zero width or height yields `null` so the caller
 * can take the R2.8 path.
 *
 * @param {{x: number, y: number, width: number, height: number}} content
 *        Bounding box of everything drawn, in layout coordinates.
 * @param {{width: number, height: number}} viewport  CSS pixels.
 * @param {object} [options]
 * @param {number} [options.margin=FIT_MARGIN]
 * @returns {{zoom: number, translate: {x: number, y: number}, fitted: boolean}|null}
 */
export function computeFit(content, viewport, { margin = FIT_MARGIN } = {})

/**
 * The R2.8 / provisional transform: default zoom, root box centred horizontally
 * and placed below the top edge. Depends on nothing but the viewport width.
 *
 * @param {{width: number, height: number}} viewport
 * @param {number} [zoom=DEFAULT_ZOOM]
 * @returns {{zoom: number, translate: {x: number, y: number}}}
 */
export function rootCentredTransform(viewport, zoom = DEFAULT_ZOOM)

/**
 * Re-centre on the same content without changing the zoom, for a zoom-button
 * press or a viewport resize (R2.5 "leave the current zoom value unchanged").
 *
 * @param {{zoom: number, translate: {x: number, y: number}}} view
 * @param {{width: number, height: number}} from  viewport before
 * @param {{width: number, height: number}} to    viewport after
 * @returns {{zoom: number, translate: {x: number, y: number}}}
 */
export function reanchor(view, from, to)

/**
 * Shorten a label to fit a card, appending a single ellipsis when it does not.
 *
 * Width is estimated as `text.length * fontSize * AVG_GLYPH_RATIO`; the chart
 * has no text-measurement API inside an SVG it has not yet drawn, and an
 * over-estimating ratio keeps R7.2 satisfied (the drawn string is never wider
 * than the available width) at the cost of occasionally truncating a character
 * early. Returns the input unchanged when it already fits.
 *
 * @param {string} text
 * @param {{fontSize: number, available: number}} box
 * @returns {string}  Never longer than `text`; ends with '…' iff shortened.
 */
export function truncateLabel(text, box)

/**
 * The accessible name for a node card: the FULL untruncated name plus the code
 * for a member (R7.3), the code alone when the name is blank (R7.6, R7.7), and
 * the slot wording for a vacant node.
 *
 * @param {object} node  A node from the built hierarchy.
 * @returns {string}  Always non-empty.
 */
export function nodeAccessibleName(node)
```

`computeFit`'s body, stated once so the implementation has nothing to invent:

```
if (viewport.width <= 0 || viewport.height <= 0) return null
if (content.width <= 0 || content.height <= 0) return null

const usableW = Math.max(1, viewport.width  - 2 * margin)
const usableH = Math.max(1, viewport.height - 2 * margin)
const raw     = Math.min(usableW / content.width, usableH / content.height)
const zoom    = clampZoom(raw)
const fitted  = raw >= ZOOM_RANGE.min          // false => R2.3 path

const cx = content.x + content.width  / 2
const cy = content.y + content.height / 2

return {
  zoom,
  fitted,
  translate: fitted
    ? { x: viewport.width / 2 - cx * zoom, y: viewport.height / 2 - cy * zoom }
    // Too big even at min zoom: centre horizontally, pin the top edge so the
    // root is visible and on screen, and let the user pan for the rest.
    : { x: viewport.width / 2 - cx * zoom, y: margin - content.y * zoom },
}
```

The `fitted: false` branch keeps the horizontal centring (so the root, which sits at layout `x = 0`
and is the horizontal centre of a symmetric tree, lands within R2.3's 8 px of the viewport midpoint)
and gives up only on vertical fit. Panning is unrestricted — `react-d3-tree`'s d3-zoom has no
`translateExtent` — which is R2.3's "permit panning far enough".

### `src/components/ui/Modal.jsx` (new)

```jsx
/**
 * A modal dialog: portal, focus trap, scroll lock, Escape, route-change close.
 *
 * @param {object}   props
 * @param {string}   props.label            Accessible name (R9.1).
 * @param {() => void} props.onClose
 * @param {string}   [props.closeLabel='Close']  Accessible name of the close control.
 * @param {() => HTMLElement|null} [props.restoreFocusTo]
 *        Called on close to pick where focus goes. Falls back to the element
 *        focused at open time, then to no change (R3.4, R3.7).
 * @param {string}   [props.className='']
 * @param {React.ReactNode|((api: {viewport: {width: number, height: number}}) => React.ReactNode)} props.children
 *        A function child receives the live viewport box, so the content can
 *        fit itself without measuring the window again.
 */
export default function Modal({ label, onClose, closeLabel = 'Close', restoreFocusTo, className = '', children })
```

Implementation notes that are requirements, not taste:

- The close control is the **first** focusable element in the panel, so R9.2's initial focus and
  R9.3's Tab cycle agree without extra ordering logic.
- The focusable list is recomputed on each Tab, not cached. Node cards come and go with zoom and the
  hierarchy can change under the view (R5.6).
- Escape and Tab handlers call `preventDefault()`; Space on the close control is handled by the
  native button, and Space on a node card is handled by the node renderer with `preventDefault()`
  (R9.5).
- `onClose` is read through a ref inside the listeners so an unstable callback prop cannot detach
  them mid-open.
- The route-change effect depends on `location.key` and skips its first run, so opening does not
  immediately close. It calls `onClose` in an effect, never during render, so the route change is
  not blocked or deferred (R3.6).
- Viewport size comes from `window.visualViewport` when present and `window.innerWidth/innerHeight`
  otherwise, debounced on a trailing edge so R2.5's and R4.5's windows (300 ms, 500 ms) are met with
  margin.

### `src/components/ui/LazyBoundary.jsx` (new)

R8.7 needs a lazy chunk failure to surface as a message plus a working retry. There is no error
boundary anywhere in the codebase today, and `Suspense` alone cannot catch a rejected `import()`.

```jsx
/**
 * Error boundary for a `React.lazy` chunk, with retry.
 *
 * A failed dynamic import is cached by the browser as a rejected module, so
 * retrying must remount the lazy component with a fresh key AND the host must
 * re-issue the import; `onRetry` bumps a counter the host uses as `key`.
 *
 * @param {object} props
 * @param {string} props.message   What failed to load.
 * @param {React.ReactNode} props.children
 */
export default class LazyBoundary extends React.Component  // componentDidCatch
```

Both hosts wrap their `<Suspense>` in it. "Keep the remaining controls usable" (R8.7) falls out of
the boundary sitting *inside* the panel, below the depth selector and the Refresh button, rather than
around the whole screen.

### `src/components/member/TreeChart.jsx` (rewritten)

The props contract is unchanged and R8.2-conformant:

```jsx
/**
 * @param {object} props
 * @param {object|null} props.data        Built hierarchy root.
 * @param {(node: object) => void} [props.onSelect]
 */
export default function TreeChart({ data, onSelect })
```

`data` and `onSelect` are the only props; `onSelect` is optional and already defaulted at every call
site through `onSelect?.(…)`. No host-specific prop is added, which is R8.1 and R8.2 by construction.

Internals:

- `TreeChart` holds `expanded`, `selectedId` and two `viewRef`s (one per surface). It renders the
  inline `TreeCanvas` always, and `<Modal><TreeCanvas …/></Modal>` when `expanded`.
- The inline `viewRef` is **not** written while expanded, which is R1.6: the snapshot is simply never
  disturbed. On close, `zoom`/`translate` state is re-set from it.
- `TreeCanvas` owns one surface: its container ref, its measured viewport, its controls, its
  `zoom`/`translate` state and its `onUpdate` live-transform ref. The inline and expanded instances
  therefore cannot leak transforms into each other.
- `const canExpand = Boolean(data)` drives `disabled` on the Expand_Control (R1.7). A `disabled`
  button is exposed as such to assistive technology and is not activatable, which covers both halves
  of R1.7.
- `setExpanded(true)` is idempotent, so R1.8 needs no guard beyond React's own bail-out; the
  snapshot write is skipped when already expanded so the retained view cannot be overwritten.
- The control stack renders four controls inline — zoom in, zoom out, reset, expand (R1.4) — and
  three inside the Expanded_View — zoom in, zoom out, reset (R2.6). Expand is absent when expanded;
  `Modal` supplies the close control.
- Every control is `size-11` (44 px) with `gap-2` (8 px) between them, satisfying R4.3 and R4.6
  without a media query. The expanded control stack adds
  `padding: env(safe-area-inset-top) env(safe-area-inset-right) …` for R4.4.
- The Reset_Control inside the Expanded_View recomputes the fit for the current viewport rather than
  restoring a remembered transform (R2.6), so it keeps working after a resize or rotation.

### Node renderer changes

The current renderer fires `onSelect` from a plain `onClick`, which on touch fires after a pan — R4.8
forbids that. Replace with pointer-event bookkeeping on the node `<g>`:

```
onPointerDown: record { id, x, y, t }
onPointerUp:   if same pointer
                 && elapsed <= TAP_MAX_MS (500)
                 && hypot(dx, dy) <= TAP_SLOP_PX (10)   -> onSelect(node)
onPointerCancel / onPointerLeave: discard
onKeyDown Enter|Space: preventDefault(); onSelect(node)
```

`TAP_MAX_MS = 500` and `TAP_SLOP_PX = 10` come straight from R4.7. `onClick` is dropped entirely so a
tap cannot fire twice (R5.1 "exactly once"); pointer events cover mouse, touch and pen. The
`<g>` keeps `role="button"` and `tabIndex={0}`, and its `aria-label` now comes from
`nodeAccessibleName(node)` so truncation never reaches the accessible name (R7.3).

Label placement uses `CARD` and `LABEL_CLEARANCE` from `treeView.js` rather than the current
hand-placed `y` values, and the name label is dropped entirely when the name is blank (R7.6), leaving
the code vertically centred.

### Host screen changes

Both hosts change by about four lines each:

- Wrap the existing `<Suspense>` in `<LazyBoundary message="The tree could not be loaded.">`.
- Nothing else. `TreeView.jsx` already gates on `status !== 'active'` before mounting or importing
  `TreeChart` (R8.6), and both already use `lazy()` (R8.4).
- `admin/NetworkTree.jsx` keeps its `lazy(() => import('../member/TreeChart'))` path.

The hosts' details panels already render from a `selected` state set by `onSelect`, so R5.2 (the last
selection made inside the Expanded_View is what the host shows on close) and R5.5 (no selection
leaves the panel untouched) are already satisfied — the Expanded_View calls the same `onSelect` the
inline chart does, and `TreeChart` never clears it on close.

## Data Models

No database or API change. Three in-memory shapes, two of them new.

### Hierarchy node (existing, unchanged — produced by `src/lib/tree.js`)

```js
// Member
{
  name: 'JEE100001', kind: 'member', memberId: 'uuid', memberCode: 'JEE100001',
  fullName: 'Asha Verma', status: 'active', leg: 'left' | 'right' | null,
  depth: 0, attributes: { Name: 'Asha Verma' },
  children?: [node, node],      // omitted at the depth limit
}

// Vacant slot
{
  name: 'Open', kind: 'vacant', leg: 'left' | 'right',
  depth: 2, parentCode: 'JEE100001', id: 'vacant-JEE100001-left',
}
```

`id` is stable for vacant nodes; member nodes are identified by `memberId`. Selection state is keyed
on `memberId ?? id` — the one derived value this feature adds to the node shape's usage, and the
reason R5.6 (selected node disappears from a changed hierarchy) is implementable as a lookup miss.

### `ContentBox` (new)

The bounding box of everything drawn, in layout coordinates. Produced by `readContentBox`, consumed
by `computeFit`.

```js
{ x: -1554, y: -24, width: 3108, height: 608 }   // member tree at 4 levels
```

`readContentBox(container)` returns `null` rather than a zero box when it cannot measure, so the
R2.8 branch is a null check and never an "is this box plausible" judgement:

```js
function readContentBox(container) {
  const group = container?.querySelector('.rd3t-g')
  if (!group || typeof group.getBBox !== 'function') return null
  let box
  try { box = group.getBBox() } catch { return null }
  if (!box || box.width <= 0 || box.height <= 0) return null
  return { x: box.x, y: box.y, width: box.width, height: box.height }
}
```

### `ViewTransform` (new)

What `react-d3-tree` is driven by and what `onUpdate` reports back.

```js
{ zoom: 0.4, translate: { x: 640, y: 320 } }
```

Held in component state (to drive the controlled props) and mirrored in a ref (to read the live
value after a user gesture, which is why the existing code already keeps `viewRef`). `zoom` is always
within `ZOOM_RANGE`.

### Reference extents

Computed from Finding 5's formula for the depths the two depth selectors offer, as `width = spanX + 124`,
`height = spanY + 48`. The right-hand columns show why R2.3 is the admin default path.

| Levels | Content w × h | Fit zoom @ 1280×800 | Fit zoom @ 390×700 |
|---|---|---|---|
| 2 (member min) | 708 × 328 | 1.76 | 0.53 |
| 4 (member default) | 3 108 × 608 | 0.40 | 0.12 → **0.2 clamped** |
| 6 (admin default) | 12 708 × 888 | 0.098 → **0.2 clamped** | 0.029 → **0.2 clamped** |
| 10 (admin max) | 204 708 × 1 448 | **0.2 clamped** | **0.2 clamped** |

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a
system — essentially, a formal statement about what the system should do. Properties serve as the
bridge between human-readable specifications and machine-verifiable correctness guarantees.*

Twenty properties, after consolidating redundant candidates — twelve criteria were folded into
properties that already subsumed them, rather than given a property each. The acceptance criteria not
represented here are covered by example, edge-case, integration or smoke tests; the Testing Strategy
records which criterion is verified by which kind of test, and why.

### Property 1: Both surfaces draw the same hierarchy

*For any* built hierarchy passed as the `data` prop, the hierarchy the Expanded_View renders is the
same object the Inline_Chart renders, so their node count, parent-child links and per-node member
code, display name and node kind are identical and no data request is issued on expanding.

**Validates: Requirements 1.3**

### Property 2: Expanding and closing round-trips the inline view

*For any* zoom value in the range 0.2 to 2 and any pan coordinates held by the Inline_Chart, opening
the Expanded_View and then closing it restores the Inline_Chart to that same zoom within 0.001 and
the same pan within 1 CSS pixel.

**Validates: Requirements 1.6, 3.2**

### Property 3: Expanding is idempotent

*For any* zoom and pan held while the Expanded_View is open, activating the Expand_Control again
leaves exactly one Expanded_View open with those same zoom and pan values — applying the open
transition twice equals applying it once.

**Validates: Requirements 1.8**

### Property 4: A successful fit puts every node on screen with its margin

*For all* content boxes and viewport sizes for which the required scale is at least the minimum zoom,
the transform returned by `computeFit` maps all four corners of the content box inside the viewport
inset by 16 CSS pixels on every edge.

**Validates: Requirements 2.2**

### Property 5: Zoom never leaves its range

*For all* content boxes and viewport sizes, the zoom value returned by `computeFit` lies within 0.2
to 2 inclusive, and *for all* starting zoom values in that range and any sequence of zoom-in and
zoom-out steps, every intermediate zoom value also lies within that range — with a step at either
bound returning the input zoom and pan exactly.

**Validates: Requirements 2.2, 2.7**

### Property 6: When the clamp bites, the root is still centred and reachable

*For all* content boxes too large to fit a given viewport at the minimum zoom, `computeFit` returns
zoom 0.2, reports the fit as unachieved, and maps the content box's horizontal centre to within 8 CSS
pixels of the viewport's horizontal midpoint.

**Validates: Requirements 2.3**

### Property 7: Re-anchoring preserves zoom

*For all* current views and any pair of before-and-after viewport sizes, `reanchor` returns the
current view's zoom value unchanged.

**Validates: Requirements 2.5, 4.5**

### Property 8: The root keeps its clearance at every width

*For all* container widths of 320 CSS pixels or more, and in both the fitted and the clamped branch
of the fit, the transform places all four corners of the root node's card — border included — inside
the Visible_Bounds with at least 8 CSS pixels of clearance on every edge.

**Validates: Requirements 7.4**

### Property 9: Scroll offsets round-trip, clamped to what the document allows

*For all* recorded scroll offsets and any document extent present at close time, closing the
Expanded_View restores each axis to the recorded offset, or to that axis's maximum available offset
when the recorded offset exceeds it.

**Validates: Requirements 3.5, 3.9**

### Property 10: Tap versus drag is decided by distance and duration alone

*For all* pointer-down and pointer-up position pairs and durations on a node card, the Expanded_View
treats the interaction as a selection exactly when the straight-line distance between the two
positions is at most 10 CSS pixels and the elapsed time is at most 500 milliseconds, and treats it as
a pan — invoking no selection — in every other case.

**Validates: Requirements 4.7, 4.8**

### Property 11: Activating a node card selects it exactly once

*For any* node in any built hierarchy, and for each activation route — a conforming pointer tap, the
Enter key, or the Space key — the Expanded_View invokes `onSelect` exactly once with that same node
object, carrying `memberCode`, `fullName`, `status`, `leg` and `depth` for a member node or `leg`,
`parentCode` and `depth` for a vacant node; for the key routes the event's default action is
suppressed.

**Validates: Requirements 5.1, 9.5**

### Property 12: The last selection made inside the view is the one the host shows

*For any* non-empty sequence of node selections made inside the Expanded_View, the node the
Host_Screen displays in its details panel after the Expanded_View closes is the final element of that
sequence.

**Validates: Requirements 5.2**

### Property 13: At most one card is ever marked as selected

*For any* built hierarchy and any selection state, the number of node cards carrying the selected
marker is exactly one when the selected node is present in the hierarchy and zero when it is not, and
a marked card's styling differs from an unmarked card of the same kind in both outline width and fill
token.

**Validates: Requirements 5.3, 5.6**

### Property 14: Selecting a node does not move the view

*For any* zoom and pan held by the Expanded_View, selecting a node card leaves the Expanded_View open
with that zoom and pan unchanged.

**Validates: Requirements 5.4**

### Property 15: Every colour the chart declares is a declared palette token

*For every* colour-valued declaration the Tree_Chart, the Expanded_View and the chart's stylesheet
block make — node card fill, node card border, label fill, link stroke, control foreground and
background, and the backdrop — the declared value is a reference to a custom property declared in the
`@theme` block of `src/index.css`, no literal hex, rgb or hsl value appears, and every label-on-card
pairing among those tokens has a contrast ratio of at least 3:1.

**Validates: Requirements 6.4, 8.5**

### Property 16: No label inherits a stroke

*For every* node label in any rendered hierarchy, the text element itself carries the declaration that
neutralises stroke — so its computed stroke is none and its computed stroke width is 0 regardless of
what the surrounding `rd3t-node` and `rd3t-leaf-node` rules declare — and no label carries a stroke
attribute of its own.

**Validates: Requirements 6.7, 6.5**

### Property 17: Labels fit their card, and truncation never reaches the accessible name

*For any* member code and any display name, the drawn labels' bounding boxes lie inside the inner edge
of the node card's border with at least 6 units of horizontal and 2 units of vertical clearance and do
not overlap each other, for both the member and the vacant card geometry; a name too wide for that
space is drawn shortened with exactly one trailing ellipsis and an estimated width no greater than the
available width; and the node's accessible name contains the full untruncated name together with the
member code — or the member code alone when the name is absent, empty or only whitespace.

**Validates: Requirements 7.1, 7.2, 7.3, 7.5, 7.7**

### Property 18: Background content is hidden while open and restored exactly

*For any* set of body children and any pre-existing `aria-hidden` and `inert` state on them, opening
the Expanded_View marks every body child except the portal container as hidden from assistive
technology, and closing it restores every one of those children to the exact attribute state it held
before opening.

**Validates: Requirements 9.6**

### Property 19: Focus never leaves the open view

*For any* sequence of Tab and Shift+Tab presses from any starting element inside the open
Expanded_View, the active element after each press is inside the Expanded_View, with Tab from the last
focusable element moving to the first and Shift+Tab from the first moving to the last.

**Validates: Requirements 9.3**

### Property 20: The view names itself after the tree it draws

*For any* built hierarchy, the Expanded_View exposes a dialog role, a modal designation, and a
non-empty accessible name containing the member code of that hierarchy's root member node.

**Validates: Requirements 9.1**

## Error Handling

Seven failure modes, each with a defined observable outcome. The guiding rule: a chart that cannot
draw says so, and never shows an empty canvas that a member would read as "I have no team".

| Failure | Detection | Response | Requirement |
|---|---|---|---|
| `data` is null, undefined or rootless | `Boolean(data)` in `TreeChart` | Expand_Control rendered `disabled`; no Expanded_View on pointer or key activation. The host's existing `QueryState empty` already shows the explanatory copy in the chart's place. | R1.7 |
| Container cannot be measured (zero size, no `getBBox`, no `ResizeObserver`) | `readContentBox` returns `null`; viewport width or height is 0 | Render at `rootCentredTransform(viewport)` — default zoom 0.7, root centred. Re-fit on the next measurement that succeeds. Never a thrown error, never `NaN`. | R2.8 |
| Content too wide to fit at minimum zoom (the admin default) | `computeFit` returns `fitted: false` | Zoom 0.2, root centred horizontally and pinned below the top edge, panning unrestricted. | R2.3 |
| Zoom step at a bound | `clampZoom` returns the input | No-op: zoom and pan unchanged, tree stays rendered. No disabled state on the button, because the control remains meaningful after a pinch moves the zoom off the bound. | R2.7 |
| Lazy `TreeChart` chunk fails to load | `LazyBoundary.componentDidCatch` | Message "The tree could not be loaded." plus a Retry control that bumps the boundary key and re-issues the import. The depth selector and Refresh button, which sit outside the boundary, stay usable. | R8.7 |
| Selected node vanishes from the hierarchy | Selection key (`memberId ?? id`) misses on the new hierarchy | No card marked; the Expanded_View stays open. The host's details panel is the host's business and is left alone. | R5.6 |
| Recorded scroll offset unreachable on close | Clamp against `document.scrollingElement` extents | Scroll to the axis maximum; inline zoom and pan still restored. | R3.9 |

Two deliberate non-handlers. `Modal`'s listeners are attached in effects with matching cleanup, so an
unmount mid-gesture needs no special case — if the portal goes, the listeners go and the background
restore runs in the same cleanup. And `onSelect` is optional and always called as `onSelect?.(node)`,
so a host that omits it is not an error path.

## Testing Strategy

Three layers, matching the three places the risk lives, and run by the existing
`npm run test:unit` (vitest, `unit` + `dom` projects). No new runner, no new config. `fast-check`
4.10.2 is already a dev dependency.

### What the harness can and cannot see

This drove most of the design, so it is stated plainly. Probing jsdom 29.1.1 — the version this
project resolves — found no `showModal`, no `<dialog>` Escape handling, no `inert` property
reflection, no `getBBox`, no `ResizeObserver` and no `visualViewport`. There is also no layout engine,
so every `getBoundingClientRect` is zero and no stylesheet is applied.

So a test in this project **cannot** assert a computed font weight, a computed fill, a pixel size, a
stacking order or a real pinch. Pretending otherwise would produce tests that pass against stubs.
Instead:

- All arithmetic moves into `src/lib/treeView.js` and is property-tested in the `unit` project, where
  no DOM is needed and 100+ iterations are free.
- All focus, keyboard, portal, ARIA and lifecycle behaviour is plain JS that jsdom runs faithfully,
  and is tested in the `dom` project.
- Everything genuinely visual — the 16 px clearance *as rendered*, 44 px touch targets *as laid out*,
  safe-area insets, pinch, the dynamic viewport, and the computed weight and fill that are the
  original bug — is covered by **source- and stylesheet-conformance tests** plus a short manual
  checklist. A conformance test is weaker than a rendered assertion but it is honest, and it is
  exactly what would have caught the seven unmatched hex literals and the inherited stroke.

### `unit` project — pure logic and conformance

New file `tests/unit/tree-view-fit.test.js`:

- Properties 4, 5, 6, 7, 8 over `computeFit`, `clampZoom`, `reanchor` and the zoom stepper. Generators
  must include the degenerate inputs R2.8 names — zero, negative and non-finite widths and heights —
  so the null-return contract is exercised rather than assumed.
- The closed form from Finding 5 serves as an independent **test oracle**: a model-based test builds a
  perfect binary tree with `buildTree`, computes `spanX(D) = 160 × (1.15 × 2^(D−1) + 1.35 × (2^(D−1) − 1))`
  and `spanY(D) = 140 × D`, and checks the fit computed from that analytic box against the fit
  computed from a d3-laid-out box. Two independent routes to the same number.
- Property 9 over the scroll-offset clamp, Property 10 over the tap-versus-drag predicate.

New file `tests/unit/tree-view-labels.test.js`:

- Property 17 over `truncateLabel` and `nodeAccessibleName`: width budget respected, result never
  longer than the input, exactly one trailing ellipsis iff shortened, truncation idempotent, and the
  accessible name always carrying the full name. Whitespace-only names come from a dedicated
  generator (spaces, tabs, newlines, non-breaking space), because "empty" means more than `''`.

New file `tests/unit/tree-view-palette.test.js`:

- Property 15. Parses the `@theme` block and the `.jeevon-tree` block out of `src/index.css`, asserts
  every colour value in the chart block is a `var(--color-*)` naming a token that exists, computes
  WCAG contrast for each label-on-card pairing and asserts ≥ 3:1. Also scans `TreeChart.jsx` and
  `Modal.jsx` for hex, `rgb(` and `hsl(` literals and asserts none remain — the direct guard on the
  seven literals this feature removes.
- R6.5's cascade reasoning: asserts the `.jeevon-tree` block sits outside any `@layer` in
  `src/index.css`, since an override inside `@layer utilities` would silently lose to the library's
  unlayered rules.
- R6.8 / R6.9: asserts `font-synthesis-weight: none` is still declared, that `index.html` still
  requests Inter over `wght@300..700`, and that the label rule declares `font-family: inherit`.
- A **regression tripwire** for the original bug: asserts that
  `node_modules/react-d3-tree/lib/cjs/globalCss.js` still contains the `.rd3t-node` stroke rule. The
  day a library upgrade removes it, this test fails and whoever sees it learns why the override block
  exists instead of deleting it blind.

### `dom` project — behaviour

New file `tests/dom/tree-chart.test.jsx` (the chart and its controls):

- Properties 1, 2, 3, 11, 13, 14, 16 over generated hierarchies. Hierarchies come from a small
  `fast-check` arbitrary feeding `buildTree`, so the fixtures are real builder output rather than
  hand-written shapes.
- Examples: R1.1, R1.2, R1.4, R1.5 (control present, named, tab-reachable, four inline controls,
  Enter and Space open the view); R1.7 as an edge case over `null`, `undefined` and `{}`.
- R4.3, R4.6: assert the 44 px sizing class and the 8 px gap class on every control — class
  conformance, since jsdom has no layout.
- R6.1, R6.2, R6.3, R6.6: assert the label class sets, and that the inline and expanded renders
  produce identical ones.
- R7.6: exactly one label on a node whose name is blank.

New file `tests/dom/tree-expanded-view.test.jsx` (the dialog):

- Properties 18, 19, 20 — background hide-and-restore round trip, the Tab cycle over generated press
  sequences, and the accessible name naming the root's member code.
- Examples: R3.1, R3.2 (click, Enter, Space), R3.3 (Escape), R3.4 and R3.7 (focus restore and both
  fallbacks), R3.6 (route change closes, inside a `MemoryRouter`), R3.8 (`history.length` and
  `location.key` unchanged across an open/close cycle), R9.2, R9.7.
- R4.2: body overflow locked while open, offsets recorded and restored. Needs a `scrollTo`/`scrollX`
  stub, which belongs in `tests/setup/jsdom-stubs.js` alongside the existing `scrollIntoView` spy
  rather than inline in the test.
- R2.6: the three expanded controls exist and Reset recomputes a fit rather than replaying a stored
  transform.
- R2.8: with no `getBBox` available — which is simply jsdom's default — the view still renders at the
  default zoom with the root centred and throws nothing. This is the one requirement jsdom tests
  *better* than a browser would.

New file `tests/dom/tree-hosts.test.jsx` (the two screens):

- R8.1, R8.2, R8.3, R8.6: both hosts show `Expand tree` and open the view; `TreeChart` works with only
  `data` and `onSelect`; an active member mounts the chart with its hierarchy; an inactive member gets
  the locked panel and no Expand_Control.
- R8.7: a mocked rejecting dynamic import produces the message and a Retry that re-requests the module
  and then renders, with the depth selector still usable throughout.
- R5.2, R5.5: the host's details panel after close — the last selection, or unchanged when there was
  none.
- R8.4 as a smoke check: neither host module statically imports `react-d3-tree`.

### Property test configuration

- `fast-check` for every property, with `numRuns: 100` minimum. No hand-rolled generators where a
  built-in arbitrary exists.
- One property, one `it` block, one property-based test. A property is never split across two tests
  and never merged with another.
- Each property test carries a comment naming the design property verbatim, in the project's existing
  format:

  ```js
  // Feature: tree-fullscreen-view, Property 4: A successful fit puts every node on screen with its margin
  ```

- Counterexamples are reported with `fc.assert`'s default shrinking; a reproducible failure is pasted
  into the task notes rather than worked around by narrowing the generator.

### Unit and integration tests

Example-based tests stay deliberately thin — the properties cover the input space, so an example
earns its place only by pinning a specific scenario, an integration point or an error path. The
counts above work out to roughly 20 property tests and 30 example tests, against 172 existing passing
tests.

Not automated, and recorded here as a manual checklist for the browser rather than quietly dropped:

| Criterion | Why manual | Check |
|---|---|---|
| R2.1, R9.4 | No layout or stacking in jsdom | The view covers the viewport at 1280×800 and nothing of the dashboard shows through. |
| R2.4, R4.1 | Third-party d3-zoom gesture handling | Drag, wheel and two-finger pinch all work and stop at 0.2 and 2. |
| R4.4 | `env(safe-area-inset-*)` | At 320 px and on a notched phone, every control is fully tappable. |
| R4.5, R4.9 | No `visualViewport` in jsdom | Rotate the device and scroll so the browser bar hides; controls stay on screen and zoom is kept. |
| R6.1–R6.3, R6.4 | No stylesheet applied in jsdom | DevTools: computed `font-weight` is 500/400 and computed `stroke` is `none` on every label — the direct confirmation that Finding 1's fix landed. |
| R2.2 | Rendered clearance | At 4 levels on a laptop, the whole tree is visible with a clear margin on all four sides. |

### Deferred

Two items, named so they are choices rather than oversights:

1. `admin/MemberList.jsx` keeps its hand-rolled overlay. It should move onto the new `Modal` — it has
   no focus trap, no focus restore and no scroll lock today — but that is a separate change with its
   own test surface.
2. `TreeChart.jsx` stays under `src/components/member/` while the admin screen imports it across
   folders. Worth moving to `src/components/ui/` or `src/components/tree/` when something else needs
   to touch both import sites.
