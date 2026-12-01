import { Suspense, lazy, useCallback, useMemo, useState } from 'react'
import { Link } from 'react-router'
import { useQuery } from '../../hooks/useQuery'
import { fetchDownline, fetchLegCounts } from '../../lib/api'
import { buildReferralLink } from '../../lib/referral'
import { buildTree, summarise, DEFAULT_TREE_DEPTH } from '../../lib/tree'
import { LockIcon } from '../icons'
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
import SessionLoading from '../SessionLoading'
import LazyBoundary from '../ui/LazyBoundary'
import { useMember } from './DashboardLayout'

/**
 * The binary genealogy tree.
 *
 * This file owns one question — may this member see a tree at all — and delegates
 * the drawing to `TreeChart`, which is lazy-loaded so d3 never enters the bundle
 * for a member who cannot get past the gate.
 *
 * The gate is `status === 'active'`, and it is a real one, not decoration.
 * `get_downline` returns nothing for a member who is not active (R17.6), so an
 * inactive member who reached the chart would see an empty canvas and read it as
 * "I have no team" rather than "I am not in the tree". The lock panel says the
 * true thing instead.
 */

export default function TreeView() {
  const { member, status } = useMember()

  if (status !== 'active') {
    return <LockedTree />
  }

  return <ActiveTree member={member} />
}

/* -------------------------------------------------------------------------- */
/* Locked                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * What an inactive member sees in the tree's place.
 *
 * Not an error and not an empty state: a plain explanation of why the tree is
 * not here yet and the one action that brings it. R17.6 made the server refuse
 * the data; this is the courteous front of that refusal.
 */
function LockedTree() {
  return (
    <>
      <PageHeader title="My tree" intro="Your binary genealogy — who sits below you, and where." />

      <Panel className="border-sand bg-cream/50">
        <div className="flex flex-col items-center py-10 text-center">
          <div className="grid size-16 place-items-center rounded-full border border-sand bg-ivory">
            <LockIcon className="size-8 text-muted" />
          </div>
          <h2 className="mt-5 font-serif text-2xl text-ink">Your tree opens when you activate</h2>
          <p className="mt-3 max-w-md leading-relaxed text-ink-soft">
            You join the binary tree the moment you activate your account with an E-PIN. Until then
            there is no placement to show — you are not below anyone and no one is below you.
          </p>
          <Link
            to="/dashboard/pins"
            className="mt-6 inline-flex items-center justify-center rounded-full bg-sage-600 px-6 py-3 text-sm font-semibold text-ivory shadow-soft transition-all duration-300 hover:-translate-y-0.5 hover:bg-sage-700 hover:shadow-lift"
          >
            Go to your PIN wallet
          </Link>
        </div>
      </Panel>
    </>
  )
}

/* -------------------------------------------------------------------------- */
/* Active                                                                     */
/* -------------------------------------------------------------------------- */

