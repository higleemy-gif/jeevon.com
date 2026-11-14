import { AlertIcon, SpinnerIcon } from '../icons'

/**
 * The handful of shapes every dashboard and admin screen is built out of.
 *
 * These are here so that twelve screens do not each invent their own card
 * radius, their own table padding and their own idea of what a status pill looks
 * like. Every class below is composed from the `@theme` tokens already in
 * `src/index.css` — no new colour, no new radius, no new shadow.
 *
 * Nothing in this file animates on scroll. The landing page's `Reveal` wrapper
 * is a marketing device: on a dashboard it means a member's own data fades in
 * every time they change tab, which reads as slowness rather than polish.
 */

/* -------------------------------------------------------------------------- */
/* Containers                                                                 */
/* -------------------------------------------------------------------------- */

/** The standard card. `as` so a card can be a `<section>` or an `<li>`. */
export function Panel({ children, className = '', as: Tag = 'section', ...rest }) {
  return (
    <Tag
      className={`rounded-[1.75rem] border border-sand/80 bg-ivory p-6 shadow-soft sm:p-7 ${className}`}
      {...rest}
    >
      {children}
    </Tag>
  )
}

/**
 * A card's heading row: title, optional sub-line, optional action on the right.
 *
 * The heading level is a prop rather than fixed, because a panel heading is an
 * `<h2>` on a page whose `<h1>` is the page title and an `<h3>` inside a section
 * that already has an `<h2>`. Hard-coding it is how a document outline ends up
 * with four `<h2>`s and no `<h1>`.
 */
export function PanelHeader({ title, hint, action, level = 2, className = '' }) {
  const Heading = `h${level}`

  return (
    <div className={`flex flex-wrap items-start justify-between gap-4 ${className}`}>
      <div>
        <Heading className="font-serif text-xl text-ink sm:text-2xl">{title}</Heading>
        {hint && <p className="mt-1.5 text-sm leading-relaxed text-ink-soft">{hint}</p>}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  )
}

