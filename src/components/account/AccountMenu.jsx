import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Link } from 'react-router'
import { copyText } from '../../lib/clipboard'
import { firstNameOf, initialsOf } from '../../lib/names'
import {
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  KeyIcon,
  LogOutIcon,
  SpinnerIcon,
  UserIcon,
} from '../icons'
import Dialog from '../ui/Dialog'
import { Button } from '../ui/Panel'
import ChangePasswordDialog from './ChangePasswordDialog'

/**
 * The account (avatar) menu at the right of the member and admin headers.
 *
 * A menu button in the WAI-ARIA sense: a `<button aria-haspopup="menu">` that
 * opens a `role="menu"` of `role="menuitem"` entries. Arrow keys, Home and End
 * move between entries, Enter activates, Escape and a click outside close it,
 * and Tab leaves it. Every way of closing it except Tab and an outside click on
 * something focusable puts focus back on the avatar button.
 *
 * Under 640px it opens as a bottom sheet with 48px rows instead of a dropdown.
 * That switch is CSS only — the same element with different `sm:` classes — so
 * there is no media-query state to fall out of step with the layout.
 *
 * The panel is portalled into `<body>`. The member header carries
 * `backdrop-filter`, which makes it the containing block for `fixed`
 * descendants, so a bottom sheet rendered inside it would be pinned to the
 * header instead of the bottom of the screen. The desktop dropdown is positioned
 * from the trigger's bounding box; the header is sticky at the top, so that box
 * does not move while the page scrolls.
 *
 * @param {object} props
 * @param {string|null} [props.name]        Full name. Initials and the short
 *                                          label come from it.
 * @param {string|null} [props.email]       Shown under the name when there is
 *                                          no Member ID (the admin console).
 * @param {string|null} [props.memberCode]  Shown with a copy button.
 * @param {string|null} [props.status]      'active' | 'inactive' | 'blocked'.
 * @param {string|null} [props.roleLabel]   e.g. 'Administrator'.
 * @param {MenuItem[][]} [props.sections]   Groups of entries, divided by
 *                                          separators. Sign out is always added
 *                                          as the last group.
 * @param {'light'|'dark'} [props.tone]     The header the trigger sits on.
 * @param {() => Promise<void>|void} props.onSignOut
 *
 * @typedef {object} MenuItem
 * @property {string} key
 * @property {string} label
 * @property {React.ComponentType<{className?: string}>} [icon]
 * @property {string|object} [to]             Route link.
 * @property {string} [href]                  External link, opened in a new tab.
 * @property {'change-password'} [action]     A built-in action.
 * @property {() => Promise<string|void>} [onSelect]  Custom action. A string it
 *           resolves with is shown briefly under the avatar, e.g. "Link copied".
 */
