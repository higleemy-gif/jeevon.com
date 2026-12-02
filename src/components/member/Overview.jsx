import { useCallback, useState } from 'react'
import { Link } from 'react-router'
import { useAuth } from '../../hooks/useAuth'
import { useQuery } from '../../hooks/useQuery'
import {
  fetchDownline,
  fetchLegCounts,
  fetchMyPins,
  fetchSponsor,
  fetchWalletSummary,
} from '../../lib/api'
import { buildReferralLink } from '../../lib/referral'
import { LEGS } from '../../lib/validate'
import { formatDate, formatDateTime } from '../../lib/dates'
import { formatPrice } from '../../lib/format'
import { CONTROL_CLASSES, SELECT_CHEVRON_STYLE, SELECT_CLASSES } from '../form/controls'
import { AlertIcon, CheckCircleIcon, CopyIcon, TicketIcon, WalletIcon } from '../icons'
import {
  Button,
  DataList,
  DataRow,
  PageHeader,
  Panel,
  PanelHeader,
  QueryState,
  StatusPill,
  label,
} from '../ui/Panel'
import { useMember } from './DashboardLayout'

/**
 * The first screen a member sees after signing in.
 *
 * Its job is to answer, above the fold and without a click: what is my Member
 * ID, am I active, and if not, what do I do about it. Everything else on the
 * page is secondary to those three.
 *
 * The activation banner is deliberately the loudest element when `status` is
 * `inactive`. An inactive member is not in the tree, earns nothing and appears
 * in nobody's downline — it is not a minor profile flag, it is the difference
 * between having an account and having a business — so it is a full-width panel
 * with a button, not a grey pill in a corner.
 */