/** The page title block, once per route. */
export function PageHeader({ title, intro, action }) {
  return (
    <div className="mb-7 flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="font-serif text-3xl text-ink sm:text-4xl">{title}</h1>
        {intro && <p className="mt-2 max-w-2xl leading-relaxed text-ink-soft">{intro}</p>}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* Buttons                                                                    */
/* -------------------------------------------------------------------------- */

const BUTTON_BASE =
  'inline-flex items-center justify-center gap-2 rounded-full text-sm font-semibold transition-all duration-300 focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sage-600 disabled:cursor-not-allowed disabled:translate-y-0 disabled:shadow-none'

const BUTTON_VARIANTS = Object.freeze({
  primary:
    'bg-sage-600 text-ivory shadow-soft hover:-translate-y-0.5 hover:bg-sage-700 hover:shadow-lift disabled:bg-sage-400',
  secondary:
    'border border-sand bg-ivory text-ink hover:border-sage-300 hover:bg-cream disabled:text-muted',
  danger:
    'border border-blush-300 bg-blush-50 text-blush-500 hover:border-blush-400 hover:bg-blush-100 disabled:text-blush-300',
  ghost: 'text-sage-700 underline decoration-sage-300 hover:text-sage-800 disabled:text-muted',
})

const BUTTON_SIZES = Object.freeze({
  sm: 'px-4 py-2 text-xs',
  md: 'px-6 py-3',
  lg: 'px-8 py-3.5 text-base',
})

/**
 * The one button.
 *
 * `pending` does two things that have to happen together: it sets
 * `aria-busy` and it disables the control. A spinner without the disable is a
 * button a member can press four times, and on this application one of those
 * buttons spends an E-PIN.
 */
export function Button({
  children,
  variant = 'primary',
  size = 'md',
  pending = false,
  disabled = false,
  className = '',
  type = 'button',
  ...rest
}) {
  return (
    <button
      type={type}
      disabled={disabled || pending}
      aria-busy={pending || undefined}
      className={`${BUTTON_BASE} ${BUTTON_VARIANTS[variant]} ${
        variant === 'ghost' ? '' : BUTTON_SIZES[size]
      } ${className}`}
      {...rest}
    >
      {pending && <SpinnerIcon className="size-4" />}
      {children}
    </button>
  )
}

/* -------------------------------------------------------------------------- */
/* Status pills                                                               */
/* -------------------------------------------------------------------------- */

/**
 * The colour of a member or E-PIN status, in one place.
 *
 * `used` is sage rather than grey on purpose: a used E-PIN is a successful
 * outcome, not a degraded one, and colouring it like an error teaches members to
 * read their own activation as a problem.
 */
const TONES = Object.freeze({
  active: 'border-sage-200 bg-sage-50 text-sage-800',
  used: 'border-sage-200 bg-sage-50 text-sage-800',
  approved: 'border-sage-200 bg-sage-50 text-sage-800',
  verified: 'border-sage-200 bg-sage-50 text-sage-800',

  inactive: 'border-sand bg-cream text-ink-soft',
  unused: 'border-sand bg-cream text-ink-soft',
  pending: 'border-sand bg-cream text-ink-soft',
  submitted: 'border-sand bg-cream text-ink-soft',

  blocked: 'border-blush-200 bg-blush-50 text-blush-500',
  rejected: 'border-blush-200 bg-blush-50 text-blush-500',
  expired: 'border-blush-200 bg-blush-50 text-blush-500',
})

/** Human wording for the raw enum values. The database spelling never shows. */
const LABELS = Object.freeze({
  active: 'Active',
  inactive: 'Pending activation',
  blocked: 'Blocked',
  unused: 'Unused',
  used: 'Used',
  expired: 'Expired',
  pending: 'Pending',
  approved: 'Approved',
  rejected: 'Rejected',
  submitted: 'Submitted',
  verified: 'Verified',
  left: 'Left',
  right: 'Right',
})

/** Translate a database enum value for display. Exported, because tables need it. */
export function label(value) {
  if (value == null || value === '') return '—'
  return LABELS[value] ?? value
}

export function StatusPill({ value, children, className = '' }) {
  const tone = TONES[value] ?? 'border-sand bg-cream text-ink-soft'

  return (
    <span
      className={`inline-flex items-center rounded-full border px-3 py-1 text-xs font-semibold ${tone} ${className}`}
    >
      {children ?? label(value)}
    </span>
  )
}

/* -------------------------------------------------------------------------- */
/* Key/value display                                                          */
/* -------------------------------------------------------------------------- */

/** One labelled fact. Uses `<dt>`/`<dd>`, so wrap a group in `<DataList>`. */
export function DataRow({ label: term, children, className = '' }) {
  return (
    <div className={className}>
      <dt className="text-xs font-semibold tracking-[0.12em] text-muted uppercase">{term}</dt>
      <dd className="mt-1 text-base break-words text-ink">{children ?? '—'}</dd>
    </div>
  )
}

export function DataList({ children, className = 'sm:grid-cols-2' }) {
  return <dl className={`grid gap-5 ${className}`}>{children}</dl>
}

/* -------------------------------------------------------------------------- */
/* Tables                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * A scrollable table shell.
 *
 * `tabIndex={0}` on the scroll container is not decoration: a region that
 * scrolls must be reachable by keyboard or the columns past the fold are
 * unreachable without a mouse. `role="region"` plus the label is what makes a
 * screen reader announce it as something scrollable rather than as a stray
 * focusable div.
 */
export function TableShell({ children, label: regionLabel, className = '' }) {
  return (
    <div
      role="region"
      aria-label={regionLabel}
      tabIndex={0}
      className={`-mx-6 overflow-x-auto px-6 focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sage-600 sm:-mx-7 sm:px-7 ${className}`}
    >
      <table className="w-full min-w-[40rem] border-collapse text-left text-sm">{children}</table>
    </div>
  )
}

export function Th({ children, className = '', ...rest }) {
  return (
    <th
      scope="col"
      className={`border-b border-sand/80 pb-3 pr-4 text-xs font-semibold tracking-[0.12em] text-muted uppercase ${className}`}
      {...rest}
    >
      {children}
    </th>
  )
}

export function Td({ children, className = '', ...rest }) {
  return (
    <td className={`border-b border-sand/50 py-3.5 pr-4 align-middle text-ink ${className}`} {...rest}>
      {children}
    </td>
  )
}

/* -------------------------------------------------------------------------- */
/* The three states of a read                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Loading, failed or empty — rendered from one place so no screen forgets one.
 *
 * The order of the branches is the order the states exclude each other in:
 * `loading` first, because a reload shows the spinner rather than the previous
 * error; then `error`, because an error must never be rendered as "no rows yet";
 * then empty. `children` renders only when there is something to show.
 *
 * The retry button is on the error branch only. An empty list has nothing to
 * retry, and offering it suggests the emptiness is a malfunction.
 */
export function QueryState({
  loading,
  error,
  empty = false,
  emptyMessage = 'Nothing to show yet.',
  onRetry,
  children,
  rows = 3,
}) {
  if (loading) {
    return (
      <div className="space-y-3 py-2" aria-busy="true" aria-live="polite">
        <span className="sr-only">Loading…</span>
        {Array.from({ length: rows }, (_, index) => (
          <div
            key={index}
            className="h-12 animate-pulse rounded-2xl bg-cream"
            style={{ opacity: 1 - index * 0.22 }}
          />
        ))}
      </div>
    )
  }

  if (error) {
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center gap-3 rounded-2xl border border-blush-200 bg-blush-50 px-4 py-4 text-sm"
      >
        <AlertIcon className="size-5 shrink-0 text-blush-500" />
        <p className="flex-1 text-ink-soft">{error}</p>
        {onRetry && (
          <Button variant="secondary" size="sm" onClick={onRetry}>
            Try again
          </Button>
        )}
      </div>
    )
  }

  if (empty) {
    return (
      <p className="rounded-2xl border border-dashed border-sand px-4 py-8 text-center text-sm text-muted">
        {emptyMessage}
      </p>
    )
  }

  return children
}
