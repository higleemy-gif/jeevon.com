# Implementation Plan: tree-fullscreen-view

## Overview

Four changes, ordered by user-visible payoff rather than by module dependency.

The **paint fix comes first and alone** (task 1). It is the smallest diff in the feature, it is the
bug the user reported twice, and it is completely independent of the modal work. Design Finding 1
established that the heavy black labels are a 2 px stroke inherited from `react-d3-tree`'s unlayered
`.rd3t-node` rule, not a font weight — so an unlayered `.jeevon-tree` block in `src/index.css` that
zeroes that stroke, plus moving the seven hex literals in `TreeChart.jsx` onto Palette_Tokens, fixes
the "pretty bold / ugly" complaint on its own. Shipping task 1 is a complete, deployable improvement
even if nothing after it lands.

Then the pure arithmetic (task 3, `src/lib/treeView.js` — no React, no DOM, property-testable in the
`unit` project), then the two new UI primitives (task 5), then the `TreeChart.jsx` rewrite that wires
the Expand_Control and the Expanded_View together (task 6), then the four-line host changes (task 7).

Language: JavaScript with JSX, matching the existing codebase. The design used real JSX and JS, not
pseudocode, so no language choice is open.

### Constraints that apply to every task below

- **`TreeChart.jsx` has two callers.** `src/components/member/TreeView.jsx` imports it as
  `lazy(() => import('./TreeChart'))` and `src/components/admin/NetworkTree.jsx` imports the same
  module across folders as `lazy(() => import('../member/TreeChart'))`. The rewrite must not break
  either host, the file must not move, and the props contract stays exactly `data` + `onSelect` with
  no host-specific prop, flag or wrapper (R8.1, R8.2).
- **The existing palette test will fail before it is widened.** `tests/dom/app-shell.test.jsx` has an
  allow-list regex over colour utility classes; any new colour utility this feature introduces makes
  it report an offender. Task 1.4 widens it deliberately so it is not met as a surprise red test.
- **`npm run test:unit` must stay green.** 172 tests pass today across the `unit` and `dom` projects.
  Pure helpers and stylesheet conformance go in `unit`; modal, focus and dialog behaviour goes in
  `dom`.
- **jsdom 29.1.1 lacks `getBBox`, `ResizeObserver`, `visualViewport`, `showModal` and `inert`
  reflection** (design Finding 4). Every test task must be written against what jsdom actually
  provides, not against stubs that assert themselves. Where a stub is genuinely needed (`scrollTo`,
  `scrollX`/`scrollY`) it goes in `tests/setup/jsdom-stubs.js` next to the existing `scrollIntoView`
  spy.
- **No new test runner.** The design raised Playwright as an open scope question and the answer is
  no. Everything stays on the existing vitest harness plus the manual checklist in task 9.3.

## Tasks

