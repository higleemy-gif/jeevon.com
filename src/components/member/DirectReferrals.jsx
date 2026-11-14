import { useCallback, useMemo } from 'react'
import { useQuery } from '../../hooks/useQuery'
import { fetchDownline } from '../../lib/api'
import {
  PageHeader,
  Panel,
  PanelHeader,
  QueryState,
  StatusPill,
  TableShell,
  Td,
  Th,
  label,
} from '../ui/Panel'
import { useMember } from './DashboardLayout'

/**
 * The team list, read from the same downline the tree draws.
 *
 * Phase 1 has no RPC that returns "members I personally sponsored" and RLS gives
 * a member exactly one `members` row — their own — so a direct read of
 * `sponsor_id = me` is not available to the client. What *is* available is
 * `get_downline`, the one function that returns other members' rows to the
 * caller it confines to their own subtree. So the team page is the downline, laid
 * out as a table and grouped by how far below the member each person sits.
 *
 * This is honest about what it is: it is the placement tree, not the sponsorship
 * tree, and after spillover those differ. The heading says "team", not "people
 * you referred", for exactly that reason.
 */
export default function DirectReferrals() {
  const { status } = useMember()

  const active = status === 'active'
  const read = useCallback(() => fetchDownline(null, 10), [])
  const query = useQuery(read, { enabled: active })

  const rows = query.data ?? []

  // Everyone except the member themselves (depth 0), nearest first.
  const team = useMemo(
    () => rows.filter((row) => (row.depth ?? 0) > 0).sort((a, b) => a.depth - b.depth),
    [rows],
  )

  if (!active) {
    return (
      <>
        <PageHeader title="My team" intro="The active members placed below you in the tree." />
        <Panel className="border-sand bg-cream/50">
          <p className="py-8 text-center text-sm leading-relaxed text-ink-soft">
            Your team appears here once you activate and join the binary tree. Until then there is
            no one placed below you.
          </p>
        </Panel>
      </>
    )
  }

  return (
    <>
      <PageHeader
        title="My team"
        intro="Every active member placed below you, nearest first. Depth is how many levels down from you they sit."
      />

      <Panel>
        <PanelHeader
          title={`${team.length} member${team.length === 1 ? '' : 's'} in your team`}
          action={null}
        />

        <div className="mt-5">
          <QueryState
            loading={query.loading}
            error={query.error}
            onRetry={query.reload}
            empty={team.length === 0}
            emptyMessage="No one has joined your team yet. Share your referral link to start building it."
          >
            <TableShell label="Your team">
              <thead>
                <tr>
                  <Th>Member ID</Th>
                  <Th>Name</Th>
                  <Th>Leg</Th>
                  <Th>Level</Th>
                  <Th>Status</Th>
                </tr>
              </thead>
              <tbody>
                {team.map((row) => (
                  <tr key={row.member_id}>
                    <Td>
                      <span className="font-mono text-sm font-semibold">{row.member_code}</span>
                    </Td>
                    <Td>{row.full_name}</Td>
                    <Td>{row.leg ? label(row.leg) : '—'}</Td>
                    <Td className="text-ink-soft">{row.depth}</Td>
                    <Td>
                      <StatusPill value={row.status} />
                    </Td>
                  </tr>
                ))}
              </tbody>
            </TableShell>
          </QueryState>
        </div>
      </Panel>
    </>
  )
}