function ActiveTree({ member }) {
  const [depth, setDepth] = useState(DEFAULT_TREE_DEPTH)
  const [selected, setSelected] = useState(null)

  // A rejected `import()` is cached by `React.lazy` and re-thrown forever, so a
  // retry needs a brand-new lazy component. The attempt counter rebuilds it and
  // also keys the boundary, which clears the boundary's own error state.
  const [attempt, setAttempt] = useState(0)
  const TreeChart = useMemo(() => lazy(() => import('./TreeChart')), [attempt])

  // The member's own subtree: `null` root means `get_downline` starts at the
  // caller, which is exactly what a member wants to see — themselves at the top.
  const readDownline = useCallback(() => fetchDownline(null, depth), [depth])
  const downlineQuery = useQuery(readDownline)

  const readCounts = useCallback(() => fetchLegCounts(null), [])
  const { data: counts } = useQuery(readCounts)

  const rows = downlineQuery.data ?? []
  const tree = useMemo(() => buildTree(rows, { maxDepth: depth }), [rows, depth])
  const stats = useMemo(() => summarise(tree), [tree])

  return (
    <>
      <PageHeader
        title="My tree"
        intro="You sit at the top. Each member has a left and a right slot; open slots are where your next members land."
        action={
          <Button variant="secondary" size="sm" onClick={downlineQuery.reload} pending={downlineQuery.loading}>
            Refresh
          </Button>
        }
      />

      <div className="grid gap-6 lg:grid-cols-[1fr_20rem]">
        <Panel className="min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex flex-wrap gap-5 text-sm">
              <Summary label="Left leg" value={counts?.left} />
              <Summary label="Right leg" value={counts?.right} />
              <Summary label="Shown here" value={stats.members} />
              <Summary label="Open slots" value={stats.vacant} />
            </div>

            <label className="flex items-center gap-2 text-sm text-ink-soft">
              Depth
              <select
                value={depth}
                onChange={(event) => setDepth(Number(event.target.value))}
                className="rounded-xl border border-sand bg-ivory px-3 py-1.5 text-sm focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sage-600"
              >
                {[2, 3, 4, 5, 6].map((value) => (
                  <option key={value} value={value}>
                    {value} levels
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="mt-5">
            <QueryState
              loading={downlineQuery.loading}
              error={downlineQuery.error}
              onRetry={downlineQuery.reload}
              empty={!tree}
              emptyMessage="Your tree could not be drawn. Try refreshing."
              rows={5}
            >
              <LazyBoundary
                key={attempt}
                message="The tree could not be loaded."
                onRetry={() => setAttempt((n) => n + 1)}
              >
                <Suspense fallback={<SessionLoading label="Loading your tree…" />}>
                  <TreeChart data={tree} onSelect={setSelected} />
                </Suspense>
              </LazyBoundary>

              <p className="mt-3 text-center text-xs text-muted">
                Drag to pan, scroll to zoom. Tap any member or open slot for details.
              </p>
            </QueryState>
          </div>
        </Panel>

        <NodeDetail node={selected} memberCode={member?.member_code} />
      </div>
    </>
  )
}

function Summary({ label: term, value }) {
  return (
    <span className="inline-flex items-baseline gap-1.5">
      <strong className="font-serif text-xl text-ink">{value ?? '—'}</strong>
      <span className="text-muted">{term}</span>
    </span>
  )
}

/* -------------------------------------------------------------------------- */
/* Detail side panel                                                          */
/* -------------------------------------------------------------------------- */

/**
 * The detail for whichever node was last tapped.
 *
 * A vacant slot is the interesting case: it is where the referral link belongs,
 * because "share this to fill your left leg" is the single most useful thing a
 * member can do from this screen. A member node shows its code, name and status.
 */
function NodeDetail({ node, memberCode }) {
  if (!node) {
    return (
      <Panel className="h-fit lg:sticky lg:top-28">
        <PanelHeader title="Details" level={2} />
        <p className="mt-4 text-sm leading-relaxed text-muted">
          Select any member or open slot in the tree to see it here.
        </p>
      </Panel>
    )
  }

  if (node.kind === 'vacant') {
    // A link aimed at THIS slot, not just at the sharer. The vacant node already
    // knows its parent and its side, which is exactly the pair `?place=`/`&side=`
    // carry — so whoever opens it arrives with the Placement ID and Position
    // pre-filled and lands here, rather than wherever the sharer's own spillover
    // would have put them. Still only a suggestion: both fields stay editable
    // and `validate_placement` re-checks the slot when they register.
    const link = buildReferralLink(memberCode, {
      placement: node.parentCode,
      side: node.leg,
    })

    return (
      <Panel className="h-fit lg:sticky lg:top-28">
        <PanelHeader title="Open slot" level={2} hint={`On the ${node.leg} of ${node.parentCode}.`} />
        <p className="mt-4 text-sm leading-relaxed text-ink-soft">
          This position is empty. The next person who activates on this side of the leg is placed
          here, or deeper if this slot fills first.
        </p>

        {link && (
          <div className="mt-5">
            <p className="text-xs font-semibold tracking-[0.12em] text-muted uppercase">
              Link for this slot
            </p>
            <input
              type="text"
              readOnly
              value={link}
              aria-label="Referral link for this slot"
              onFocus={(event) => event.target.select()}
              className="mt-2 w-full rounded-xl border border-sand bg-cream/60 px-3 py-2 font-mono text-xs text-ink focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sage-600"
            />
            <p className="mt-2 text-xs leading-relaxed text-muted">
              Pre-fills {node.parentCode} and {node.leg} on the registration form.
            </p>
          </div>
        )}
      </Panel>
    )
  }

  return (
    <Panel className="h-fit lg:sticky lg:top-28">
      <PanelHeader title={node.fullName} level={2} />
      <DataList className="mt-4 sm:grid-cols-1">
        <DataRow label="Member ID">
          <span className="font-mono font-semibold">{node.memberCode}</span>
        </DataRow>
        <DataRow label="Status">
          <StatusPill value={node.status} />
        </DataRow>
        <DataRow label="Leg">{node.leg ? label(node.leg) : 'Root'}</DataRow>
        <DataRow label="Level below you">{node.depth}</DataRow>
      </DataList>
    </Panel>
  )
}