- [ ] 1. Fix the node paint: kill the inherited stroke, move every colour onto palette tokens
  - This is the user-reported bug and it ships independently of the Expanded_View.
  - [x] 1.1 Add the unlayered `.jeevon-tree` override block to `src/index.css`
    - Place the block **outside** every `@layer`, so it sits in the same layer as the stylesheet
      `react-d3-tree` injects at `Tree/index.js:479` and specificity decides the winner. A block
      inside `@layer utilities` loses silently (design Finding 2).
    - Zero `fill`, `stroke` and `stroke-width` on `.jeevon-tree .rd3t-node` and
      `.jeevon-tree .rd3t-leaf-node` — this single rule is the whole fix for the heavy black text.
    - Add `.jeevon-tree .rd3t-link` and the `.rd3t-link.jeevon-tree-link` specificity-raising
      variant, stroked `var(--color-sand)` — the existing `pathClassFunc={() => 'jeevon-tree-link'}`
      is dead today, no rule has ever matched it, and every link in both trees is stroked `#000`.
    - Add the `.jeevon-tree-label` base rule (`stroke: none`, `stroke-width: 0`,
      `paint-order: fill`, `font-family: inherit`) and the four modifier rules
      (`--code` 500, `--name` 400, `--slot` 500, `--leg` 400) with fills from
      `--color-sage-700` and `--color-muted`.
    - Add the `.jeevon-node-card` rules — base, `--root`, `--vacant`, `--member`, `--selected` —
      taking fill and stroke from `--color-ivory`, `--color-cream`, `--color-sand`,
      `--color-sage-50`, `--color-sage-100`, `--color-sage-200` and `--color-sage-400`. The selected
      modifier must differ in **both** outline width and fill token, so the distinction never rests
      on colour alone.
    - Keep the explanatory comment from the design above the block. A future reader who does not
      know about the injected stylesheet will otherwise delete these rules as redundant.
    - _Requirements: 5.3, 6.4, 6.5, 6.7, 8.5_

  - [x] 1.2 Move `TreeChart.jsx` node paint from attributes onto those classes
    - Add `jeevon-tree` to the container div's `className` so the whole block has a root to key on.
    - Delete all seven hex literals (`#3f5a3c`, `#8a8f84`, `#9aa093`, `#aab0a2`, `#dce3d7`,
      `#eef3ec`, `#8aa786`) plus the `#ffffff` and `#f6f3ec`/`#c3cdbc` card values. Remove the
      `fill`, `stroke`, `strokeWidth` and `strokeDasharray` attributes from both `<rect>`s and the
      `fill` and `fontWeight` attributes from all four `<text>`s; the classes now supply them.
    - Apply `jeevon-tree-label jeevon-tree-label--code|--name|--slot|--leg` to the four labels and
      `jeevon-node-card` plus the right modifier to the two cards.
    - The member code drops from `fontWeight={600}` to the class-supplied **500** — 600 is outside
      Normal_Weight. With the stroke gone, 500 reads as emphasis rather than shouting.
    - Leave `pathClassFunc={() => 'jeevon-tree-link'}` in place; task 1.1 finally gives it a rule.
    - Do not touch the control buttons here. They are plain HTML outside the library's stylesheet
      and keep their Tailwind utilities.
    - _Requirements: 6.1, 6.2, 6.3, 6.6, 6.9, 8.5_

  - [ ]* 1.3 Write the stylesheet and palette conformance test
    - New file `tests/unit/tree-view-palette.test.js`, in the `unit` project — it reads source text,
      so it needs no DOM and no stylesheet engine.
    - **Property 15: Every colour the chart declares is a declared palette token**
    - **Property 16: No label inherits a stroke**
    - **Validates: Requirements 6.4, 6.5, 6.7, 8.5**
    - Parse the `@theme` block and the `.jeevon-tree` block out of `src/index.css`; assert every
      colour value in the chart block is a `var(--color-*)` naming a token that exists, and compute
      WCAG contrast for each label-on-card token pairing and assert ≥ 3:1.
    - Scan `TreeChart.jsx` and every file under `src/components/ui/` for `#`, `rgb(` and `hsl(`
      literals and assert none remain — the direct guard on the literals task 1.2 removes. Scan by
      glob rather than by a fixed file list, so the rule covers `Modal.jsx` the moment task 5.1
      creates it instead of needing this test edited again.
    - Assert the `.jeevon-tree` block sits outside any `@layer`, since the cascade reasoning in
      Finding 2 is the part most likely to be "tidied" into a layer later.
    - Assert `font-synthesis-weight: none` is still declared, `index.html` still requests Inter over
      `wght@300..700`, and the label rule declares `font-family: inherit` (R6.8, R6.9 need no new
      mechanism, only a pin on the existing one).
    - Add the regression tripwire: assert `node_modules/react-d3-tree/lib/cjs/globalCss.js` still
      contains the `.rd3t-node` stroke rule, so a library upgrade that removes it fails here and
      explains why the override exists.
    - _Requirements: 6.4, 6.5, 6.7, 6.8, 6.9, 8.5_

  - [~] 1.4 Widen the colour allow-list in `tests/dom/app-shell.test.jsx`
    - Not optional, and not a new test: this is the existing R2.6 palette-conformance test, and any
      colour utility class this feature adds to a control or the backdrop lands in its `offenders`
      set and turns it red.
    - Extend the `allowed` regex and, where needed, the non-colour-utility skip pattern to cover the
      token families the new controls and the Modal backdrop use. Widen only to token families that
      actually exist in `@theme` — the test's whole value is rejecting a colour from outside the
      palette, so a permissive catch-all defeats it.
    - Re-run the file and confirm `offenders` is empty for a reason, not by accident.
    - _Requirements: 8.5_

