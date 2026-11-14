import { Suspense, lazy, useCallback, useMemo, useState } from 'react'
import { useQuery } from '../../hooks/useQuery'
import { fetchNetwork } from '../../lib/api'
import { buildNetworkTree, summarise } from '../../lib/tree'
import SessionLoading from '../SessionLoading'
import LazyBoundary from '../ui/LazyBoundary'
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

/**
 * The whole network, as a binary tree, for the administrator.
 *
 * Reads every member (admin RLS returns all rows) and builds the hierarchy from
 * `placement_parent_id` with `buildNetworkTree`, then draws it with the same
 * `TreeChart` a member sees — so left/right slots and open positions look
 * identical. The root is the seeded network root; inactive members who have not
 * been placed yet are simply not in the tree.
 */
export default function NetworkTree() {
  const [depth, setDepth] = useState(6)
  const [selected, setSelected] = useState(null)

  // A rejected `import()` is cached by `React.lazy` and re-thrown forever, so a
  // retry needs a brand-new lazy component. The attempt counter rebuilds it and
  // also keys the boundary, which clears the boundary's own error state.
  const [attempt, setAttempt] = useState(0)
  const TreeChart = useMemo(() => lazy(() => import('../member/TreeChart')), [attempt])

  const read = useCallback(() => fetchNetwork(), [])
  const query = useQuery(read)

  const rows = query.data ?? []
  const tree = useMemo(() => buildNetworkTree(rows, { maxDepth: depth }), [rows, depth])
  const stats = useMemo(() => summarise(tree), [tree])

  const placed = useMemo(
    () => rows.filter((row) => row.placement_parent_id || row.sponsor_id == null).length,
    [rows],
  )

  return (
    <>
      <PageHeader
        title="Network tree"
        intro="The whole binary genealogy. Every member's placement, with open slots shown where the next members will land."
        action={
          <Button variant="secondary" size="sm" onClick={query.reload} pending={query.loading}>
            Refresh
          </Button>
        }
      />

      <div className="grid gap-6 lg:grid-cols-[1fr_20rem]">
        <Panel className="min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex flex-wrap gap-5 text-sm">
              <Summary label="Members total" value={rows.length} />
              <Summary label="In tree" value={placed} />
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
                {[3, 4, 5, 6, 8, 10].map((value) => (
                  <option key={value} value={value}>
                    {value} levels
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="mt-5">
            <QueryState
              loading={query.loading}
              error={query.error}
              onRetry={query.reload}
              empty={!tree}
              emptyMessage="No members are placed in the tree yet."
              rows={5}
            >
              <LazyBoundary
                key={attempt}
                message="The tree could not be loaded."
                onRetry={() => setAttempt((n) => n + 1)}
              >
                <Suspense fallback={<SessionLoading label="Loading the network…" />}>
                  <TreeChart data={tree} onSelect={setSelected} />
                </Suspense>
              </LazyBoundary>

              <p className="mt-3 text-center text-xs text-muted">
                Drag to pan, scroll to zoom. Tap any member or open slot for details.
              </p>
            </QueryState>
          </div>
        </Panel>

        <NodeDetail node={selected} />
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

function NodeDetail({ node }) {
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
    return (
      <Panel className="h-fit lg:sticky lg:top-28">
        <PanelHeader title="Open slot" level={2} hint={`On the ${node.leg} of ${node.parentCode}.`} />
        <p className="mt-4 text-sm leading-relaxed text-ink-soft">
          This position is empty. The next member who activates on this side of the leg is placed
          here, or deeper if this slot fills first.
        </p>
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
        <DataRow label="Level from root">{node.depth}</DataRow>
      </DataList>
    </Panel>
  )
}
