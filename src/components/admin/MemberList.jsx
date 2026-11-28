import { useCallback, useEffect, useId, useState } from 'react'
import { useQuery, useMutation } from '../../hooks/useQuery'
import {
  adminActivateMember,
  adminSetMemberStatus,
  deleteMember,
  fetchMemberById,
  fetchMembers,
} from '../../lib/api'
import { formatDate, formatDateTime } from '../../lib/dates'
import { SearchIcon } from '../icons'
import StatusRegion, { ErrorPanel, SuccessPanel } from '../form/StatusRegion'
import { CONTROL_CLASSES, SELECT_CHEVRON_STYLE, SELECT_CLASSES, borderClasses } from '../form/controls'
import {
  Button,
  DataList,
  DataRow,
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

/**
 * The member directory, and the one place a member's state is changed.
 *
 * Reading is a direct select — `members_select_admin` returns every row to an
 * administrator — paged and filtered server-side, because a working network has
 * more members than a `<table>` should hold. Writing is never a direct update:
 * `members` has no admin UPDATE policy at all, so activation and blocking go
 * through `admin_activate_member` and `admin_set_member_status`, which are the
 * only paths that can touch `status` and which record who did it.
 *
 * The detail panel is where those live. It opens on row click, fetches the full
 * row, and offers exactly the actions valid for that member's current state —
 * an active member cannot be activated again, an inactive one cannot be
 * unblocked — so the console never offers a button the server would refuse.
 */
const PAGE_SIZE = 25

const STATUS_FILTERS = [
  ['', 'All statuses'],
  ['inactive', 'Pending activation'],
  ['active', 'Active'],
  ['blocked', 'Blocked'],
]

export default function MemberList() {
  const uid = useId()
  const [search, setSearch] = useState('')
  const [appliedSearch, setAppliedSearch] = useState('')
  const [status, setStatus] = useState('')
  const [page, setPage] = useState(0)
  const [selectedId, setSelectedId] = useState(null)

  const read = useCallback(
    () => fetchMembers({ search: appliedSearch, status, page, pageSize: PAGE_SIZE }),
    [appliedSearch, status, page],
  )
  const query = useQuery(read)

  const result = query.data ?? { rows: [], total: 0 }
  const totalPages = Math.max(1, Math.ceil(result.total / PAGE_SIZE))

  function submitSearch(event) {
    event.preventDefault()
    setPage(0)
    setAppliedSearch(search)
  }

  return (
    <>
      <PageHeader
        title="Members"
        intro="Everyone registered under Jeevon. Search by Member ID or mobile number — or by name or email, if you have one."
      />

      <Panel>
        <div className="flex flex-wrap items-end gap-4">
          <form onSubmit={submitSearch} className="flex flex-1 flex-wrap items-end gap-3">
            <div className="min-w-[14rem] flex-1">
              <label htmlFor={`${uid}-search`} className="mb-1.5 block text-sm font-medium text-ink">
                Search
              </label>
              <div className="relative">
                <SearchIcon className="pointer-events-none absolute top-1/2 left-4 size-4 -translate-y-1/2 text-muted" />
                <input
                  id={`${uid}-search`}
                  type="search"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="JEE100002, 98765 43210, name or email"
                  className={`${CONTROL_CLASSES} ${borderClasses(null)} pl-11`}
                />
              </div>
            </div>

            <div className="w-full sm:w-52">
              <label htmlFor={`${uid}-status`} className="mb-1.5 block text-sm font-medium text-ink">
                Status
              </label>
              <select
                id={`${uid}-status`}
                value={status}
                onChange={(event) => {
                  setStatus(event.target.value)
                  setPage(0)
                }}
                className={`${CONTROL_CLASSES} ${borderClasses(null)} ${SELECT_CLASSES}`}
                style={SELECT_CHEVRON_STYLE}
              >
                {STATUS_FILTERS.map(([value, text]) => (
                  <option key={value} value={value}>
                    {text}
                  </option>
                ))}
              </select>
            </div>

            <Button type="submit" className="shrink-0">
              Search
            </Button>
          </form>
        </div>

        <div className="mt-6">
          <QueryState
            loading={query.loading}
            error={query.error}
            onRetry={query.reload}
            empty={result.rows.length === 0}
            emptyMessage="No members match this search."
            rows={6}
          >
            <TableShell label="Members">
              <thead>
                <tr>
                  <Th>Member ID</Th>
                  <Th>Name</Th>
                  {/* The mobile is the login identity, so it earns a column of
                      its own. Email stays, but it is optional and often empty. */}
                  <Th>Mobile</Th>
                  <Th>Email</Th>
                  <Th>Status</Th>
                  <Th>KYC</Th>
                  <Th>Joined</Th>
                  <Th className="text-right">Action</Th>
                </tr>
              </thead>
              <tbody>
                {result.rows.map((member) => (
                  <tr key={member.id} className="transition-colors hover:bg-cream/50">
                    <Td>
                      <span className="font-mono text-sm font-semibold">{member.member_code}</span>
                    </Td>
                    <Td>{member.full_name}</Td>
                    <Td className="font-mono text-sm text-ink-soft">{member.mobile}</Td>
                    <Td className="text-ink-soft">{member.email || '—'}</Td>
                    <Td>
                      <StatusPill value={member.status} />
                    </Td>
                    <Td>
                      <StatusPill value={member.kyc_status} />
                    </Td>
                    <Td className="text-ink-soft">{formatDate(member.created_at)}</Td>
                    <Td className="text-right">
                      <Button variant="secondary" size="sm" onClick={() => setSelectedId(member.id)}>
                        Manage
                      </Button>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </TableShell>

            <div className="mt-5 flex items-center justify-between gap-4 text-sm text-ink-soft">
              <span>
                {result.total} member{result.total === 1 ? '' : 's'}
              </span>
              <div className="flex items-center gap-3">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={page === 0}
                  onClick={() => setPage((value) => Math.max(0, value - 1))}
                >
                  Previous
                </Button>
                <span>
                  Page {page + 1} of {totalPages}
                </span>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={page + 1 >= totalPages}
                  onClick={() => setPage((value) => value + 1)}
                >
                  Next
                </Button>
              </div>
            </div>
          </QueryState>
        </div>
      </Panel>

      {selectedId && (
        <MemberDetail
          memberId={selectedId}
          onClose={() => setSelectedId(null)}
          onChanged={query.reload}
        />
      )}
    </>
  )
}

/* -------------------------------------------------------------------------- */
/* Detail drawer                                                              */
/* -------------------------------------------------------------------------- */

/**
 * One member in full, with the actions valid for their current state.
 *
 * A modal overlay rather than a route, because an administrator working a list
 * wants to act on a member and return to the same scroll position and filters —
 * a route change loses both. The dialog traps nothing fancy; Escape closes it
 * and the backdrop is a button, which is enough for a console used by staff.
 */
function MemberDetail({ memberId, onClose, onChanged }) {
  const read = useCallback(() => fetchMemberById(memberId), [memberId])
  const query = useQuery(read)
  const member = query.data

  const activate = useMutation((code) => adminActivateMember(code, null))
  const setStatus = useMutation(({ code, status }) => adminSetMemberStatus(code, status))
  const remove = useMutation((code) => deleteMember(code))
  const [confirmingDelete, setConfirmingDelete] = useState(false)

  // Escape to close.
  useEffect(() => {
    const onKey = (event) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  async function doActivate() {
    const outcome = await activate.run(member.member_code)
    if (outcome.ok) {
      await Promise.all([query.reload(), onChanged()])
    }
  }

  async function changeStatus(next) {
    const outcome = await setStatus.run({ code: member.member_code, status: next })
    if (outcome.ok) {
      await Promise.all([query.reload(), onChanged()])
    }
  }

  async function doDelete() {
    const outcome = await remove.run(member.member_code)
    if (outcome.ok) {
      await onChanged()
      onClose()
    }
  }

  const busy = activate.pending || setStatus.pending || remove.pending

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-ink/40 p-4 backdrop-blur-sm sm:p-8">
      {/* Backdrop. A real button so it is keyboard-dismissable and announced. */}
      <button
        type="button"
        aria-label="Close"
        onClick={onClose}
        className="fixed inset-0 -z-10 cursor-default"
      />

      <div
        role="dialog"
        aria-modal="true"
        aria-label="Member details"
        className="w-full max-w-2xl rounded-[1.75rem] border border-sand/80 bg-ivory p-6 shadow-lift sm:p-8"
      >
        <QueryState loading={query.loading} error={query.error} onRetry={query.reload} rows={5}>
          {member && (
            <>
              <PanelHeader
                title={member.full_name}
                hint={member.member_code}
                action={
                  <Button variant="secondary" size="sm" onClick={onClose}>
                    Close
                  </Button>
                }
              />

              <StatusRegion className="mt-5 empty:hidden">
                {activate.error && <ErrorPanel className="mb-0">{activate.error}</ErrorPanel>}
                {setStatus.error && <ErrorPanel className="mb-0">{setStatus.error}</ErrorPanel>}
                {remove.error && <ErrorPanel className="mb-0">{remove.error}</ErrorPanel>}
                {activate.success && (
                  <SuccessPanel className="mb-0">
                    Activated. Placed under {activate.success.placement_parent_code} on the{' '}
                    {label(activate.success.leg)?.toLowerCase()} leg.
                  </SuccessPanel>
                )}
                {setStatus.success && (
                  <SuccessPanel className="mb-0">
                    Status changed to {label(setStatus.success.status)?.toLowerCase()}.
                  </SuccessPanel>
                )}
              </StatusRegion>

              <DataList className="mt-5 sm:grid-cols-2">
                <DataRow label="Status">
                  <StatusPill value={member.status} />
                </DataRow>
                <DataRow label="KYC">
                  <StatusPill value={member.kyc_status} />
                </DataRow>
                {/* Mobile first: it is the login identity and the one contact
                    detail every member has. */}
                <DataRow label="Mobile (login)">
                  <span className="font-mono">{member.mobile}</span>
                </DataRow>
                <DataRow label="Email">{member.email || '—'}</DataRow>
                <DataRow label="Placement leg">{member.leg ? label(member.leg) : '—'}</DataRow>
                <DataRow label="Requested leg">
                  {member.intended_leg ? label(member.intended_leg) : '—'}
                </DataRow>
                <DataRow label="Registered">{formatDate(member.created_at)}</DataRow>
                <DataRow label="Activated">
                  {member.activated_at ? formatDateTime(member.activated_at) : '—'}
                </DataRow>
                <DataRow label="City">{member.city}</DataRow>
                <DataRow label="State">{member.state}</DataRow>
              </DataList>

              {/* Actions, each shown only when the member's state makes it
                  valid — which mirrors the guards inside the RPCs so the
                  console never dangles a button the server will reject. */}
              <div className="mt-7 flex flex-wrap gap-3 border-t border-sand/60 pt-6">
                {member.status === 'inactive' && (
                  <Button onClick={doActivate} pending={activate.pending} disabled={busy}>
                    Activate (consume an E-PIN)
                  </Button>
                )}

                {member.status !== 'blocked' && (
                  <Button
                    variant="danger"
                    onClick={() => changeStatus('blocked')}
                    pending={setStatus.pending}
                    disabled={busy}
                  >
                    Block member
                  </Button>
                )}

                {member.status === 'blocked' && (
                  <Button
                    onClick={() => changeStatus(member.activated_at ? 'active' : 'inactive')}
                    pending={setStatus.pending}
                    disabled={busy}
                  >
                    Unblock member
                  </Button>
                )}
              </div>

              {member.status === 'inactive' && (
                <p className="mt-3 text-xs leading-relaxed text-muted">
                  Activating consumes an unused E-PIN from this member&rsquo;s wallet, or from Admin
                  Stock if they have none, and places them in the tree on the side they requested.
                </p>
              )}

              {/* Danger zone: permanent deletion. Two-step, because it cannot be
                  undone and removes the login along with the member. The server
                  refuses the network root and anyone with a downline, so this is
                  only ever offered for a safely removable account. */}
              <div className="mt-6 rounded-2xl border border-blush-200 bg-blush-50 p-5">
                <h3 className="text-sm font-semibold text-ink">Danger zone</h3>
                {confirmingDelete ? (
                  <>
                    <p className="mt-2 text-sm leading-relaxed text-ink-soft">
                      Permanently delete <strong>{member.full_name}</strong> ({member.member_code})
                      and their login? This removes their E-PINs, requests, wallet and history, and
                      cannot be undone.
                    </p>
                    <div className="mt-4 flex flex-wrap gap-3">
                      <Button variant="danger" onClick={doDelete} pending={remove.pending} disabled={busy}>
                        {remove.pending ? 'Deleting…' : 'Yes, delete permanently'}
                      </Button>
                      <Button
                        variant="secondary"
                        onClick={() => {
                          setConfirmingDelete(false)
                          remove.reset?.()
                        }}
                        disabled={remove.pending}
                      >
                        Cancel
                      </Button>
                    </div>
                  </>
                ) : (
                  <>
                    <p className="mt-2 text-sm leading-relaxed text-ink-soft">
                      Permanently remove this member and their login. A member with people placed
                      under or referred by them cannot be deleted until those are removed.
                    </p>
                    <div className="mt-4">
                      <Button variant="danger" onClick={() => setConfirmingDelete(true)} disabled={busy}>
                        Delete member
                      </Button>
                    </div>
                  </>
                )}
              </div>
            </>
          )}
        </QueryState>
      </div>
    </div>
  )
}