- [~] 2. Checkpoint — the reported bug is fixed and shippable
  - Ensure all tests pass, ask the user if questions arise.
  - At this point node text renders at weight 500/400 in sage and muted with no stroke, links are
    sand rather than black, and nothing about the Expanded_View has been touched yet.

- [x] 3. Build the pure view arithmetic in `src/lib/treeView.js`
  - New module, no React and no DOM imports, so all of it is property-testable in the `unit` project
    where 100+ iterations cost nothing.
  - [x] 3.1 Create `src/lib/treeView.js` with the geometry constants and the fit calculator
    - Export `NODE_SIZE`, `SEPARATION`, `ZOOM_RANGE`, `DEFAULT_ZOOM`, `ZOOM_STEP`, `FIT_MARGIN`,
      `ROOT_CLEARANCE`, `CARD` and `LABEL_CLEARANCE` as the single source of truth shared by the
      component and the test oracle.
    - Implement `clampZoom`, `computeFit`, `rootCentredTransform` and `reanchor` exactly as the
      design's stated body specifies, including the `fitted: false` branch that keeps horizontal
      centring and pins the top edge `margin` below the viewport top.
    - `computeFit` returns `null` for any viewport or content box with non-positive width or height,
      so the caller's degenerate path is a null check rather than a plausibility judgement. It must
      never return `NaN`.
    - The `fitted: false` branch is the **normal** admin case, not an edge case: 6 levels spans
      12 708 units, which needs zoom ≈ 0.098 on a 1280 px viewport, well under the 0.2 floor.
    - _Requirements: 2.2, 2.3, 2.5, 2.7, 2.8, 4.5, 7.4_

  - [ ]* 3.2 Write the fit-transform property tests
    - New file `tests/unit/tree-view-fit.test.js`, `fast-check`, `numRuns: 100` minimum, one property
      per `it` block.
    - **Property 4: A successful fit puts every node on screen with its margin** —
      **Validates: Requirements 2.2**
    - **Property 5: Zoom never leaves its range** — **Validates: Requirements 2.2, 2.7**
    - **Property 6: When the clamp bites, the root is still centred and reachable** —
      **Validates: Requirements 2.3**
    - **Property 7: Re-anchoring preserves zoom** — **Validates: Requirements 2.5, 4.5**
    - **Property 8: The root keeps its clearance at every width** —
      **Validates: Requirements 7.4**
    - Generators must include the degenerate inputs R2.8 names — zero, negative and non-finite
      widths and heights — so the null-return contract is exercised rather than assumed.
    - Add the model-based oracle from Finding 5: build a perfect binary tree with `buildTree`,
      compute `spanX(D) = 160 × (1.15 × 2^(D−1) + 1.35 × (2^(D−1) − 1))` and `spanY(D) = 140 × D`,
      and check the fit from that analytic box against the fit from a d3-laid-out box. Two
      independent routes to the same number.
    - _Requirements: 2.2, 2.3, 2.5, 2.7, 4.5, 7.4_

  - [x] 3.3 Add the label helpers to `src/lib/treeView.js`
    - `truncateLabel(text, { fontSize, available })`: estimate width as
      `length × fontSize × AVG_GLYPH_RATIO` with a deliberately over-estimating ratio, return the
      input unchanged when it fits, otherwise shorten and append exactly one trailing ellipsis such
      that the estimated width including the ellipsis is within budget. Result is never longer than
      the input and the operation is idempotent.
    - `nodeAccessibleName(node)`: the **full untruncated** name plus the code for a member, the code
      alone when the name is absent, empty or whitespace-only, and the slot wording for a vacant
      node. Always non-empty.
    - "Whitespace-only" means more than `''` — spaces, tabs, newlines and non-breaking space all
      count.
    - _Requirements: 7.1, 7.2, 7.3, 7.5, 7.6, 7.7_

  - [ ]* 3.4 Write the label property test
    - New file `tests/unit/tree-view-labels.test.js`.
    - **Property 17: Labels fit their card, and truncation never reaches the accessible name**
    - **Validates: Requirements 7.1, 7.2, 7.3, 7.5, 7.7**
    - Cover: width budget respected for both the member and the vacant card geometry, result never
      longer than the input, exactly one trailing ellipsis iff shortened, truncation idempotent, and
      the accessible name always carrying the full name. Whitespace-only names come from a dedicated
      generator, not from a single `''` example.
    - _Requirements: 7.1, 7.2, 7.3, 7.5, 7.7_

  - [x] 3.5 Add the scroll-restore clamp and the tap-versus-drag predicate to `src/lib/treeView.js`
    - `clampScroll({ x, y }, { maxX, maxY })`: the recorded offset per axis, or that axis's maximum
      when the recorded offset exceeds it. Keeping this pure is what makes R3.9 testable without a
      layout engine.
    - `isTap({ dx, dy, elapsed })`: true exactly when `hypot(dx, dy) <= TAP_SLOP_PX` (10) **and**
      `elapsed <= TAP_MAX_MS` (500). Export both constants; they come straight from R4.7.
    - _Requirements: 3.5, 3.9, 4.7, 4.8_

  - [ ]* 3.6 Write the scroll-clamp and tap-predicate property tests
    - Add to `tests/unit/tree-view-fit.test.js`.
    - **Property 9: Scroll offsets round-trip, clamped to what the document allows** —
      **Validates: Requirements 3.5, 3.9**
    - **Property 10: Tap versus drag is decided by distance and duration alone** —
      **Validates: Requirements 4.7, 4.8**
    - Generate position pairs that straddle the 10 px boundary and durations that straddle 500 ms,
      so the predicate's edges are tested rather than its interior.
    - _Requirements: 3.5, 3.9, 4.7, 4.8_