export default function Overview() {
  const { user } = useAuth()
  const { member, status } = useMember()

  const sponsorCode = user?.user_metadata?.sponsor_code ?? null

  /* ---- Sponsor --------------------------------------------------------- */

  // Resolved through `lookup_member`, because RLS gives a member exactly one
  // `members` row and it is their own — the sponsor's name is not selectable.
  const readSponsor = useCallback(() => fetchSponsor(sponsorCode), [sponsorCode])
  const { data: sponsor } = useQuery(readSponsor, { enabled: Boolean(sponsorCode) })

  /* ---- Leg counts, for an active member only --------------------------- */

  // `get_leg_counts` returns zeroes for a member who is not active, which is
  // true but misleading: it reads as "nobody has joined under you" when the real
  // answer is "you are not in the tree yet". So it is not asked at all.
  const active = status === 'active'
  const readCounts = useCallback(() => fetchLegCounts(null), [])
  const { data: counts } = useQuery(readCounts, { enabled: active })

  /* ---- Earnings, for an active member only ----------------------------- */

  // Asked only when active, for the same reason as the leg counts: a zero
  // balance shown to somebody who is not in the tree reads as "you have earned
  // nothing" when the honest answer is "you have not started yet", and the
  // activation banner above is already saying that better.
  const readWallet = useCallback(() => fetchWalletSummary(), [])
  const { data: walletSummary } = useQuery(readWallet, { enabled: active })

  /* ---- Unused E-PINs, to make the activation CTA honest ---------------- */

  const readPins = useCallback(() => fetchMyPins(), [])
  const { data: pins } = useQuery(readPins)
  const unusedCount = (pins ?? []).filter((pin) => pin.status === 'unused').length

  return (
    <>
      <PageHeader
        title={`Welcome, ${firstName(member?.full_name)}`}
        intro="Your Jeevon distributor account at a glance."
      />

      {/*
        ORDER MATTERS ON THIS PAGE, and it is the one layout decision here worth
        defending.

        Earnings comes first, above even the "you are active" banner. For an
        ACTIVE member the banner is a fact they already know and will never act
        on — it says the same thing every day — whereas the balance is the
        reason they opened the dashboard at all. Putting the confirmation above
        the number made a member scroll past the standing reassurance to reach
        the thing that changes.

        It is one column on mobile and the panel is outside the two-column grid
        below, so Earnings is first on a phone as well as on a desktop rather
        than only in the wide layout.

        For an INACTIVE member there is no Earnings panel — `walletSummary` is
        not even fetched — so the activation call to action is the first thing,
        which is right: they have nothing to earn from yet and one thing to do.
      */}
      {active && <EarningsPanel summary={walletSummary} />}

      {status === 'inactive' && <ActivationBanner unusedCount={unusedCount} />}
      {status === 'active' && <ActiveBanner member={member} className="mt-6" />}

      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        {/* ---- Identity --------------------------------------------- */}
        <Panel>
          <PanelHeader title="Your account" />

          <DataList className="mt-5 sm:grid-cols-2">
            <DataRow label="Member ID">
              <span className="font-mono text-lg font-semibold">{member?.member_code}</span>
            </DataRow>
            <DataRow label="Status">
              <StatusPill value={status} />
            </DataRow>
            <DataRow label="Full name">{member?.full_name}</DataRow>
            <DataRow label="Mobile">{member?.mobile}</DataRow>
            <DataRow label="Email" className="sm:col-span-2">
              {member?.email}
            </DataRow>
            <DataRow label="Sponsor">
              {sponsor ? (
                <>
                  {sponsor.full_name}{' '}
                  <span className="font-mono text-sm text-muted">({sponsor.member_code})</span>
                </>
              ) : (
                sponsorCode ?? '—'
              )}
            </DataRow>
            <DataRow label="KYC">
              <StatusPill value={member?.kyc_status} />
            </DataRow>
            <DataRow label="Registered on">{formatDate(member?.created_at)}</DataRow>
            <DataRow label="Activated on">
              {member?.activated_at ? formatDateTime(member.activated_at) : 'Not yet activated'}
            </DataRow>
          </DataList>
        </Panel>

        {/* ---- Team size -------------------------------------------- */}
        <Panel>
          <PanelHeader
            title="Your team"
            hint={
              active
                ? 'Active members below you on each side of your binary tree.'
                : 'Your legs start filling up once you activate and join the tree.'
            }
            action={
              active ? (
                <Link
                  to="/dashboard/tree"
                  className="text-sm font-semibold text-sage-700 underline hover:text-sage-800"
                >
                  View tree
                </Link>
              ) : null
            }
          />

          <div className="mt-5 grid grid-cols-2 gap-4">
            <LegCount legend="Left leg" value={active ? counts?.left : null} />
            <LegCount legend="Right leg" value={active ? counts?.right : null} />
          </div>

          <div className="mt-5 rounded-2xl border border-sand/80 bg-cream/60 px-4 py-4 text-sm">
            <DataList className="sm:grid-cols-2">
              <DataRow label="Your placement leg">
                {member?.leg ? label(member.leg) : 'Assigned at activation'}
              </DataRow>
              <DataRow label="Leg you requested">
                {member?.intended_leg ? label(member.intended_leg) : '—'}
              </DataRow>
            </DataList>
          </div>
        </Panel>

        {/* ---- Referral link ---------------------------------------- */}
        <ReferralPanel memberCode={member?.member_code} active={active} />

        {/* ---- PIN summary ------------------------------------------ */}
        <Panel>
          <PanelHeader
            title="E-PIN wallet"
            hint="E-PINs activate accounts — yours, or the people you introduce."
            action={
              <Link
                to="/dashboard/pins"
                className="text-sm font-semibold text-sage-700 underline hover:text-sage-800"
              >
                Open wallet
              </Link>
            }
          />

          <div className="mt-5 flex items-center gap-4 rounded-2xl border border-sand/80 bg-cream/60 px-5 py-5">
            <TicketIcon className="size-8 shrink-0 text-sage-600" />
            <div>
              <p className="font-serif text-3xl text-ink">{unusedCount}</p>
              <p className="text-sm text-ink-soft">
                unused E-PIN{unusedCount === 1 ? '' : 's'} in your wallet
              </p>
            </div>
          </div>
        </Panel>
      </div>
    </>
  )
}

/* -------------------------------------------------------------------------- */
/* Banners                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * The call to action for an inactive member.
 *
 * The wording changes with whether they hold an E-PIN, because the next step
 * genuinely differs: with a PIN it is one click, without one it is a request to
 * their sponsor or to Jeevon. A single generic "activate your account" would
 * send half of them to a screen with nothing they can press.
 */
