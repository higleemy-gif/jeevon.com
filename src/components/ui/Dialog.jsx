import { useEffect, useId, useRef } from 'react'
import { createPortal } from 'react-dom'

/**
 * A small dialog: a centred card on a dimmed page, or a bottom sheet under
 * 640px.
 *
 * `Modal.jsx` is the full-screen dialog the tree chart opens into; this one is
 * for a sentence and two buttons, or a two-field form. It does the four things
 * a dialog must: it takes focus on open, keeps Tab inside itself, closes on
 * Escape and on a click outside, and hands focus back on close.
 *
 * Rendered through a portal into `<body>` because the member header carries
 * `backdrop-filter`, which makes it the containing block for any `fixed`
 * descendant. A dialog rendered inside the header would be pinned to the header
 * rather than to the viewport.
 *
 * @param {object} props
 * @param {string} props.title
 * @param {React.ReactNode} [props.description]
 * @param {() => void} props.onClose
 * @param {'dialog'|'alertdialog'} [props.role='dialog']
 * @param {React.RefObject<HTMLElement>} [props.initialFocusRef]  Focused on
 *        open; defaults to the first focusable control.
 * @param {React.RefObject<HTMLElement>} [props.returnFocusRef]   Focused on
 *        close; defaults to whatever had focus when the dialog opened.
 * @param {React.ReactNode} props.children
 */
export default function Dialog({
  title,
  description,
  onClose,
  role = 'dialog',
  initialFocusRef,
  returnFocusRef,
  children,
}) {
  const uid = useId()
  const titleId = `${uid}-title`
  const descriptionId = `${uid}-description`
  const panelRef = useRef(null)

  // Read through refs so a caller passing fresh functions or refs on every
  // render does not re-run the focus effect mid-open.
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const initialFocusRefRef = useRef(initialFocusRef)
  const returnFocusRefRef = useRef(returnFocusRef)

  useEffect(() => {
    const opener = document.activeElement
    const panel = panelRef.current
    const target = initialFocusRefRef.current?.current ?? focusableWithin(panel)[0] ?? panel
    target?.focus()

    return () => {
      const back = returnFocusRefRef.current?.current ?? opener
      if (back && back !== document.body && back.isConnected && typeof back.focus === 'function') {
        back.focus()
      }
    }
  }, [])

  function onKeyDown(event) {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onCloseRef.current?.()
      return
    }

    if (event.key !== 'Tab') return

    const focusable = focusableWithin(panelRef.current)
    if (focusable.length === 0) {
      event.preventDefault()
      return
    }

    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    const active = document.activeElement

    if (event.shiftKey && (active === first || !focusable.includes(active))) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && (active === last || !focusable.includes(active))) {
      event.preventDefault()
      first.focus()
    }
  }

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-end justify-center font-sans sm:items-center sm:p-6">
      <div
        aria-hidden="true"
        data-dialog-backdrop=""
        onMouseDown={() => onCloseRef.current?.()}
        className="absolute inset-0 bg-ink/40 backdrop-blur-[2px]"
      />

      <div
        ref={panelRef}
        role={role}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="relative w-full rounded-t-[1.75rem] border border-sand/80 bg-ivory px-6 pt-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] shadow-lift focus:outline-none sm:max-w-sm sm:rounded-[1.75rem] sm:pb-6"
      >
        <h2 id={titleId} className="font-serif text-2xl text-ink">
          {title}
        </h2>
        {description && (
          <p id={descriptionId} className="mt-2 text-sm leading-relaxed text-ink-soft">
            {description}
          </p>
        )}
        {children}
      </div>
    </div>,
    document.body,
  )
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

function focusableWithin(panel) {
  if (!panel) return []
  return Array.from(panel.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
    (element) => !element.closest('[hidden],[inert]'),
  )
}