- [~] 4. Checkpoint — all arithmetic is green before any DOM work
  - Ensure all tests pass, ask the user if questions arise.

- [x] 5. Build the two new UI primitives
  - [x] 5.1 Create `src/components/ui/Modal.jsx`
    - `createPortal` into `document.body`, not a native `<dialog>`. jsdom 29.1.1 has no `showModal`,
      and Requirement 9 is six criteria about focus and assistive technology — a mechanism whose
      correctness cannot be observed in this harness is the wrong mechanism for it.
    - Props: `label`, `onClose`, `closeLabel = 'Close'`, `restoreFocusTo`, `className = ''`,
      `children` (a node or a function receiving the live viewport box).
    - `position: fixed; inset: 0` at `100vw` × `100dvh`, `role="dialog"`, `aria-modal="true"`,
      `aria-label` from the caller.
    - The close control is the **first** focusable element in the panel, so initial focus and the Tab
      cycle agree without extra ordering logic.
    - Focus trap: `keydown` on the panel, recomputing the focusable list on **each** Tab rather than
      caching it — node cards come and go with zoom and the hierarchy can change under the view.
    - Focus recovery: `focusin` on `document`; a target outside the panel refocuses the close
      control.
    - Focus restore: capture `document.activeElement` on open, restore on close through
      `restoreFocusTo` first, then the captured element, then no change.
    - Escape bound to the **panel**, not the document, so "focus is inside the Expanded_View" is true
      by construction rather than by coincidence.
    - Background: set **both** `aria-hidden="true"` and `inert` on every direct child of `<body>`
      except the portal container, recording each element's prior attribute state so cleanup
      restores it exactly — an element that already had `aria-hidden` keeps it. `inert` is the
      correct browser behaviour; `aria-hidden` is what a jsdom test can observe.
    - Scroll lock: record `window.scrollX`/`scrollY`, set `body { overflow: hidden }`, and on close
      restore through `clampScroll` from `treeView.js` (task 3.5) against the document's current
      extents — this is the one dependency `Modal` has on the arithmetic module.
    - Route change: `useLocation()`, a `useEffect` on `location.key` that skips its first run and
      calls `onClose` in an effect (never during render) so the navigation is not blocked or
      deferred. The view is component state and never a route or a `history.pushState`, so the
      history entry count is unchanged.
    - Read `onClose` through a ref inside the listeners so an unstable callback prop cannot detach
      them mid-open.
    - Viewport size from `window.visualViewport` when present, `window.innerWidth/innerHeight`
      otherwise, debounced on a trailing edge comfortably inside R2.5's 300 ms and R4.5's 500 ms.
    - Do **not** migrate `admin/MemberList.jsx` onto this primitive. The design defers it
      deliberately; doing it here doubles the review surface.
    - _Requirements: 2.1, 3.3, 3.4, 3.5, 3.6, 3.7, 3.8, 3.9, 4.2, 4.9, 9.1, 9.2, 9.3, 9.4, 9.6, 9.7_

  - [x] 5.2 Add `scrollTo` and scroll-offset stubs to `tests/setup/jsdom-stubs.js`
    - Test infrastructure, not a test: `installJsdomStubs` gains a writable `scrollX`/`scrollY` pair
      and a `window.scrollTo` spy, cleared before each test alongside the existing `scrollIntoView`
      spy, so the scroll-lock assertions have something real to observe.
    - Leave `getBBox`, `ResizeObserver` and `visualViewport` **unstubbed**. Their absence is the
      R2.8 fallback path, and it is the one requirement jsdom tests better than a browser would.
    - _Requirements: 3.5, 4.2_

  - [x] 5.3 Create `src/components/ui/LazyBoundary.jsx`
    - A class component with `componentDidCatch` — `Suspense` alone cannot catch a rejected
      `import()`, and there is no error boundary anywhere in the codebase today.
    - Props: `message`, `children`. Renders the message plus a Retry control.
    - A failed dynamic import stays cached as a rejected module, so retry must both remount the lazy
      component under a fresh `key` and have the host re-issue the import; `onRetry` bumps a counter
      the host uses as that key.
    - _Requirements: 8.7_