function ActivationBanner({ unusedCount }) {
  const hasPin = unusedCount > 0

  return (
    <div className="rounded-[1.75rem] border border-blush-200 bg-blush-50 p-6 shadow-soft sm:p-7">
      <div className="flex flex-wrap items-start gap-4">
        <AlertIcon className="mt-1 size-6 shrink-0 text-blush-500" />

        <div className="min-w-0 flex-1">
          <h2 className="font-serif text-xl text-ink sm:text-2xl">
            Your account is not active yet
          </h2>
          <p className="mt-2 max-w-2xl leading-relaxed text-ink-soft">
            You have a Member ID, but you are not in the binary tree yet and you will not appear in
            your sponsor&rsquo;s team. Activation costs one E-PIN and places you in the first free
            slot on the side you asked for.
          </p>

          <p className="mt-3 text-sm text-ink-soft">
            {hasPin ? (
              <>
                You have{' '}
                <strong className="font-semibold">
                  {unusedCount} unused E-PIN{unusedCount === 1 ? '' : 's'}
                </strong>{' '}
                — you can activate right now.
              </>
            ) : (
              <>
                You have no unused E-PINs. Ask your sponsor to transfer one, or request E-PINs from
                Jeevon in your PIN wallet.
              </>
            )}
          </p>

          <div className="mt-5 flex flex-wrap gap-3">
            <Link
              to="/dashboard/pins"
              className="inline-flex items-center justify-center rounded-full bg-sage-600 px-6 py-3 text-sm font-semibold text-ivory shadow-soft transition-all duration-300 hover:-translate-y-0.5 hover:bg-sage-700 hover:shadow-lift"
            >
              {hasPin ? 'Activate my account' : 'Request an E-PIN'}
            </Link>
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * The confirmation an active member sees in the banner's place.
 *
 * `className` so the caller owns the spacing: this banner sits directly under
 * the Earnings panel for an active member and directly under the page header
 * when it is the first thing on the page, and those need different top margins.
 */
function ActiveBanner({ member, className = '' }) {
  return (
    <div
      className={`rounded-[1.75rem] border border-sage-200 bg-sage-50 p-6 shadow-soft sm:p-7 ${className}`}
    >
      <div className="flex flex-wrap items-start gap-4">
        <CheckCircleIcon className="mt-1 size-6 shrink-0 text-sage-600" />
        <div className="min-w-0 flex-1">
          <h2 className="font-serif text-xl text-ink sm:text-2xl">Your account is active</h2>
          <p className="mt-2 leading-relaxed text-sage-800">
            You are placed in the{' '}
            <strong className="font-semibold">{label(member?.leg)?.toLowerCase()}</strong> leg and
            have been in the tree since {formatDate(member?.activated_at)}. Share your referral link
            to start building your team.
          </p>
        </div>
      </div>
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* Pieces                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Two figures and a link, not a second wallet screen.
 *
 * The balance and this week's earnings are the two numbers a member opens the
 * dashboard to see; everything that explains them lives on `/dashboard/wallet`
 * and the link goes there. Rendering the matching cap and the carry-forward
 * here as well would make the overview a worse copy of a page that already
 * exists.
 */
function EarningsPanel({ summary }) {
  const weekTotal = Number(summary?.week_referral ?? 0) + Number(summary?.week_matching ?? 0)

  return (
    <Panel>
      <PanelHeader
        title="Earnings"
        hint="Credited the moment somebody in your team activates."
        action={
          <Link
            to="/dashboard/wallet"
            className="text-sm font-semibold text-sage-700 underline hover:text-sage-800"
          >
            Open wallet
          </Link>
        }
      />

      <div className="mt-5 grid gap-4 sm:grid-cols-2">
        <div className="flex items-center gap-4 rounded-2xl border border-sage-200 bg-sage-50 px-5 py-5">
          <WalletIcon className="size-8 shrink-0 text-sage-600" />
          <div>
            <p className="text-xs font-semibold tracking-[0.12em] text-sage-700 uppercase">
              Wallet balance
            </p>
            <p className="mt-1 font-serif text-3xl text-ink">
              {formatPrice(summary?.balance ?? 0)}
            </p>
          </div>
        </div>

        <div className="rounded-2xl border border-sand/80 bg-cream/60 px-5 py-5">
          <p className="text-xs font-semibold tracking-[0.12em] text-muted uppercase">
            This week&rsquo;s earnings
          </p>
          <p className="mt-1 font-serif text-3xl text-ink">{formatPrice(weekTotal)}</p>
          <p className="mt-1 text-xs text-muted">
            {summary?.week_pairs ?? 0} of {summary?.weekly_pair_cap ?? 0} pairs matched
          </p>
        </div>
      </div>
    </Panel>
  )
}

function LegCount({ legend, value }) {
  return (
    <div className="rounded-2xl border border-sand/80 bg-cream/60 px-5 py-5 text-center">
      <p className="text-xs font-semibold tracking-[0.12em] text-muted uppercase">{legend}</p>
      <p className="mt-2 font-serif text-4xl text-ink">{value ?? '—'}</p>
      <p className="mt-1 text-xs text-muted">active members</p>
    </div>
  )
}

/**
 * The referral link, with a copy button and an optional placement picker.
 *
 * Shown to an inactive member too, greyed and with an explanation, rather than
 * hidden. A member who cannot see the link does not know it exists; a member who
 * can see it and is told why it is not live yet has a reason to activate.
 *
 * ── THE PLACEMENT PICKER ───────────────────────────────────────────────────
 *
 * By default the link carries only `?ref=<my code>`, and whoever registers
 * through it lands directly under the sharer. The picker adds `&place=` and
 * `&side=`, which pre-fill the Placement ID and Position fields on the
 * registration form — so a member building a leg can hand out a link that seats
 * the next joining exactly where they want it, instead of talking somebody
 * through typing a Member ID over the phone.
 *
 * WHAT THE FREE/TAKEN LABELS ARE AND ARE NOT. They are derived from the downline
 * rows this panel fetches, which makes them cheap and accurate for the common
 * case. They are NOT authoritative, for three reasons worth knowing:
 * `get_downline` returns only `active` members, so a blocked member holding a
 * slot reads as free; it is depth-capped, so a slot filled below the cap is
 * invisible; and the tree moves between this render and whenever the link is
 * used. The authority is `validate_placement`, which the registration form
 * calls and which re-checks both slots at the moment somebody registers. The
 * labels here say "looks free" rather than "is free" for exactly that reason.
 *
 * The copy itself goes through `navigator.clipboard`, which is not available on
 * an insecure origin and can be refused by permissions policy. Both are handled
 * by falling back to selecting the text, because a copy button that silently
 * does nothing is worse than no copy button.
 */
function ReferralPanel({ memberCode, active }) {
  const [copied, setCopied] = useState(false)
  const [copyFailed, setCopyFailed] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [placementCode, setPlacementCode] = useState('')
  const [side, setSide] = useState('')

  // Only an active member has a tree to place anybody into, so the picker is not
  // offered — and the query not issued — for anybody else. It is also not issued
  // until the picker is opened, so the common case costs nothing.
  const readDownline = useCallback(() => fetchDownline(null, 6), [])
  const { data: downline } = useQuery(readDownline, { enabled: active && pickerOpen })

  const rows = downline ?? []

  /**
   * Who this member may name as a placement: themself, plus every active member
   * beneath them. `get_downline(null)` returns the caller at depth 0, so the
   * list is the rows as they arrive, sorted shallowest first and then by name so
   * the ordering is stable between renders.
   */
  const candidates = [...rows].sort(
    (a, b) => a.depth - b.depth || String(a.full_name).localeCompare(String(b.full_name)),
  )

  const chosen = candidates.find((row) => row.member_code === placementCode) ?? null

  /** Does any visible row already sit in this (parent, side) slot? */
  const slotLooksTaken = (parentId, leg) =>
    rows.some((row) => row.placement_parent_id === parentId && row.leg === leg)

  // Both or neither: a `place` with no `side` would pre-fill a Placement ID and
  // leave the required Position blank, which is a worse starting point than
  // leaving both for the visitor.
  const usePlacement = Boolean(pickerOpen && placementCode && side)

  const link = buildReferralLink(memberCode, usePlacement ? { place: placementCode, side } : {})

  async function copy() {
    if (!link) return

    setCopyFailed(false)

    try {
      await navigator.clipboard.writeText(link)
      setCopied(true)
      setTimeout(() => setCopied(false), 2500)
    } catch {
      setCopyFailed(true)
    }
  }

  return (
    <Panel className="lg:col-span-2">
      <PanelHeader
        title="Your referral link"
        hint="Anyone who registers through this link arrives with your Member ID already filled in."
      />

      {!active && (
        <p className="mt-4 flex items-start gap-2 rounded-2xl border border-sand bg-cream/60 px-4 py-3 text-sm text-ink-soft">
          <AlertIcon className="mt-0.5 size-4 shrink-0 text-muted" />
          You can share this now, but people who register under you cannot be placed until your own
          account is active.
        </p>
      )}

      <div className="mt-5 flex flex-col gap-3 sm:flex-row">
        <input
          type="text"
          readOnly
          value={link ?? ''}
          aria-label="Your referral link"
          onFocus={(event) => event.target.select()}
          className="w-full min-w-0 flex-1 rounded-2xl border border-sand bg-cream/60 px-4 py-3 font-mono text-sm text-ink focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sage-600"
        />

        <Button onClick={copy} disabled={!link} className="shrink-0">
          <CopyIcon className="size-4" />
          {copied ? 'Copied' : 'Copy link'}
        </Button>
      </div>

      {active && (
        <div className="mt-4">
          <button
            type="button"
            onClick={() => setPickerOpen((open) => !open)}
            aria-expanded={pickerOpen}
            aria-controls="referral-placement-picker"
            className="text-sm font-medium text-sage-700 underline hover:text-sage-800"
          >
            {pickerOpen ? 'Hide placement options' : 'Place them under a specific member'}
          </button>

          <div
            id="referral-placement-picker"
            hidden={!pickerOpen}
            className="mt-4 grid gap-4 rounded-2xl border border-sand/80 bg-cream/40 px-4 py-4 sm:grid-cols-2"
          >
            <div>
              <label
                htmlFor="referral-placement"
                className="mb-1.5 block text-sm font-medium text-ink"
              >
                Place under
              </label>
              <select
                id="referral-placement"
                value={placementCode}
                onChange={(event) => setPlacementCode(event.target.value)}
                className={`${CONTROL_CLASSES} border-sand hover:border-sage-300 ${SELECT_CLASSES}`}
                style={SELECT_CHEVRON_STYLE}
              >
                <option value="">Directly under me</option>
                {candidates.map((row) => (
                  <option key={row.member_code} value={row.member_code}>
                    {'\u00a0'.repeat(row.depth * 2)}
                    {row.full_name} ({row.member_code})
                    {row.depth === 0 ? ' — me' : ''}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="referral-side" className="mb-1.5 block text-sm font-medium text-ink">
                Side
              </label>
              <select
                id="referral-side"
                value={side}
                onChange={(event) => setSide(event.target.value)}
                disabled={!placementCode}
                className={`${CONTROL_CLASSES} border-sand hover:border-sage-300 ${SELECT_CLASSES} disabled:cursor-not-allowed disabled:bg-cream disabled:text-muted`}
                style={SELECT_CHEVRON_STYLE}
              >
                <option value="">Choose a side…</option>
                {LEGS.map((leg) => (
                  <option key={leg} value={leg}>
                    {leg === 'left' ? 'Left' : 'Right'}
                    {chosen
                      ? slotLooksTaken(chosen.member_id, leg)
                        ? ' — looks taken'
                        : ' — looks free'
                      : ''}
                  </option>
                ))}
              </select>
            </div>

            <p className="text-xs leading-relaxed text-muted sm:col-span-2">
              {usePlacement ? (
                <>
                  The link now pre-fills{' '}
                  <strong className="font-semibold">{chosen?.full_name}</strong> as the Placement ID
                  and{' '}
                  <strong className="font-semibold">{side === 'left' ? 'Left' : 'Right'}</strong> as
                  the Position. Both stay editable on the form, and Jeevon re-checks the spot when
                  they register — if it has filled up by then, they move to the next free spot down
                  that same side.
                </>
              ) : (
                <>
                  Pick a member and a side to pre-fill where the next joining sits. &ldquo;Looks
                  free&rdquo; is based on the team you can see here, not a reservation — the spot is
                  confirmed when they actually register.
                </>
              )}
            </p>
          </div>
        </div>
      )}

      {/* The outcome, announced. `role="status"` rather than `role="alert"`:
          copying is a success, and an assertive interruption for it would talk
          over whatever the member was reading. */}
      <div role="status" aria-live="polite" className="mt-3 empty:hidden">
        {copied && <p className="text-sm text-sage-700">Referral link copied to your clipboard.</p>}
        {copyFailed && (
          <p className="text-sm text-blush-500">
            Your browser would not let us copy automatically. Select the link above and copy it
            manually.
          </p>
        )}
      </div>
    </Panel>
  )
}

/** The greeting uses a first name, because "Welcome, Ananya Priya Sharma" is odd. */
function firstName(fullName) {
  const name = String(fullName ?? '').trim()
  if (!name) return 'back'
  return name.split(/\s+/)[0]
}