export default function AccountMenu({
  name = null,
  email = null,
  memberCode = null,
  status = null,
  roleLabel = null,
  sections = [],
  tone = 'light',
  onSignOut,
}) {
  const uid = useId()
  const triggerId = `${uid}-trigger`
  const menuId = `${uid}-menu`

  const triggerRef = useRef(null)
  const panelRef = useRef(null)
  const cancelSignOutRef = useRef(null)

  const [open, setOpen] = useState(false)
  // Which entry takes focus when the menu opens: ArrowUp on the trigger opens
  // it at the bottom, everything else at the top.
  const [openAt, setOpenAt] = useState('first')
  const [position, setPosition] = useState({ top: 0, right: 0 })
  const [dialog, setDialog] = useState(null) // null | 'password' | 'sign-out'
  const [signingOut, setSigningOut] = useState(false)
  const [idCopy, setIdCopy] = useState('') // '' | 'copied' | 'failed'
  const [toast, setToast] = useState('')

  const idCopyTimer = useRef(0)
  const toastTimer = useRef(0)

  useEffect(
    () => () => {
      window.clearTimeout(idCopyTimer.current)
      window.clearTimeout(toastTimer.current)
    },
    [],
  )

  const initials = initialsOf(name)
  const shortLabel = firstNameOf(name)
  const heading = name || email || 'Your account'

  /* ---- open / close ---------------------------------------------------- */

  const openMenu = useCallback((at = 'first') => {
    setOpenAt(at)
    setOpen(true)
  }, [])

  const close = useCallback(({ restoreFocus = true } = {}) => {
    setOpen(false)
    if (restoreFocus) triggerRef.current?.focus()
  }, [])

  // Measured before paint so the dropdown never flashes at (0, 0).
  useLayoutEffect(() => {
    if (!open) return undefined

    function measure() {
      const rect = triggerRef.current?.getBoundingClientRect()
      if (!rect) return
      const viewportWidth = document.documentElement.clientWidth || window.innerWidth
      setPosition({
        top: Math.round(rect.bottom + 8),
        right: Math.max(8, Math.round(viewportWidth - rect.right)),
      })
    }

    measure()
    window.addEventListener('resize', measure)
    window.addEventListener('scroll', measure, { passive: true })
    return () => {
      window.removeEventListener('resize', measure)
      window.removeEventListener('scroll', measure)
    }
  }, [open])

  // Focus the first menu entry (or the last) once the panel is in the
  // document. "First" is the first `menuitem`, not the Copy Member ID button
  // above the menu, which is reachable with ArrowUp from there.
  useEffect(() => {
    if (!open) return
    const panel = panelRef.current
    const items = navigable(panel)
    const target =
      openAt === 'last' ? items[items.length - 1] : panel?.querySelector('[role="menuitem"]')
    target?.focus()
  }, [open, openAt])

  // Outside click and Escape, only while open.
  useEffect(() => {
    if (!open) return undefined

    function onPointerDown(event) {
      const target = event.target
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return

      close({ restoreFocus: false })

      // A click on something focusable keeps the focus it was given. A click on
      // empty page would leave focus on <body>, so hand it back to the avatar.
      window.setTimeout(() => {
        const active = document.activeElement
        if (!active || active === document.body) triggerRef.current?.focus()
      }, 0)
    }

    function onKeyDown(event) {
      if (event.key !== 'Escape') return
      event.preventDefault()
      close()
    }

    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('touchstart', onPointerDown, { passive: true })
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('touchstart', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, close])

  /* ---- keyboard -------------------------------------------------------- */

  function onTriggerKeyDown(event) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      openMenu('first')
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      openMenu('last')
    }
  }

  function onPanelKeyDown(event) {
    const items = navigable(panelRef.current)
    if (items.length === 0) return

    const index = items.indexOf(document.activeElement)
    const focusAt = (next) => items[(next + items.length) % items.length].focus()

    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault()
        focusAt(index + 1)
        break
      case 'ArrowUp':
        event.preventDefault()
        focusAt(index === -1 ? items.length - 1 : index - 1)
        break
      case 'Home':
        event.preventDefault()
        focusAt(0)
        break
      case 'End':
        event.preventDefault()
        focusAt(items.length - 1)
        break
      case 'Tab':
        // Leave the menu. Focus goes to the trigger first so the browser's own
        // Tab step continues from there, onto whatever follows the avatar,
        // rather than from a menu entry that is about to be removed.
        triggerRef.current?.focus()
        setOpen(false)
        break
      default:
        break
    }
  }

  /* ---- actions --------------------------------------------------------- */

  async function copyMemberId() {
    const ok = await copyText(memberCode)
    setIdCopy(ok ? 'copied' : 'failed')
    window.clearTimeout(idCopyTimer.current)
    idCopyTimer.current = window.setTimeout(() => setIdCopy(''), 2000)
  }

  function showToast(message) {
    setToast(message)
    window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast(''), 2000)
  }

  async function runCustom(item) {
    close()
    const message = await item.onSelect?.()
    if (typeof message === 'string' && message) showToast(message)
  }

  function openDialog(which) {
    // Focus goes to the dialog, and comes back to the trigger when it closes.
    setOpen(false)
    setDialog(which)
  }

  async function confirmSignOut() {
    setSigningOut(true)
    try {
      await onSignOut?.()
    } finally {
      setSigningOut(false)
      setDialog(null)
    }
  }

  /* ---- render ---------------------------------------------------------- */

  const allSections = [
    ...sections.filter((section) => section.length > 0),
    [{ key: 'sign-out', label: 'Sign out', icon: LogOutIcon, action: 'sign-out', danger: true }],
  ]

  const triggerTone =
    tone === 'dark'
      ? 'text-ivory hover:bg-ivory/10 focus-visible:outline-ivory'
      : 'text-ink hover:bg-cream'

  function renderItem(item) {
    const Icon = item.icon
    const className = `${ITEM_CLASSES} ${
      item.danger
        ? 'text-red-700 hover:bg-red-50 focus:bg-red-50'
        : 'text-ink hover:bg-cream focus:bg-cream'
    }`
    const content = (
      <>
        {Icon && (
          <Icon
            className={`size-5 shrink-0 ${item.danger ? 'text-red-700' : 'text-sage-600'}`}
          />
        )}
        <span className="min-w-0 flex-1 truncate">{item.label}</span>
      </>
    )

    if (item.to) {
      return (
        <Link
          key={item.key}
          to={item.to}
          role="menuitem"
          tabIndex={-1}
          data-menu-nav=""
          onClick={() => close()}
          className={className}
        >
          {content}
        </Link>
      )
    }

    if (item.href) {
      return (
        <a
          key={item.key}
          href={item.href}
          target="_blank"
          rel="noopener noreferrer"
          role="menuitem"
          tabIndex={-1}
          data-menu-nav=""
          onClick={() => close()}
          className={className}
        >
          {content}
        </a>
      )
    }

    const onClick =
      item.action === 'change-password'
        ? () => openDialog('password')
        : item.action === 'sign-out'
          ? () => openDialog('sign-out')
          : () => runCustom(item)

    return (
      <button
        key={item.key}
        type="button"
        role="menuitem"
        tabIndex={-1}
        data-menu-nav=""
        onClick={onClick}
        className={className}
      >
        {content}
      </button>
    )
  }

  return (
    <div className="relative">
      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label="Account menu"
        onClick={() => (open ? close() : openMenu('first'))}
        onKeyDown={onTriggerKeyDown}
        className={`flex items-center gap-2 rounded-full p-1 transition-colors duration-200 sm:pr-3 ${triggerTone}`}
      >
        <Avatar initials={initials} />
        {shortLabel && (
          <span className="hidden max-w-[9rem] truncate text-sm font-semibold sm:inline">
            {shortLabel}
          </span>
        )}
        <ChevronDownIcon
          className={`size-4 shrink-0 transition-transform duration-200 ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {/* Outcome of an action that closed the menu, e.g. "Link copied".
          Always mounted, so screen readers are already watching it. */}
      <div
        role="status"
        aria-live="polite"
        className="pointer-events-none absolute top-full right-0 z-50 mt-2 rounded-full bg-ink px-4 py-2 text-xs font-semibold whitespace-nowrap text-ivory shadow-lift empty:hidden"
      >
        {toast}
      </div>

      {open &&
        createPortal(
          <>
            {/* The bottom sheet's scrim. Desktop has none. */}
            <div aria-hidden="true" className="fixed inset-0 z-50 bg-ink/40 sm:hidden" />

            <div
              ref={panelRef}
              data-account-menu=""
              onKeyDown={onPanelKeyDown}
              style={{
                '--account-menu-top': `${position.top}px`,
                '--account-menu-right': `${position.right}px`,
              }}
              className="fixed right-0 bottom-0 left-0 z-50 max-h-[85dvh] overflow-y-auto rounded-t-[1.75rem] border border-sand/80 bg-ivory pb-[max(0.75rem,env(safe-area-inset-bottom))] font-sans shadow-lift sm:top-(--account-menu-top) sm:right-(--account-menu-right) sm:bottom-auto sm:left-auto sm:w-[280px] sm:rounded-3xl sm:pb-2"
            >
              <div aria-hidden="true" className="mx-auto mt-3 h-1.5 w-10 rounded-full bg-sand sm:hidden" />

              {/* ---- who is signed in (not a menu entry) --------------- */}
              <div className="flex items-start gap-3 border-b border-sand/70 bg-cream/70 px-5 py-4 sm:rounded-t-3xl">
                <Avatar initials={initials} size="lg" />
                <div className="min-w-0 flex-1">
                  <p className="line-clamp-2 font-semibold break-words text-ink">{heading}</p>

                  {memberCode && (
                    <div className="mt-0.5 flex items-center gap-1">
                      <span className="font-mono text-sm text-ink-soft">{memberCode}</span>
                      <button
                        type="button"
                        onClick={copyMemberId}
                        aria-label="Copy Member ID"
                        tabIndex={-1}
                        data-menu-nav=""
                        className="grid size-11 place-items-center rounded-full text-sage-700 transition-colors hover:bg-sand/60 focus:outline-none focus-visible:outline-2 focus-visible:outline-sage-600 sm:size-8"
                      >
                        {idCopy === 'copied' ? (
                          <CheckIcon className="size-4" />
                        ) : (
                          <CopyIcon className="size-4" />
                        )}
                      </button>
                      <span role="status" aria-live="polite" className="text-xs font-semibold text-sage-700">
                        {idCopy === 'copied' ? 'Copied' : idCopy === 'failed' ? 'Copy failed' : ''}
                      </span>
                    </div>
                  )}

                  {email && name && !memberCode && (
                    <p className="mt-0.5 truncate text-sm text-ink-soft">{email}</p>
                  )}

                  {roleLabel && (
                    <p className="mt-1 text-xs font-semibold tracking-[0.12em] text-sage-700 uppercase">
                      {roleLabel}
                    </p>
                  )}

                  {status && <StatusBadge status={status} className="mt-2" />}
                </div>
              </div>

              {/* ---- the menu ------------------------------------------ */}
              <div
                id={menuId}
                role="menu"
                aria-label="Account menu"
                aria-orientation="vertical"
                className="py-2"
              >
                {allSections.map((section, index) => (
                  <Fragment key={section.map((item) => item.key).join('|')}>
                    {index > 0 && <div role="separator" className="mx-5 my-2 h-px bg-sand/70" />}
                    {section.map(renderItem)}
                  </Fragment>
                ))}
              </div>
            </div>
          </>,
          document.body,
        )}

      {dialog === 'password' && (
        <ChangePasswordDialog onClose={() => setDialog(null)} returnFocusRef={triggerRef} />
      )}

      {dialog === 'sign-out' && (
        <Dialog
          role="alertdialog"
          title="Sign out of Jeevon?"
          description="You will need your Member ID or email and your password to sign in again."
          onClose={() => setDialog(null)}
          initialFocusRef={cancelSignOutRef}
          returnFocusRef={triggerRef}
        >
          <div className="mt-6 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
            <Button
              ref={cancelSignOutRef}
              variant="secondary"
              onClick={() => setDialog(null)}
              disabled={signingOut}
            >
              Cancel
            </Button>
            <button
              type="button"
              onClick={confirmSignOut}
              disabled={signingOut}
              aria-busy={signingOut || undefined}
              className="inline-flex items-center justify-center gap-2 rounded-full bg-red-700 px-6 py-3 text-sm font-semibold text-ivory shadow-soft transition-colors duration-200 hover:bg-red-800 focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-700 disabled:cursor-not-allowed disabled:opacity-70"
            >
              {signingOut && <SpinnerIcon className="size-4" />}
              Sign out
            </button>
          </div>
        </Dialog>
      )}
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* Pieces                                                                     */
/* -------------------------------------------------------------------------- */

const ITEM_CLASSES =
  'flex min-h-12 w-full items-center gap-3 px-5 text-left text-base font-medium transition-colors duration-150 focus:outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-sage-600 sm:min-h-10 sm:text-sm'

/**
 * What the arrow keys move between, in document order: the Copy Member ID
 * button in the header block, then every menu entry.
 */
function navigable(panel) {
  if (!panel) return []
  return Array.from(panel.querySelectorAll('[data-menu-nav]'))
}

/** Initials on Jeevon green, or a person icon when there is no name. */
function Avatar({ initials, size = 'md' }) {
  const box = size === 'lg' ? 'size-12 text-base' : 'size-10 text-sm'

  return (
    <span
      aria-hidden="true"
      data-avatar=""
      className={`grid ${box} shrink-0 place-items-center rounded-full bg-sage-600 font-semibold tracking-wide text-ivory select-none`}
    >
      {initials || <UserIcon className={size === 'lg' ? 'size-6' : 'size-5'} />}
    </span>
  )
}

/**
 * Status in the menu header. Green, orange and red as asked for: the site
 * palette has no orange, and its blush is too faint for small text, so the
 * pending and blocked tones come from Tailwind's default palette.
 */
const STATUS_TONES = Object.freeze({
  active: { label: 'Active', className: 'border-sage-200 bg-sage-50 text-sage-800' },
  inactive: {
    label: 'Pending activation',
    className: 'border-amber-200 bg-amber-50 text-amber-800',
  },
  blocked: { label: 'Blocked', className: 'border-red-200 bg-red-50 text-red-700' },
})

function StatusBadge({ status, className = '' }) {
  const tone = STATUS_TONES[status] ?? STATUS_TONES.inactive

  return (
    <span
      data-status={status}
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold ${tone.className} ${className}`}
    >
      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
      {tone.label}
    </span>
  )
}