- [ ] 6. Rewrite `TreeChart.jsx` to host both surfaces
  - The file stays at `src/components/member/TreeChart.jsx` — moving it would touch both import sites
    and the lazy-chunk boundary for no behavioural gain. The props contract stays `data` +
    `onSelect`, with `onSelect` optional and always called as `onSelect?.(node)`.
  - [ ] 6.1 Extract a `TreeCanvas` surface component and the `readContentBox` measuring adapter
    - `TreeCanvas` owns exactly one surface: its container ref, its measured viewport, its control
      stack, its `zoom`/`translate` state and its `onUpdate` live-transform ref. Two instances
      therefore cannot leak transforms into each other.
    - `readContentBox(container)` queries `.rd3t-g` and calls `getBBox()` inside a `try`, returning
      `null` for a missing group, a missing `getBBox` or a non-positive box. `getBBox` on that group
      reports the union of cards, borders and labels in **layout** coordinates, which is exactly the
      box R2.2 describes — no formula to get wrong.
    - Two-pass fit: open at `rootCentredTransform(viewport)` (default zoom 0.7, root centred), then
      on the next animation frame measure and apply `computeFit`. The provisional transform **is**
      the R2.8 fallback state, so the degenerate path is not a special case — it is the first pass
      never being superseded.
    - Controls: three inside the Expanded_View (zoom in, zoom out, reset) and four inline (those
      three plus expand). Each is `size-11` (44 px) with `gap-2` (8 px), satisfying the touch-target
      criteria without a media query. The expanded stack adds `env(safe-area-inset-*)` padding.
    - The Expanded_View's Reset_Control recomputes the fit for the **current** viewport rather than
      replaying a stored transform, so it keeps working after a resize or rotation.
    - A zoom step at a bound is a no-op that leaves zoom, pan and the rendered tree untouched, and
      the button keeps its enabled state — a pinch can move the zoom off the bound at any moment.
    - _Requirements: 2.2, 2.3, 2.5, 2.6, 2.7, 2.8, 4.3, 4.4, 4.6_

  - [~] 6.2 Replace `onClick` with pointer-event tap/drag bookkeeping in the node renderer
    - Drop `onClick` **entirely** — on touch it fires after a pan, which R4.8 forbids, and dropping
      it is also what makes "exactly once" true for a tap.
    - `onPointerDown` records `{ id, x, y, t }`; `onPointerUp` calls `onSelect(node)` only for the
      same pointer when `isTap` passes; `onPointerCancel` and `onPointerLeave` discard the record.
      Pointer events cover mouse, touch and pen in one path.
    - `onKeyDown` for Enter and Space calls `preventDefault()` then `onSelect(node)`, so the page
      behind cannot scroll.
    - Keep `role="button"` and `tabIndex={0}` on the node `<g>`, and source `aria-label` from
      `nodeAccessibleName(node)` so truncation never reaches the accessible name.
    - Replace the hand-placed label `y` values with `CARD` and `LABEL_CLEARANCE` from `treeView.js`,
      and run the drawn name through `truncateLabel`. Drop the name label entirely when the name is
      blank, leaving the code vertically centred as the card's only label.
    - _Requirements: 4.7, 4.8, 5.1, 7.1, 7.2, 7.3, 7.5, 7.6, 7.7, 9.5_

  - [~] 6.3 Wire the expand state, the Expand_Control and the Modal-hosted expanded surface
    - `TreeChart` holds `expanded`, `selectedId` and one `viewRef` per surface. It renders the inline
      `TreeCanvas` always and `<Modal><TreeCanvas …/></Modal>` when expanded, from the **same** `data`
      prop — one component, one node renderer, one set of paint rules, and no additional data
      request.
    - The Expand_Control takes the position the `⤢` reset control holds today, with the accessible
      name `Expand tree`; the Reset_Control stays in the stack beside it so resetting remains
      available. The Modal supplies the close control named `Close expanded tree`.
    - The inline `viewRef` is **not** written while expanded — the retained view is preserved by never
      being disturbed, and the snapshot write is skipped when already expanded so a second activation
      cannot overwrite it. `setExpanded(true)` is idempotent, so one Expanded_View stays open.
    - `const canExpand = Boolean(data)` drives `disabled` on the Expand_Control, which covers both
      halves of R1.7: a disabled button is exposed as such to assistive technology and is not
      activatable.
    - On close, re-set `zoom`/`translate` from the inline snapshot, then move focus to the
      Expand_Control, falling back to the inline panel container and then to no change.
    - Selection marking is keyed on `memberId ?? id`, so a hierarchy that changes under the view
      marks nothing and stays open — a lookup miss rather than a special case. At most one card ever
      carries the marker.
    - Pass the Modal an `aria-label` containing the root member node's member code.
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 2.1, 2.4, 3.1, 3.2, 3.4, 3.7, 5.3, 5.4, 5.6, 9.1_

  - [ ]* 6.4 Write the chart and controls DOM tests
    - New file `tests/dom/tree-chart.test.jsx`. Hierarchies come from a small `fast-check` arbitrary
      feeding `buildTree`, so fixtures are real builder output rather than hand-written shapes.
    - **Property 1: Both surfaces draw the same hierarchy** — **Validates: Requirements 1.3**
    - **Property 2: Expanding and closing round-trips the inline view** —
      **Validates: Requirements 1.6, 3.2**
    - **Property 3: Expanding is idempotent** — **Validates: Requirements 1.8**
    - **Property 11: Activating a node card selects it exactly once** —
      **Validates: Requirements 5.1, 9.5**
    - **Property 13: At most one card is ever marked as selected** —
      **Validates: Requirements 5.3, 5.6**
    - **Property 14: Selecting a node does not move the view** — **Validates: Requirements 5.4**
    - **Property 16: No label inherits a stroke** — **Validates: Requirements 6.7, 6.5**
    - Examples: control present, named `Expand tree`, Tab-reachable, exactly four inline controls,
      Enter and Space both open the view; `null`, `undefined` and `{}` as the edge cases for the
      disabled Expand_Control.
    - Class-conformance only for sizing and typography — jsdom applies no stylesheet and has no
      layout, so assert the `size-11` and `gap-2` classes and the label class sets, and assert the
      inline and expanded renders produce identical class sets. Do not assert computed weight or
      fill here; that is task 9.3's job.
    - One example for a blank name producing exactly one label on the card.
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 4.3, 4.6, 5.1, 5.3, 5.4, 5.6, 6.1, 6.2, 6.3, 6.6, 6.7, 7.6, 9.5_

  - [ ]* 6.5 Write the Expanded_View dialog tests
    - New file `tests/dom/tree-expanded-view.test.jsx`.
    - **Property 18: Background content is hidden while open and restored exactly** —
      **Validates: Requirements 9.6**
    - **Property 19: Focus never leaves the open view** — **Validates: Requirements 9.3**
    - **Property 20: The view names itself after the tree it draws** —
      **Validates: Requirements 9.1**
    - Examples: close by click, Enter and Space; Escape; focus restore and both of its fallbacks;
      route change closing the view inside a `MemoryRouter`; `history.length` and `location.key`
      unchanged across an open/close cycle; initial focus on the close control; focus recovery from
      an outside element.
    - Scroll lock: body overflow locked while open, offsets recorded and restored, using the stubs
      from task 5.2.
    - Assert the three expanded controls exist and that Reset recomputes a fit rather than replaying
      a stored transform.
    - Assert that with no `getBBox` available — jsdom's default, deliberately not stubbed — the view
      still renders at the default zoom with the root centred and throws nothing.
    - _Requirements: 2.6, 2.8, 3.1, 3.2, 3.3, 3.4, 3.6, 3.7, 3.8, 4.2, 9.1, 9.2, 9.3, 9.6, 9.7_

