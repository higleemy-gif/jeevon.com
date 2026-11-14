import { useCallback, useState } from 'react'
import { useQuery, useMutation } from '../../hooks/useQuery'
import { fetchAllPinRequests, handlePinRequest } from '../../lib/api'
import { formatDateTime } from '../../lib/dates'
import StatusRegion, { ErrorPanel } from '../form/StatusRegion'
import {
  Button,
  PageHeader,
  Panel,
  PanelHeader,
  QueryState,
  StatusPill,
  TableShell,
  Td,
  Th,
} from '../ui/Panel'

/**
 * The PIN request queue — where a member's "please send me E-PINs" is approved
 * or rejected.
 *
 * Approving is not a status flip: `admin_handle_pin_request` mints the requested
 * E-PINs into the member's wallet in the same transaction, so a green button
 * here is the moment a distributor's stock appears. Rejecting marks the row and
 * creates nothing. Both are idempotent at the database — a request already
 * handled answers `JV242` — so a double click cannot double-mint.
 *
 * Pending requests sort to the top because they are the only rows that need an
 * administrator at all; the handled ones are history, kept visible so a decision
 * can be seen rather than wondered about.
 */
const FILTERS = [
  ['pending', 'Pending'],
  ['', 'All'],
  ['approved', 'Approved'],
  ['rejected', 'Rejected'],
]

export default function RequestQueue() {
  const [filter, setFilter] = useState('pending')

  const read = useCallback(() => fetchAllPinRequests({ status: filter }), [filter])
  const query = useQuery(read)

  const rows = query.data ?? []

  return (
    <>
      <PageHeader
        title="PIN requests"
        intro="Members asking Jeevon for E-PINs. Approving mints them straight into the member's wallet."
      />

      <Panel>
        <PanelHeader
          title="Requests"
          action={
            <Button variant="secondary" size="sm" onClick={query.reload} pending={query.loading}>
              Refresh
            </Button>
          }
        />

        <div className="mt-4 flex flex-wrap gap-2">
          {FILTERS.map(([value, text]) => (
            <button
              key={value}
              type="button"
              onClick={() => setFilter(value)}
              className={`rounded-full border px-4 py-1.5 text-sm font-medium transition-colors ${
                filter === value
                  ? 'border-sage-500 bg-sage-50 text-sage-800'
                  : 'border-sand bg-ivory text-ink-soft hover:border-sage-300'
              }`}
            >
              {text}
            </button>
          ))}
        </div>

        <div className="mt-5">
          <QueryState
            loading={query.loading}
            error={query.error}
            onRetry={query.reload}
            empty={rows.length === 0}
            emptyMessage={
              filter === 'pending'
                ? 'No requests are waiting. Nicely done.'
                : 'No requests match this filter.'
            }
            rows={4}
          >
            <TableShell label="PIN requests">
              <thead>
                <tr>
                  <Th>Requested</Th>
                  <Th>Member</Th>
                  <Th>How many</Th>
                  <Th>Status</Th>
                  <Th>Decided</Th>
                  <Th className="text-right">Action</Th>
                </tr>
              </thead>
              <tbody>
                {rows.map((request) => (
                  <RequestRow key={request.id} request={request} onChanged={query.reload} />
                ))}
              </tbody>
            </TableShell>
          </QueryState>
        </div>
      </Panel>
    </>
  )
}

function RequestRow({ request, onChanged }) {
  const { run, pending, error } = useMutation(({ id, decision }) => handlePinRequest(id, decision))

  async function decide(decision) {
    const outcome = await run({ id: request.id, decision })
    if (outcome.ok) await onChanged()
  }

  return (
    <tr>
      <Td className="text-ink-soft">{formatDateTime(request.created_at)}</Td>
      <Td>
        <div className="flex flex-col">
          <span className="font-mono text-sm font-semibold">
            {request.member?.member_code ?? request.member_id?.slice(0, 8)}
          </span>
          {request.member?.full_name && (
            <span className="text-xs text-ink-soft">{request.member.full_name}</span>
          )}
        </div>
      </Td>
      <Td>
        <strong className="font-semibold">{request.count}</strong>
      </Td>
      <Td>
        <StatusPill value={request.status} />
        {error && (
          <StatusRegion className="mt-1 empty:hidden">
            <ErrorPanel className="mb-0 px-3 py-2">{error}</ErrorPanel>
          </StatusRegion>
        )}
      </Td>
      <Td className="text-ink-soft">
        {request.handled_at ? formatDateTime(request.handled_at) : '—'}
      </Td>
      <Td className="text-right">
        {request.status === 'pending' ? (
          <div className="flex justify-end gap-2">
            <Button size="sm" onClick={() => decide('approve')} pending={pending}>
              Approve
            </Button>
            <Button variant="danger" size="sm" onClick={() => decide('reject')} disabled={pending}>
              Reject
            </Button>
          </div>
        ) : (
          <span className="text-xs text-muted">Handled</span>
        )}
      </Td>
    </tr>
  )
}
