import { useCallback, useEffect, useId, useImperativeHandle, useRef, useState } from 'react'
import Tree from 'react-d3-tree'

import Modal from '../ui/Modal'
import { formatDate } from '../../lib/dates'
import { initialsOf } from '../../lib/names'
import {
  AVATAR,
  DEFAULT_ZOOM,
  LABEL_FONT,
  NODE_SIZE,
  SEPARATION,
  ZOOM_RANGE,
  ZOOM_STEP,
  avatarRadius,
  clampZoom,
  computeFit,
  formatTeamCount,
  isTap,
  labelBaselines,
  linkPath,
  nodeAccessibleName,
  rootCentredTransform,
  statusText,
  statusTone,
  truncateName,
} from '../../lib/treeView'

/**
 * The genealogy chart.
 *
 * Split into its own module purely so it can be `React.lazy`'d — `react-d3-tree`
 * pulls in a good deal of d3 and is needed on exactly two screens.
 *
 * Shared by the member's own tree (`/dashboard/tree`) and the admin network tree
 * (`/admin/tree`), so both get the same look, the same controls and the same
 * touch behaviour from one place. The props contract is `data` + `onSelect` and
 * nothing else: there is no host-specific flag, so neither screen can drift.
 *
 * `TreeChart` owns the *expand* state and renders `TreeCanvas` twice from the
 * same `data` — once inline, once inside `Modal` when expanded. One component,
 * one node renderer, one set of paint rules, and no second data request.
 */

/* -------------------------------------------------------------------------- */
/* Measurement                                                                */
/* -------------------------------------------------------------------------- */

/**
 * The bounding box of everything the chart has drawn, in layout coordinates.
 *
 * `react-d3-tree` puts every node and link inside one `<g class="rd3t-g">`, and
 * `getBBox()` reports a box in that element's own user space — before its own
 * transform — so the result is the union of circles, rings and labels in layout
 * units, which is exactly what the fit calculator wants. No formula to get
 * wrong.
 *
 * Returns `null` whenever a usable box cannot be had: no group yet, no `getBBox`
 * (jsdom has none), or a degenerate box. Every caller treats `null` as "stay on
 * the provisional transform", so the degenerate path is a null check rather than
 * a guess.
 */
function readContentBox(container) {
  if (!container) return null

  try {
    const group = container.querySelector('.rd3t-g')
    if (!group || typeof group.getBBox !== 'function') return null

    const box = group.getBBox()
    if (!box || !(box.width > 0) || !(box.height > 0)) return null

    return { x: box.x, y: box.y, width: box.width, height: box.height }
  } catch {
    // `getBBox` throws in some engines when the element is not rendered.
    return null
  }
}

/** The container's own box, in CSS pixels. */
function readViewportBox(container) {
  if (!container) return null
  const rect = container.getBoundingClientRect()
  if (!(rect.width > 0) || !(rect.height > 0)) return null
  return { width: rect.width, height: rect.height }
}

/* -------------------------------------------------------------------------- */
/* Node rendering                                                             */
/* -------------------------------------------------------------------------- */

/**
 * A person silhouette, for a member with no name to take initials from. The
 * same two strokes as `UserIcon`, drawn in the circle's own coordinates.
 */
function Silhouette({ radius }) {
  const size = radius * 1.15
  return (
    <g
      className="jeevon-avatar-icon"
      data-avatar-icon=""
      transform={`translate(${-size / 2},${-size / 2}) scale(${size / 24})`}
    >
      <circle cx="12" cy="8.5" r="3.6" />
      <path d="M5.5 20a6.5 6.5 0 0 1 13 0" />
    </g>
  )
}