- [ ] 7. Wire the error boundary into both host screens
  - [~] 7.1 Wrap each host's `<Suspense>` in `<LazyBoundary>`
    - About four lines in each file. `src/components/member/TreeView.jsx` and
      `src/components/admin/NetworkTree.jsx` both wrap their existing `<Suspense>` in
      `<LazyBoundary message="The tree could not be loaded.">` and hold the retry counter as the
      boundary key.
    - The boundary sits **inside** the panel, below the depth selector and the Refresh button, so
      "keep the remaining controls usable" falls out of the placement rather than needing logic.
    - Nothing else changes in either host. `TreeView.jsx` already gates on `status !== 'active'`
      before importing or mounting the chart, both already use `lazy()`, and both details panels
      already render from a `selected` state set by `onSelect` — so last-selection-wins and
      no-selection-leaves-it-alone are already satisfied by the existing wiring.
    - `NetworkTree.jsx` keeps its `lazy(() => import('../member/TreeChart'))` path unchanged.
    - _Requirements: 8.1, 8.3, 8.4, 8.6, 8.7_

  - [ ]* 7.2 Write the host-screen tests
    - New file `tests/dom/tree-hosts.test.jsx`.
    - Examples: both hosts show `Expand tree` and open the view; `TreeChart` renders with only `data`
      and `onSelect`; an active member mounts the chart with its hierarchy; an inactive member gets
      the locked panel and no Expand_Control.
    - **Property 12: The last selection made inside the view is the one the host shows** —
      **Validates: Requirements 5.2**
    - A mocked rejecting dynamic import produces the message and a Retry that re-requests the module
      and then renders, with the depth selector usable throughout.
    - Smoke check: neither host module statically imports `react-d3-tree`.
    - One example for the details panel being unchanged when the view closed with no selection.
    - _Requirements: 5.2, 5.5, 8.1, 8.2, 8.3, 8.4, 8.6, 8.7_

