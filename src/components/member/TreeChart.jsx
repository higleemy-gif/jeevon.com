import { useCallback, useEffect, useRef, useState } from 'react'
import Tree from 'react-d3-tree'

import Modal from '../ui/Modal'
import {
  CARD,
  DEFAULT_ZOOM,
  LABEL_CLEARANCE,
  NODE_SIZE,
  SEPARATION,
  ZOOM_RANGE,
  ZOOM_STEP,
  clampZoom,
  computeFit,
  isTap,
  nodeAccessibleName,
  rootCentredTransform,
  truncateLabel,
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
 * transform — so the result is the union of cards, borders and labels in layout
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

/** Horizontal room a label has inside its card, in layout units. */
const LABEL_ROOM = {
  member: CARD.member.width - 2 * LABEL_CLEARANCE.x,
  vacant: CARD.vacant.width - 2 * LABEL_CLEARANCE.x,
}

/**
 * One node.
 *
 * A member is a light card with a thin sage border; a vacant slot is a dashed
 * outline. The distinction is a *shape* difference, not only a colour one, so it
 * survives for anyone who cannot tell sage from sand.
 *
 * All paint — fill, stroke and font weight — comes from the `.jeevon-tree`
 * classes in `src/index.css`, never from attributes here. That is not a style
 * preference: `react-d3-tree` sets `stroke: #000; stroke-width: 2` on the `<g>`
 * it wraps every node in, and stroke is an *inherited* SVG property, so a label
 * that declares no stroke of its own inherits a 2 px black outline and renders
 * as heavy near-black type whatever its font weight says. The classes carry an
 * explicit `stroke: none`, which is the fix.
 *
 * Selection is tap-versus-drag rather than `onClick`. On a touch screen a click
 * fires at the end of a pan, which would select whatever node the finger
 * happened to lift over — so the pointer is tracked and only a short, still
 * gesture counts as a selection.
 */
function renderNode({ nodeDatum, onSelect, selectedKey }) {
  const vacant = nodeDatum.kind === 'vacant'
  const isRoot = nodeDatum.depth === 0
  const selected = nodeKey(nodeDatum) === selectedKey

  // One mutable record per node, holding the in-flight gesture.
  const gesture = { id: null, x: 0, y: 0, t: 0 }

  const pointerHandlers = {
    onPointerDown: (event) => {
      gesture.id = event.pointerId
      gesture.x = event.clientX
      gesture.y = event.clientY
      gesture.t = event.timeStamp
    },
    onPointerUp: (event) => {
      if (gesture.id !== event.pointerId) return
      const decided = isTap({
        dx: event.clientX - gesture.x,
        dy: event.clientY - gesture.y,
        elapsed: event.timeStamp - gesture.t,
      })
      gesture.id = null
      if (decided) onSelect?.(nodeDatum)
    },
    onPointerCancel: () => {
      gesture.id = null
    },
    onPointerLeave: () => {
      gesture.id = null
    },
    onKeyDown: (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        onSelect?.(nodeDatum)
      }
    },
  }

  if (vacant) {
    return (
      <g
        className="cursor-pointer"
        role="button"
        tabIndex={0}
        aria-label={nodeAccessibleName(nodeDatum)}
        {...pointerHandlers}
      >
        <rect
          className={`jeevon-node-card jeevon-node-card--vacant${
            selected ? ' jeevon-node-card--selected' : ''
          }`}
          x={-CARD.vacant.width / 2}
          y={-CARD.vacant.height / 2}
          width={CARD.vacant.width}
          height={CARD.vacant.height}
          rx={12}
        />
        <text
          className="jeevon-tree-label jeevon-tree-label--slot"
          x={0}
          y={-1}
          textAnchor="middle"
          fontSize={11}
        >
          Open slot
        </text>
        <text
          className="jeevon-tree-label jeevon-tree-label--leg"
          x={0}
          y={13}
          textAnchor="middle"
          fontSize={9}
        >
          {nodeDatum.leg === 'right' ? 'right' : 'left'}
        </text>
      </g>
    )
  }

  const name = truncateLabel(String(nodeDatum.fullName ?? ''), {
    fontSize: 10,
    available: LABEL_ROOM.member,
  })
  const hasName = name.trim() !== ''

  return (
    <g
      className="cursor-pointer"
      role="button"
      tabIndex={0}
      aria-label={nodeAccessibleName(nodeDatum)}
      {...pointerHandlers}
    >
      <rect
        className={`jeevon-node-card ${
          isRoot ? 'jeevon-node-card--root' : 'jeevon-node-card--member'
        }${selected ? ' jeevon-node-card--selected' : ''}`}
        x={-CARD.member.width / 2}
        y={-CARD.member.height / 2}
        width={CARD.member.width}
        height={CARD.member.height}
        rx={12}
      />
      <text
        className="jeevon-tree-label jeevon-tree-label--code"
        x={0}
        // Centred vertically when it is the only label on the card.
        y={hasName ? -3 : 4}
        textAnchor="middle"
        fontSize={12}
      >
        {nodeDatum.memberCode}
      </text>
      {hasName && (
        <text
          className="jeevon-tree-label jeevon-tree-label--name"
          x={0}
          y={13}
          textAnchor="middle"
          fontSize={10}
        >
          {name}
        </text>
      )}
    </g>
  )
}

/** A stable identity for selection marking. Vacant slots have no member id. */
function nodeKey(node) {
  if (!node) return null
  return node.kind === 'vacant' ? node.id ?? null : node.memberId ?? node.memberCode ?? null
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
 * Each instance owns its own container, measured viewport, zoom, pan and live
 * transform, so the inline chart and the expanded one cannot leak views into
 * each other. That separation is what lets the inline view be preserved
 * untouched while the expanded one is open.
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
  extraControls = null,
}) {
  const containerRef = useRef(null)
  const [view, setView] = useState(null)

  // The live transform, updated by `react-d3-tree` on every wheel, drag and
  // pinch, so the +/- buttons act from where the user actually is.
  const liveRef = useRef(null)
  // The fit computed for the current viewport, so Reset returns to it.
  const fitRef = useRef(null)

  const applyView = useCallback((next) => {
    liveRef.current = next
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

  function resetView() {
    // Recomputed rather than replayed, so Reset still works after a resize.
    if (!fit() && fitRef.current) applyView(fitRef.current)
  }

  return (
    <div
      ref={containerRef}
      // `touch-action: none` lets a finger pan and pinch the tree instead of
      // scrolling the page behind it.
      className={`jeevon-tree relative w-full overflow-hidden ${className}`}
      style={{ touchAction: 'none' }}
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

      {view && data && (
        <Tree
          data={data}
          orientation="vertical"
          translate={view.translate}
          zoom={view.zoom}
          nodeSize={NODE_SIZE}
          separation={SEPARATION}
          scaleExtent={{ min: ZOOM_RANGE.min, max: ZOOM_RANGE.max }}
          pathFunc="step"
          pathClassFunc={() => 'jeevon-tree-link'}
          collapsible={false}
          zoomable
          draggable
          enableLegacyTransitions={false}
          onUpdate={(update) => {
            if (update) liveRef.current = { zoom: update.zoom, translate: update.translate }
          }}
          renderCustomNodeElement={(props) =>
            renderNode({ ...props, onSelect, selectedKey })
          }
        />
      )}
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
          />
        </Modal>
      )}
    </div>
  )
}