/**
 * One node: a circle with its labels underneath.
 *
 * A member is a filled circle in its status colour with a 3 px ring, their
 * initials in white, and their Member ID and name below. The tree's own root is
 * larger and has a gold ring. An open slot is an empty dashed circle with a
 * plus. Member versus slot is a *shape* difference (filled versus dashed), and
 * a member's status is also written in the hover card and the accessible name,
 * so colour is never the only signal.
 *
 * All paint — fill, stroke and font weight — comes from the `.jeevon-tree`
 * classes in `src/index.css`, never from attributes here. That is not a style
 * preference: `react-d3-tree` sets `stroke: #000; stroke-width: 2` on the `<g>`
 * it wraps every node in, and stroke is an *inherited* SVG property, so a label
 * that declares no stroke of its own inherits a 2 px black outline. The classes
 * carry an explicit `stroke: none`, which is the fix.
 *
 * Selection is tap-versus-drag rather than `onClick`. On a touch screen a click
 * fires at the end of a pan, which would select whatever node the finger
 * happened to lift over — so the pointer is tracked and only a short, still
 * gesture counts as a selection.
 *
 * The hover card is driven through `card` (an imperative handle) rather than
 * through state here, so moving the mouse across the tree never re-renders the
 * tree itself.
 */
function renderNode({ nodeDatum, onSelect, selectedKey, card }) {
  const vacant = nodeDatum.kind === 'vacant'
  const isRoot = !vacant && nodeDatum.depth === 0
  const selected = nodeKey(nodeDatum) === selectedKey
  const radius = avatarRadius(nodeDatum)
  const baselines = labelBaselines(nodeDatum)

  // One mutable record per node, holding the in-flight gesture.
  const gesture = { id: null, x: 0, y: 0, t: 0 }

  const handlers = {
    onPointerEnter: (event) => {
      // A finger landing on a node is as likely to be the start of a pan as a
      // tap, so touch only shows the card once the tap is confirmed below.
      if (event.pointerType !== 'touch') card.current?.show(nodeDatum, event.currentTarget)
    },
    onPointerDown: (event) => {
      gesture.id = event.pointerId
      gesture.x = event.clientX
      gesture.y = event.clientY
      gesture.t = event.timeStamp
    },
    onPointerUp: (event) => {
      if (gesture.id !== event.pointerId) return
      const element = event.currentTarget
      const decided = isTap({
        dx: event.clientX - gesture.x,
        dy: event.clientY - gesture.y,
        elapsed: event.timeStamp - gesture.t,
      })
      gesture.id = null
      if (!decided) return
      onSelect?.(nodeDatum)
      card.current?.show(nodeDatum, element)
    },
    onPointerCancel: () => {
      gesture.id = null
    },
    onPointerLeave: (event) => {
      gesture.id = null
      // A touch pointer "leaves" as soon as the finger lifts, which would close
      // the card the tap just opened. It closes on a pan or a tap elsewhere.
      if (event.pointerType !== 'touch') card.current?.hide(event.currentTarget)
    },
    onFocus: (event) => {
      if (isKeyboardFocus(event.currentTarget)) card.current?.show(nodeDatum, event.currentTarget)
    },
    onBlur: (event) => {
      card.current?.hide(event.currentTarget)
    },
    onKeyDown: (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        onSelect?.(nodeDatum)
      } else if (event.key === 'Escape') {
        card.current?.hide(event.currentTarget)
      }
    },
  }

  const halo = selected ? <circle className="jeevon-node-halo" r={radius + 5} /> : null

  if (vacant) {
    const arm = radius * 0.3
    return (
      <g
        className="jeevon-node jeevon-node--vacant cursor-pointer"
        data-tree-node="vacant"
        data-leg={nodeDatum.leg === 'right' ? 'right' : 'left'}
        role="button"
        tabIndex={0}
        aria-label={nodeAccessibleName(nodeDatum)}
        {...handlers}
      >
        <g className="jeevon-node-avatar">
          {halo}
          {/* Inset by the stroke's half-width, so the outer edge is `radius`. */}
          <circle className="jeevon-slot" r={radius - 1} />
          <path className="jeevon-slot-plus" d={`M${-arm},0 H${arm} M0,${-arm} V${arm}`} />
        </g>
        <text
          className="jeevon-tree-label jeevon-tree-label--slot"
          y={baselines.code}
          textAnchor="middle"
          fontSize={LABEL_FONT.code}
        >
          Open slot
        </text>
        <text
          className="jeevon-tree-label jeevon-tree-label--leg"
          y={baselines.name}
          textAnchor="middle"
          fontSize={LABEL_FONT.name}
        >
          {nodeDatum.leg === 'right' ? 'Right' : 'Left'}
        </text>
      </g>
    )
  }

  const tone = statusTone(nodeDatum.status)
  const initials = initialsOf(nodeDatum.fullName)
  const name = truncateName(nodeDatum.fullName)

  return (
    <g
      className="jeevon-node cursor-pointer"
      data-tree-node="member"
      data-tone={tone}
      data-root={isRoot ? '' : undefined}
      role="button"
      tabIndex={0}
      aria-label={nodeAccessibleName(nodeDatum)}
      {...handlers}
    >
      <g className="jeevon-node-avatar">
        {halo}
        {/* Inset by half the ring, so the ring's outer edge is `radius`. */}
        <circle
          className={`jeevon-avatar jeevon-avatar--${tone}${isRoot ? ' jeevon-avatar--root' : ''}`}
          r={radius - AVATAR.ring / 2}
        />
        {initials ? (
          <text
            className="jeevon-avatar-initials"
            textAnchor="middle"
            // Optical vertical centring that does not depend on
            // `dominant-baseline`, which Safari handles inconsistently.
            dy="0.35em"
            fontSize={isRoot ? 26 : 21}
          >
            {initials}
          </text>
        ) : (
          <Silhouette radius={radius} />
        )}
      </g>
      <text
        className="jeevon-tree-label jeevon-tree-label--code"
        data-tone={tone}
        y={baselines.code}
        textAnchor="middle"
        fontSize={LABEL_FONT.code}
      >
        {nodeDatum.memberCode}
      </text>
      {name && (
        <text
          className="jeevon-tree-label jeevon-tree-label--name"
          y={baselines.name}
          textAnchor="middle"
          fontSize={LABEL_FONT.name}
        >
          {name}
        </text>
      )}
    </g>
  )
}