- [~] 8. Checkpoint — the whole feature is green
  - Ensure all tests pass, ask the user if questions arise.

- [ ] 9. Verify and deploy
  - [~] 9.1 Run the full unit and DOM suite and reconcile the count
    - `npm run test:unit` (the `unit` and `dom` projects). 172 tests pass today; the new files add
      roughly 20 property tests and 30 example tests. Confirm the pre-existing 172 are all still
      among the passes — a widened allow-list in task 1.4 that silently stopped matching anything
      would show up here as a test that passes for the wrong reason.
    - Do not add Playwright or any other runner to close a gap found here. A behaviour that cannot be
      asserted in this harness belongs in task 9.3's checklist.
    - _Requirements: 6.4, 6.5, 6.7, 8.5_

  - [~] 9.2 Build and deploy both Cloudflare Workers
    - The two origins deploy separately from the same build: `npm run deploy` for the member site
      (jeevon.shop) and `npx wrangler deploy --config wrangler.admin.jsonc` for the admin site
      (admin.jeevon.shop). Both must be deployed — the admin network tree mounts the same
      `TreeChart` module, so a member-only deploy leaves `/admin/tree` on the old chart.
    - `npm run deploy:admin` runs `vite build` again before deploying; using
      `npx wrangler deploy --config wrangler.admin.jsonc` after `npm run deploy` reuses the build
      that already shipped to the member origin, so both origins serve byte-identical assets.
    - _Requirements: 8.1_

  - [~] 9.3 Record and run the browser verification checklist
    - Write `.kiro/specs/tree-fullscreen-view/manual-checks.md` with the design's six checks as a
      table with a result column, then work through it against the deployed site and fill the results
      in. These are the criteria jsdom structurally cannot assert — no layout engine, no stacking
      context, no applied stylesheet, no real gestures — so a conformance test is the strongest
      automated signal available and this is the rest of the evidence.
    - The six checks: (1) the view covers the viewport at 1280×800 with no dashboard showing through;
      (2) drag, wheel and two-finger pinch all work and stop at 0.2 and 2; (3) at 320 px and on a
      notched phone every control is fully tappable at 44 px outside the safe-area insets; (4) rotate
      the device and scroll so the browser bar hides — controls stay on screen and the zoom is kept;
      (5) DevTools computed style shows `font-weight` 500/400 and `stroke: none` on every label, the
      direct confirmation that the Finding 1 fix landed; (6) at 4 levels on a laptop the whole tree is
      visible with clear margin on all four sides.
    - Check (5) is the one that closes the user's original complaint. If the computed stroke is
      anything but `none`, the `.jeevon-tree` block lost the cascade and task 1.1 needs revisiting
      before anything else is believed.
    - _Requirements: 2.1, 2.2, 2.4, 4.1, 4.4, 4.5, 4.9, 6.1, 6.2, 6.3, 6.4, 9.4_

## Notes

- Tasks marked `*` are optional test sub-tasks and can be skipped for a faster MVP. Task 1.4 is
  **not** marked optional even though it edits a test file: it keeps an existing green test green,
  rather than adding new coverage, and skipping it leaves the suite red.
- Task 1 is self-contained. Stopping after task 2 leaves a shippable fix for the reported bug with
  none of the modal machinery in place.
- The two files with the most sub-tasks touching them — `src/components/member/TreeChart.jsx` and
  `src/lib/treeView.js` — are deliberately split across separate waves below so no two tasks write
  the same file concurrently.
- `admin/MemberList.jsx` keeps its hand-rolled overlay and `TreeChart.jsx` stays under
  `src/components/member/`. Both are recorded as deferred in the design, not overlooked here.
- Property tests use `fast-check` 4.10.2 (already a dev dependency) at `numRuns: 100` minimum, one
  property per test, each carrying a comment naming its design property verbatim in the project's
  format: `// Feature: tree-fullscreen-view, Property 4: A successful fit puts every node on screen with its margin`.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "3.1", "5.2"] },
    { "id": 1, "tasks": ["1.2", "3.3", "5.3"] },
    { "id": 2, "tasks": ["1.3", "1.4", "3.5", "6.1"] },
    { "id": 3, "tasks": ["3.2", "3.4", "5.1", "6.2"] },
    { "id": 4, "tasks": ["3.6", "6.3"] },
    { "id": 5, "tasks": ["6.4", "7.1"] },
    { "id": 6, "tasks": ["6.5", "7.2"] },
    { "id": 7, "tasks": ["9.1"] },
    { "id": 8, "tasks": ["9.2"] },
    { "id": 9, "tasks": ["9.3"] }
  ]
}
```