/**
 * Whether focus arrived from the keyboard rather than a click or a tap, so a
 * mouse click does not open a second card on top of the hover one. Assumes
 * keyboard where `:focus-visible` cannot be asked about.
 */
function isKeyboardFocus(element) {
  try {
    return element.matches(':focus-visible')
  } catch {
    return true
  }
}

/** Whether two `{zoom, translate}` transforms are the same one. */
function sameView(a, b) {
  return (
    Boolean(a && b) &&
    a.zoom === b.zoom &&
    a.translate?.x === b.translate?.x &&
    a.translate?.y === b.translate?.y
  )
}

/** A stable identity for selection marking. Vacant slots have no member id. */
function nodeKey(node) {
  if (!node) return null
  return node.kind === 'vacant' ? node.id ?? null : node.memberId ?? node.memberCode ?? null
}

/* -------------------------------------------------------------------------- */
/* Hover card                                                                 */
/* -------------------------------------------------------------------------- */

/** Width of the hover card, in CSS px. Matches its `w-56`. */
const CARD_WIDTH = 224

/** Room needed above a circle to open the card upwards, in CSS px. */
const CARD_ROOM = 180

/** Where a node sits inside the chart container, in CSS px. */
function measureAnchor(element, container) {
  if (!element || typeof element.getBoundingClientRect !== 'function' || !container) return null
  const box = element.getBoundingClientRect()
  const frame = container.getBoundingClientRect()
  return {
    x: box.left + box.width / 2 - frame.left,
    top: box.top - frame.top,
    bottom: box.bottom - frame.top,
    width: frame.width,
  }
}

/** Position the card over the node, kept inside the container where possible. */
function cardStyle(anchor) {
  if (!anchor) return { left: 0, top: 0 }

  const half = CARD_WIDTH / 2
  let left = anchor.x
  if (anchor.width >= CARD_WIDTH + 16) {
    left = Math.min(Math.max(anchor.x, half + 8), anchor.width - half - 8)
  } else if (anchor.width > 0) {
    left = anchor.width / 2
  }

  return anchor.top >= CARD_ROOM
    ? { left, top: anchor.top - 8, transform: 'translate(-50%, -100%)' }
    : { left, top: anchor.bottom + 8, transform: 'translate(-50%, 0)' }
}

/**
 * The small card shown while a member circle is hovered, focused or tapped:
 * full name, Member ID, status, and — where the data has them — joined date and
 * left/right team sizes.
 *
 * Owns its own state and is driven through `ref` (`show`, `hide`, `hideAll`), so
 * showing it re-renders this component alone and never the tree. It is HTML
 * over the chart rather than SVG inside it, so it stays readable at every zoom
 * and is never painted under a neighbouring node.
 *
 * `pointer-events: none`, so it can never sit between the pointer and the
 * circle it describes or swallow a pan.
 */
function NodeCard({ containerRef, ref }) {
  const id = useId()
  const [card, setCard] = useState(null)
  const ownerRef = useRef(null)

  useImperativeHandle(
    ref,
    () => {
      const release = () => {
        ownerRef.current?.removeAttribute?.('aria-describedby')
        ownerRef.current = null
      }

      return {
        show(node, element) {
          if (!node || node.kind === 'vacant') {
            release()
            setCard(null)
            return
          }
          if (ownerRef.current !== element) release()
          // Set by hand because the node is rendered by the library and is not
          // re-rendered when the card changes; React does not own this attribute.
          element?.setAttribute?.('aria-describedby', id)
          ownerRef.current = element ?? null
          setCard({ node, anchor: measureAnchor(element, containerRef.current) })
        },
        hide(element) {
          // Only the node that opened the card may close it, so a late `leave`
          // from the previous node cannot close the next node's card.
          if (element && element !== ownerRef.current) return
          release()
          setCard(null)
        },
        hideAll() {
          release()
          setCard(null)
        },
      }
    },
    [containerRef, id],
  )

  if (!card) return null

  const { node, anchor } = card
  const tone = statusTone(node.status)
  const team = node.team
  const partial = Boolean(team?.left?.partial || team?.right?.partial)
  const fullName = typeof node.fullName === 'string' ? node.fullName.trim() : ''

  return (
    <div
      id={id}
      role="tooltip"
      data-node-card=""
      className="pointer-events-none absolute z-20 w-56 rounded-xl border border-sand bg-ivory px-3.5 py-3 text-left shadow-lift"
      style={cardStyle(anchor)}
    >
      <p className="text-sm leading-snug font-semibold break-words text-ink">
        {fullName || 'Name not given'}
      </p>
      <p className="mt-0.5 font-mono text-xs font-semibold text-ink-soft">{node.memberCode}</p>

      <dl className="mt-2.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        <dt className="text-muted">Status</dt>
        <dd className="flex items-center gap-1.5 font-medium text-ink">
          <span aria-hidden="true" className={`size-2 rounded-full jeevon-dot--${tone}`} />
          {statusText(node.status)}
        </dd>

        {node.joinedAt && (
          <>
            <dt className="text-muted">Joined</dt>
            <dd className="text-ink">{formatDate(node.joinedAt)}</dd>
          </>
        )}

        {team && (
          <>
            <dt className="text-muted">Left team</dt>
            <dd className="text-ink">{formatTeamCount(team.left)}</dd>
            <dt className="text-muted">Right team</dt>
            <dd className="text-ink">{formatTeamCount(team.right)}</dd>
          </>
        )}
      </dl>

      {partial && (
        <p className="mt-2 text-[11px] leading-snug text-muted">
          + means there may be more below the levels shown.
        </p>
      )}
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* Legend                                                                     */
/* -------------------------------------------------------------------------- */

const LEGEND = [
  { key: 'active', label: 'Active' },
  { key: 'pending', label: 'Pending' },
  { key: 'blocked', label: 'Blocked' },
  { key: 'root', label: 'Top of tree' },
  { key: 'vacant', label: 'Open slot' },
]

/** A legend swatch, painted by the same classes as the circles it explains. */
function Swatch({ kind }) {
  let shape
  if (kind === 'vacant') {
    shape = (
      <>
        <circle className="jeevon-slot jeevon-slot--swatch" r="6" />
        <path className="jeevon-slot-plus jeevon-slot--swatch" d="M-2.5,0 H2.5 M0,-2.5 V2.5" />
      </>
    )
  } else if (kind === 'root') {
    shape = <circle className="jeevon-avatar jeevon-avatar--active jeevon-avatar--root jeevon-avatar--swatch" r="6" />
  } else {
    shape = <circle className={`jeevon-avatar jeevon-avatar--${kind} jeevon-avatar--swatch`} r="6" />
  }

  return (
    <svg viewBox="-8 -8 16 16" className="size-4 shrink-0" aria-hidden="true" focusable="false">
      {shape}
    </svg>
  )
}

function Legend({ className = '' }) {
  return (
    <div className={`pointer-events-none absolute z-10 max-w-[calc(100%-1.5rem)] ${className}`}>
      <ul
        aria-label="Legend"
        className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-sand/80 bg-ivory/90 px-3 py-1.5 text-[11px] leading-5 text-ink-soft shadow-soft"
      >
        {LEGEND.map((item) => (
          <li key={item.key} data-legend={item.key} className="flex items-center gap-1.5">
            <Swatch kind={item.key} />
            {item.label}
          </li>
        ))}
      </ul>
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* Controls                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * A chart control.
 *
 * `size-11` is 44 CSS pixels, the minimum comfortable touch target, and the
 * stack spaces them with `gap-2` so two adjacent targets never overlap. These
 * are ordinary HTML buttons in our own DOM, untouched by the library's injected
 * stylesheet, so they keep normal Tailwind utilities.
 */
function ControlButton({ onClick, label, disabled = false, children }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      disabled={disabled}
      className="grid size-11 place-items-center rounded-full border border-sand bg-ivory/95 text-xl leading-none font-medium text-ink shadow-soft transition-colors hover:bg-cream focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sage-600 disabled:cursor-not-allowed disabled:text-muted"
    >
      {children}
    </button>
  )
}

/* -------------------------------------------------------------------------- */
/* One drawing surface                                                        */
/* -------------------------------------------------------------------------- */

/**
 * One chart surface — inline or expanded.
 *
 * Each instance owns its own container, measured viewport, zoom, pan, live
 * transform and hover card, so the inline chart and the expanded one cannot
 * leak views into each other. That separation is what lets the inline view be
 * preserved untouched while the expanded one is open.
 *
 * Fitting is two-pass by necessity. Nothing can be measured until the tree has
 * been drawn, so the surface opens on a provisional transform — default zoom,
 * root centred — and then, on the next frame, measures the drawn content and
 * applies the real fit. The provisional transform is deliberately the same state
 * as the "cannot measure" fallback, so the degenerate path is not a special
 * case: it is simply the first pass never being superseded.
 */
function TreeCanvas({
  data,
  onSelect,
  selectedKey,
  fitOnMount,
  className = '',
  controlsClassName = '',
  legendClassName = '',
  extraControls = null,
}) {
  const containerRef = useRef(null)
  const cardRef = useRef(null)
  const [view, setView] = useState(null)

  // The live transform, updated by `react-d3-tree` on every wheel, drag and
  // pinch, so the +/- buttons act from where the user actually is.
  const liveRef = useRef(null)
  // The transform last handed to the library as props. Held in a ref because
  // the library binds its zoom listener once and keeps calling the `onUpdate`
  // it was bound with, so a closure over `view` would be stale.
  const viewRef = useRef(null)
  // The fit computed for the current viewport, so Reset returns to it.
  const fitRef = useRef(null)

  // Bumped by Reset to remount the library's tree; see `resetView`.
  const [epoch, setEpoch] = useState(0)

  const applyView = useCallback((next) => {
    // The card is positioned in screen space, so a change of view leaves it
    // pointing at the wrong place. Re-applying the same view (the second fit
    // pass, a resize that changes nothing) must not close a card just opened.
    if (!sameView(next, viewRef.current)) cardRef.current?.hideAll()
    liveRef.current = next
    viewRef.current = next
    setView(next)
    return next
  }, [])

  /** Measure and fit. Falls back to the provisional transform when it cannot. */
  const fit = useCallback(() => {
    const viewport = readViewportBox(containerRef.current)
    if (!viewport) return null

    const provisional = rootCentredTransform(viewport)

    if (!fitOnMount) {
      fitRef.current = provisional
      return applyView(provisional)
    }

    const content = readContentBox(containerRef.current)
    const fitted = content ? computeFit(content, viewport) : null
    const next = fitted
      ? { zoom: fitted.zoom, translate: fitted.translate }
      : provisional

    fitRef.current = next
    return applyView(next)
  }, [applyView, fitOnMount])

  // First pass: provisional transform, so the tree is drawn and measurable.
  useEffect(() => {
    const viewport = readViewportBox(containerRef.current)
    if (viewport) applyView(rootCentredTransform(viewport))
  }, [applyView])

  // Second pass: once drawn, measure and fit. `requestAnimationFrame` rather
  // than a layout effect, because the SVG has to exist before it can be
  // measured.
  useEffect(() => {
    if (!view) return undefined
    let frame = 0
    frame = requestAnimationFrame(() => fit())
    return () => cancelAnimationFrame(frame)
    // Deliberately keyed on `data` and not on `view`: re-fitting on every view
    // change would fight the user's own panning.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, fit])

  // Re-measure on container resize and on orientation change.
  useEffect(() => {
    const onResize = () => fit()

    if (typeof ResizeObserver !== 'undefined' && containerRef.current) {
      const observer = new ResizeObserver(onResize)
      observer.observe(containerRef.current)
      window.addEventListener('orientationchange', onResize)
      return () => {
        observer.disconnect()
        window.removeEventListener('orientationchange', onResize)
      }
    }

    window.addEventListener('resize', onResize)
    window.addEventListener('orientationchange', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      window.removeEventListener('orientationchange', onResize)
    }
  }, [fit])

  function zoomBy(delta) {
    const current = liveRef.current
    if (!current) return
    const next = clampZoom((current.zoom || DEFAULT_ZOOM) + delta)
    // Keep the current pan; change only the scale.
    applyView({ zoom: next, translate: current.translate })
  }

  /**
   * Return to the fitted view.
   *
   * Recomputed rather than replayed, so Reset still works after a resize. And
   * the library's tree is remounted, because a drag or a wheel zoom moves it
   * outside React: `react-d3-tree` writes the new transform straight onto its
   * `<g>` and into d3's own zoom state. When Reset then hands back the same
   * props it already had, React sees nothing to change and the tree stays where
   * the user left it. A fresh mount takes its transform, and d3's, from props.
   */
  function resetView() {
    cardRef.current?.hideAll()
    setEpoch((n) => n + 1)
    if (!fit() && fitRef.current) applyView(fitRef.current)
  }

  /**
   * Track the library's transform.
   *
   * It reports on every wheel, drag and pinch — and also after each of its own
   * re-renders, when it reports the transform it was given as *props*, not the
   * one a pan has since moved it to. That echo is not a move: taking it as one
   * would reset the live transform to before the pan (so the next +/- press
   * jumps back) and close the card a tap just opened, since a tap re-renders
   * the tree to mark the selection.
   */
  function handleUpdate(update) {
    if (!update) return
    const next = { zoom: update.zoom, translate: update.translate }
    if (sameView(next, liveRef.current) || sameView(next, viewRef.current)) return
    liveRef.current = next
    cardRef.current?.hideAll()
  }

  /** A press on the empty canvas closes a card a tap left open. */
  function handleCanvasPointerDown(event) {
    if (!event.target?.closest?.('[data-tree-node]')) cardRef.current?.hideAll()
  }

  return (
    <div
      ref={containerRef}
      // `touch-action: none` lets a finger pan and pinch the tree instead of
      // scrolling the page behind it.
      className={`jeevon-tree relative w-full overflow-hidden ${className}`}
      style={{ touchAction: 'none' }}
      onPointerDown={handleCanvasPointerDown}
    >
      <div className={`absolute z-10 flex flex-col gap-2 ${controlsClassName}`}>
        <ControlButton label="Zoom in" onClick={() => zoomBy(ZOOM_STEP)}>
          +
        </ControlButton>
        <ControlButton label="Zoom out" onClick={() => zoomBy(-ZOOM_STEP)}>
          −
        </ControlButton>
        <ControlButton label="Reset view" onClick={resetView}>
          <span className="text-base">⟲</span>
        </ControlButton>
        {extraControls}
      </div>

      {data && <Legend className={legendClassName} />}

      {view && data && (
        <Tree
          key={epoch}
          data={data}
          orientation="vertical"
          translate={view.translate}
          zoom={view.zoom}
          nodeSize={NODE_SIZE}
          separation={SEPARATION}
          scaleExtent={{ min: ZOOM_RANGE.min, max: ZOOM_RANGE.max }}
          pathFunc={linkPath}
          pathClassFunc={() => 'jeevon-tree-link'}
          collapsible={false}
          zoomable
          draggable
          enableLegacyTransitions={false}
          onUpdate={handleUpdate}
          renderCustomNodeElement={(props) =>
            renderNode({ ...props, onSelect, selectedKey, card: cardRef })
          }
        />
      )}

      <NodeCard ref={cardRef} containerRef={containerRef} />
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* The chart                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * @param {object} props
 * @param {object|null} props.data  Built hierarchy root.
 * @param {(node: object) => void} [props.onSelect]
 */
export default function TreeChart({ data, onSelect }) {
  const [expanded, setExpanded] = useState(false)
  const [selectedKey, setSelectedKey] = useState(null)
  const panelRef = useRef(null)

  /**
   * Where focus goes when the expanded view closes.
   *
   * Looked up by accessible name at close time rather than held in a ref,
   * because the control lives inside `TreeCanvas` and a ref would have to be
   * threaded through it for no other reason. Falls back to the panel itself,
   * which is why it carries `tabIndex={-1}`.
   */
  const restoreFocus = useCallback(() => {
    const button = panelRef.current?.querySelector('[aria-label="Expand tree"]')
    return button ?? panelRef.current
  }, [])

  const canExpand = Boolean(data)

  const handleSelect = useCallback(
    (node) => {
      setSelectedKey(nodeKey(node))
      onSelect?.(node)
    },
    [onSelect],
  )

  // Close on Escape is owned by `Modal`; this only has to stop offering the
  // control when there is nothing to expand.
  const rootCode = data?.memberCode ? ` for ${data.memberCode}` : ''

  return (
    <div ref={panelRef} tabIndex={-1}>
      <TreeCanvas
        data={data}
        onSelect={handleSelect}
        selectedKey={selectedKey}
        fitOnMount={false}
        className="h-[70vh] min-h-[26rem] rounded-2xl border border-sand/80 bg-cream/40"
        controlsClassName="top-3 right-3"
        legendClassName="bottom-3 left-3"
        extraControls={
          <ControlButton
            label="Expand tree"
            onClick={() => setExpanded(true)}
            disabled={!canExpand}
          >
            <span className="text-base">⤢</span>
          </ControlButton>
        }
      />

      {expanded && (
        <Modal
          label={`Expanded network tree${rootCode}`}
          closeLabel="Close expanded tree"
          onClose={() => setExpanded(false)}
          restoreFocusTo={restoreFocus}
          className="bg-cream/40"
        >
          <TreeCanvas
            data={data}
            onSelect={handleSelect}
            selectedKey={selectedKey}
            fitOnMount
            className="h-full"
            // Below the close control, and clear of a notch on a phone.
            controlsClassName="top-[max(4.25rem,calc(env(safe-area-inset-top)+3.75rem))] right-[max(0.75rem,env(safe-area-inset-right))]"
            legendClassName="bottom-[max(0.75rem,env(safe-area-inset-bottom))] left-[max(0.75rem,env(safe-area-inset-left))]"
          />
        </Modal>
      )}
    </div>
  )
}
