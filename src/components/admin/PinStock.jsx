import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import { useQuery, useMutation } from '../../hooks/useQuery'
import {
  allocatePins,
  blockPin,
  deleteAllPins,
  deleteSelectedPins,
  fetchAllPins,
  generatePins,
} from '../../lib/api'
import { formatPrice } from '../../lib/format'
import { formatDate } from '../../lib/dates'
import { MEMBER_CODE_SHAPE } from '../../lib/validate'
import Field, { describedBy } from '../form/Field'
import { CONTROL_CLASSES, SELECT_CHEVRON_STYLE, SELECT_CLASSES, borderClasses } from '../form/controls'
import StatusRegion, { ErrorPanel, SuccessPanel } from '../form/StatusRegion'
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
 * E-PIN stock: generate new E-PINs, allocate them to a member, and see them all.
 *
 * All three writes go through `security definer` functions — `epins` has no
 * write policy for anyone, administrators included — so this screen never
 * touches the table directly. It generates into Admin Stock by default and
 * allocates by batch, which is how a run of a hundred E-PINs reaches a
 * distributor in one action rather than a hundred.
 */
const STATUS_FILTERS = [
  ['', 'All'],
  ['unused', 'Unused'],
  ['used', 'Used'],
  ['blocked', 'Blocked'],
  ['expired', 'Expired'],
]

const PAGE_SIZE = 25

export default function PinStock() {
  const [status, setStatus] = useState('')
  const [search, setSearch] = useState('')
  const [applied, setApplied] = useState('')
  const [page, setPage] = useState(0)
  const [selected, setSelected] = useState(() => new Set())

  const read = useCallback(
    () => fetchAllPins({ status, search: applied, page, pageSize: PAGE_SIZE }),
    [status, applied, page],
  )
  const query = useQuery(read)

  const result = query.data ?? { rows: [], total: 0 }
  const totalPages = Math.max(1, Math.ceil(result.total / PAGE_SIZE))

  /**
   * Only a non-`used` E-PIN can be ticked.
   *
   * A used E-PIN is an active member's proof of payment and the server refuses
   * to delete one, so offering a checkbox for it would be offering an action
   * that silently does nothing. Its row shows a dash instead.
   */
  const selectableIds = useMemo(
    () => result.rows.filter((pin) => pin.status !== 'used').map((pin) => pin.id),
    [result.rows],
  )

  // "All ticked" is judged against this page's selectable rows only, which is
  // what the header checkbox can actually act on.
  const allSelected =
    selectableIds.length > 0 && selectableIds.every((id) => selected.has(id))
  const someSelected = selectableIds.some((id) => selected.has(id))

  function toggleOne(id) {
    setSelected((previous) => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function toggleAll() {
    setSelected((previous) => {
      const next = new Set(previous)
      if (allSelected) for (const id of selectableIds) next.delete(id)
      else for (const id of selectableIds) next.add(id)
      return next
    })
  }

  const reload = query.reload
  const clearSelection = useCallback(() => setSelected(new Set()), [])

  /**
   * Selection is scoped to the rows currently on screen.
   *
   * Changing page, status or search gives a different set of rows, and a tick
   * carried over from a view the administrator can no longer see is a tick they
   * cannot check before pressing delete. Clearing is the honest behaviour, and
   * it also means a deleted id can never linger in the set.
   */
  useEffect(() => {
    setSelected(new Set())
  }, [page, status, applied])

  return (
    <>
      <PageHeader title="E-PIN stock" intro="Generate E-PINs, hand them to a distributor, and track every one." />

      <div className="grid gap-6">
        <div className="grid gap-6 lg:grid-cols-2">
          <GeneratePins onDone={reload} />
          <AllocatePins onDone={reload} />
        </div>

        <DeleteAllPins onDone={reload} />

        <Panel>
          <PanelHeader
            title="All E-PINs"
            action={
              <Button variant="secondary" size="sm" onClick={reload} pending={query.loading}>
                Refresh
              </Button>
            }
          />

          <SelectionBar
            count={selected.size}
            ids={[...selected]}
            onClear={clearSelection}
            onDone={reload}
          />

          <form
            onSubmit={(event) => {
              event.preventDefault()
              setPage(0)
              setApplied(search)
            }}
            className="mt-5 flex flex-wrap items-end gap-3"
          >
            <div className="min-w-[12rem] flex-1">
              <label className="mb-1.5 block text-sm font-medium text-ink">Search by code</label>
              <input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Full or partial code"
                className={`${CONTROL_CLASSES} ${borderClasses(null)}`}
              />
            </div>
            <div className="w-full sm:w-44">
              <label className="mb-1.5 block text-sm font-medium text-ink">Status</label>
              <select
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

          <div className="mt-6">
            <QueryState
              loading={query.loading}
              error={query.error}
              onRetry={reload}
              empty={result.rows.length === 0}
              emptyMessage="No E-PINs match this filter."
              rows={6}
            >
              <TableShell label="All E-PINs">
                <thead>
                  <tr>
                    <Th className="w-10">
                      <input
                        type="checkbox"
                        checked={allSelected}
                        // The indeterminate dash: some but not all of this
                        // page's selectable rows are ticked.
                        ref={(node) => {
                          if (node) node.indeterminate = someSelected && !allSelected
                        }}
                        onChange={toggleAll}
                        disabled={selectableIds.length === 0}
                        aria-label={allSelected ? 'Clear selection' : 'Select all deletable E-PINs'}
                        className="size-4 align-middle accent-sage-600"
                      />
                    </Th>
                    <Th>Code</Th>
                    <Th>Status</Th>
                    <Th>Value</Th>
                    <Th>Owner</Th>
                    <Th>Expires</Th>
                    <Th>Created</Th>
                    <Th className="text-right">Action</Th>
                  </tr>
                </thead>
                <tbody>
                  {result.rows.map((pin) => (
                    <PinRow
                      key={pin.id}
                      pin={pin}
                      onChanged={reload}
                      selected={selected.has(pin.id)}
                      onToggle={() => toggleOne(pin.id)}
                    />
                  ))}
                </tbody>
              </TableShell>

              <div className="mt-5 flex items-center justify-between gap-4 text-sm text-ink-soft">
                <span>{result.total} E-PINs</span>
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
      </div>
    </>
  )
}

/* -------------------------------------------------------------------------- */
/* One row                                                                    */
/* -------------------------------------------------------------------------- */

function PinRow({ pin, onChanged, selected, onToggle }) {
  const { run, pending, error } = useMutation((id) => blockPin(id))

  async function block() {
    const outcome = await run(pin.id)
    if (outcome.ok) await onChanged()
  }

  // A used E-PIN cannot be deleted, so it gets no checkbox at all rather than a
  // disabled one that looks like it might work.
  const deletable = pin.status !== 'used'

  return (
    <tr className={selected ? 'bg-sage-50' : undefined}>
      <Td>
        {deletable ? (
          <input
            type="checkbox"
            checked={selected}
            onChange={onToggle}
            aria-label={`Select E-PIN ${pin.pin_code}`}
            className="size-4 align-middle accent-sage-600"
          />
        ) : (
          <span className="text-muted" title="A used E-PIN cannot be deleted">
            —
          </span>
        )}
      </Td>
      <Td>
        <span className="font-mono text-sm">{pin.pin_code}</span>
      </Td>
      <Td>
        <StatusPill value={pin.status} />
        {error && <p className="mt-1 text-xs text-blush-500">{error}</p>}
      </Td>
      <Td>{formatPrice(pin.amount)}</Td>
      <Td className="text-ink-soft">
        {pin.owner_member_id ? 'Member wallet' : 'Admin stock'}
      </Td>
      <Td className="text-ink-soft">{pin.expiry_date ? formatDate(pin.expiry_date) : 'Never'}</Td>
      <Td className="text-ink-soft">{formatDate(pin.created_at)}</Td>
      <Td className="text-right">
        {/* Only an unused E-PIN can be blocked — `admin_block_pin` answers
            JV250 otherwise — so the button exists only for that state. */}
        {pin.status === 'unused' && (
          <Button variant="danger" size="sm" onClick={block} pending={pending}>
            Block
          </Button>
        )}
      </Td>
    </tr>
  )
}

/* -------------------------------------------------------------------------- */
/* Generate                                                                   */
/* -------------------------------------------------------------------------- */

function GeneratePins({ onDone }) {
  const uid = useId()
  const [count, setCount] = useState('10')
  const [amount, setAmount] = useState('2999')
  const [pkg, setPkg] = useState('')
  const [expiry, setExpiry] = useState('')
  const [owner, setOwner] = useState('')

  const { run, pending, error, success, reset } = useMutation((args) => generatePins(args))

  const parsedCount = Number.parseInt(count, 10)
  const countError =
    count !== '' && (!Number.isInteger(parsedCount) || parsedCount < 1 || parsedCount > 1000)
      ? 'Generate between 1 and 1000 at a time.'
      : undefined

  const ownerCode = owner.trim().toUpperCase()
  const ownerError =
    ownerCode && !MEMBER_CODE_SHAPE.test(ownerCode) ? 'A Member ID is JEE followed by six digits.' : undefined

  const canSubmit = !countError && !ownerError && count !== '' && !pending

  async function submit(event) {
    event.preventDefault()
    if (!canSubmit) return

    const outcome = await run({
      count: parsedCount,
      amount: Number(amount) || 2999,
      pkg: pkg.trim() || null,
      expiry: expiry || null,
      ownerCode: ownerCode || null,
    })

    if (outcome.ok) {
      setCount('10')
      setPkg('')
      setExpiry('')
      setOwner('')
      await onDone()
    }
  }

  return (
    <Panel>
      <PanelHeader title="Generate E-PINs" hint="Mint new E-PINs into Admin Stock, or straight to a member." />

      <StatusRegion className="mt-5 empty:hidden">
        {error && <ErrorPanel className="mb-0">{error}</ErrorPanel>}
        {success && typeof success === 'object' && (
          <SuccessPanel className="mb-0">
            Generated {success.created} E-PIN{success.created === 1 ? '' : 's'} (batch{' '}
            <span className="font-mono text-xs">{String(success.batch_id).slice(0, 8)}</span>).
          </SuccessPanel>
        )}
      </StatusRegion>

      <form onSubmit={submit} noValidate className="mt-5 grid gap-5 sm:grid-cols-2">
        <Field id={`${uid}-count`} label="How many" error={countError} hint="1 to 1000.">
          <input
            id={`${uid}-count`}
            type="number"
            min="1"
            max="1000"
            value={count}
            onChange={(event) => {
              setCount(event.target.value)
              reset()
            }}
            aria-invalid={Boolean(countError)}
            aria-describedby={describedBy(`${uid}-count`, countError, '1 to 1000.')}
            className={`${CONTROL_CLASSES} ${borderClasses(countError)}`}
          />
        </Field>

        <Field id={`${uid}-amount`} label="Value each" optional>
          <input
            id={`${uid}-amount`}
            type="number"
            min="1"
            step="1"
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
            className={`${CONTROL_CLASSES} ${borderClasses(null)}`}
          />
        </Field>

        <Field id={`${uid}-pkg`} label="Package label" optional>
          <input
            id={`${uid}-pkg`}
            type="text"
            value={pkg}
            onChange={(event) => setPkg(event.target.value)}
            placeholder="Starter"
            className={`${CONTROL_CLASSES} ${borderClasses(null)}`}
          />
        </Field>

        <Field id={`${uid}-expiry`} label="Expiry date" optional hint="Leave blank for no expiry.">
          <input
            id={`${uid}-expiry`}
            type="date"
            value={expiry}
            onChange={(event) => setExpiry(event.target.value)}
            className={`${CONTROL_CLASSES} ${borderClasses(null)}`}
          />
        </Field>

        <Field
          id={`${uid}-owner`}
          label="Give directly to member"
          error={ownerError}
          optional
          className="sm:col-span-2"
          hint="Leave blank to keep them in Admin Stock."
        >
          <input
            id={`${uid}-owner`}
            type="text"
            value={owner}
            onChange={(event) => {
              setOwner(event.target.value)
              reset()
            }}
            placeholder="JEE100002"
            style={{ textTransform: 'uppercase' }}
            aria-invalid={Boolean(ownerError)}
            aria-describedby={describedBy(`${uid}-owner`, ownerError, 'Leave blank to keep them in Admin Stock.')}
            className={`${CONTROL_CLASSES} ${borderClasses(ownerError)} font-mono`}
          />
        </Field>

        <div className="sm:col-span-2">
          <Button type="submit" disabled={!canSubmit} pending={pending} size="lg">
            {pending ? 'Generating…' : 'Generate E-PINs'}
          </Button>
        </div>
      </form>
    </Panel>
  )
}

/* -------------------------------------------------------------------------- */
/* Selection bar                                                              */
/* -------------------------------------------------------------------------- */

/**
 * What to do with the ticked rows.
 *
 * Hidden entirely when nothing is ticked, so the table looks exactly as it did
 * before until a selection exists — the phone-contacts pattern, where the
 * action bar appears on first selection.
 *
 * Two-step, because deleting cannot be undone. The confirmation names the count
 * rather than asking "are you sure?", since the number is the thing an
 * administrator needs to check before committing.
 */
function SelectionBar({ count, ids, onClear, onDone }) {
  const [confirming, setConfirming] = useState(false)
  const { run, pending, error, success, reset } = useMutation((list) => deleteSelectedPins(list))

  // Collapse back to the idle state once the selection is emptied elsewhere.
  useEffect(() => {
    if (count === 0) setConfirming(false)
  }, [count])

  async function submit() {
    const outcome = await run(ids)
    if (outcome.ok) {
      setConfirming(false)
      onClear()
      await onDone()
    }
  }

  if (count === 0 && !success && !error) return null

  return (
    <div className="mt-5 rounded-2xl border border-sage-200 bg-sage-50 px-4 py-3">
      <StatusRegion className="empty:hidden">
        {error && <ErrorPanel className="mb-0">{error}</ErrorPanel>}
        {success && typeof success === 'object' && (
          <SuccessPanel className="mb-0">
            Deleted {success.deleted} E-PIN{success.deleted === 1 ? '' : 's'}.
            {success.kept_used > 0 && (
              <>
                {' '}
                Kept {success.kept_used} used E-PIN{success.kept_used === 1 ? '' : 's'}, which
                belong to activated members.
              </>
            )}
          </SuccessPanel>
        )}
      </StatusRegion>

      {count > 0 && (
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-sm font-medium text-ink">
            {count} E-PIN{count === 1 ? '' : 's'} selected
          </span>

          <div className="ml-auto flex flex-wrap gap-2">
            {confirming ? (
              <>
                <span className="self-center text-sm text-ink-soft">
                  Delete {count} permanently?
                </span>
                <Button variant="danger" size="sm" onClick={submit} pending={pending}>
                  {pending ? 'Deleting…' : 'Yes, delete'}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setConfirming(false)}
                  disabled={pending}
                >
                  Cancel
                </Button>
              </>
            ) : (
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    onClear()
                    reset()
                  }}
                >
                  Clear selection
                </Button>
                <Button variant="danger" size="sm" onClick={() => setConfirming(true)}>
                  Delete selected
                </Button>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/* Delete in bulk                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Clear E-PIN stock in bulk.
 *
 * Two-step, because it cannot be undone. The server decides what is actually
 * removable: `admin_delete_pins` deletes everything that is not `used` and
 * reports the used ones as kept, so a used E-PIN — an active member's proof of
 * payment — is never silently destroyed. The copy says so up front rather than
 * letting an administrator discover it from the result.
 *
 * The scope switch exists because "clear my stock" and "clear everything
 * including what members are holding" are different intentions, and the second
 * one takes away E-PINs that members are about to activate with.
 */
function DeleteAllPins({ onDone }) {
  const [confirming, setConfirming] = useState(false)
  const [onlyStock, setOnlyStock] = useState(true)

  const { run, pending, error, success, reset } = useMutation((scope) => deleteAllPins(scope))

  async function submit() {
    const outcome = await run(onlyStock)
    if (outcome.ok) {
      setConfirming(false)
      await onDone()
    }
  }

  return (
    <Panel className="border-blush-200 bg-blush-50">
      <PanelHeader
        title="Delete E-PINs"
        hint="Removes E-PINs permanently. Used E-PINs are always kept — they are the record of an active member's payment."
      />

      <StatusRegion className="mt-5 empty:hidden">
        {error && <ErrorPanel className="mb-0">{error}</ErrorPanel>}
        {success && typeof success === 'object' && (
          <SuccessPanel className="mb-0">
            Deleted {success.deleted} E-PIN{success.deleted === 1 ? '' : 's'}.{' '}
            {success.kept_used > 0 && (
              <>
                Kept {success.kept_used} used E-PIN{success.kept_used === 1 ? '' : 's'}, which
                belong to activated members.
              </>
            )}
          </SuccessPanel>
        )}
      </StatusRegion>

      {confirming ? (
        <>
          <p className="mt-5 text-sm leading-relaxed text-ink-soft">
            Permanently delete{' '}
            <strong>
              {onlyStock
                ? 'every unused E-PIN in Admin Stock'
                : 'every unused E-PIN, including those sitting in members’ wallets'}
            </strong>
            , along with their history? Used E-PINs are kept. This cannot be undone.
          </p>
          <div className="mt-4 flex flex-wrap gap-3">
            <Button variant="danger" onClick={submit} pending={pending}>
              {pending ? 'Deleting…' : 'Yes, delete them'}
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                setConfirming(false)
                reset()
              }}
              disabled={pending}
            >
              Cancel
            </Button>
          </div>
        </>
      ) : (
        <>
          <label className="mt-5 flex cursor-pointer items-start gap-3 text-sm text-ink-soft">
            <input
              type="checkbox"
              checked={onlyStock}
              onChange={(event) => {
                setOnlyStock(event.target.checked)
                reset()
              }}
              className="mt-0.5 size-4 shrink-0 accent-sage-600"
            />
            <span>
              Only Admin Stock — leave E-PINs that members are holding in their wallets. Uncheck to
              clear those too.
            </span>
          </label>

          <div className="mt-4">
            <Button variant="danger" onClick={() => setConfirming(true)}>
              Delete E-PINs
            </Button>
          </div>
        </>
      )}
    </Panel>
  )
}

/* -------------------------------------------------------------------------- */
/* Allocate                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Move a whole batch out of Admin Stock into a member's wallet.
 *
 * By batch id rather than by picking individual E-PINs, because the common
 * action is "give the hundred I just generated to this distributor" and
 * `admin_allocate_pins` takes the batch for exactly that. The batch id is the one
 * from a generate run, which the success panel above prints.
 */
function AllocatePins({ onDone }) {
  const uid = useId()
  const [batchId, setBatchId] = useState('')
  const [owner, setOwner] = useState('')

  const { run, pending, error, success, reset } = useMutation((args) => allocatePins(args))

  const ownerCode = owner.trim().toUpperCase()
  const ownerError =
    ownerCode && !MEMBER_CODE_SHAPE.test(ownerCode) ? 'A Member ID is JEE followed by six digits.' : undefined

  const canSubmit = batchId.trim() && MEMBER_CODE_SHAPE.test(ownerCode) && !pending

  async function submit(event) {
    event.preventDefault()
    if (!canSubmit) return

    const outcome = await run({ batchId: batchId.trim(), ownerCode })
    if (outcome.ok) {
      setBatchId('')
      setOwner('')
      await onDone()
    }
  }

  return (
    <Panel>
      <PanelHeader title="Allocate a batch" hint="Hand every unused E-PIN in a batch to one member." />

      <StatusRegion className="mt-5 empty:hidden">
        {error && <ErrorPanel className="mb-0">{error}</ErrorPanel>}
        {success && typeof success === 'object' && (
          <SuccessPanel className="mb-0">
            Allocated {success.allocated} E-PIN{success.allocated === 1 ? '' : 's'} to{' '}
            {success.owner_name} ({success.owner_code}).
          </SuccessPanel>
        )}
      </StatusRegion>

      <form onSubmit={submit} noValidate className="mt-5 grid gap-5">
        <Field id={`${uid}-batch`} label="Batch ID" hint="From a generate run above.">
          <input
            id={`${uid}-batch`}
            type="text"
            value={batchId}
            onChange={(event) => {
              setBatchId(event.target.value)
              reset()
            }}
            placeholder="00000000-0000-0000-0000-000000000000"
            className={`${CONTROL_CLASSES} ${borderClasses(null)} font-mono text-sm`}
          />
        </Field>

        <Field id={`${uid}-allocowner`} label="To member" error={ownerError}>
          <input
            id={`${uid}-allocowner`}
            type="text"
            value={owner}
            onChange={(event) => {
              setOwner(event.target.value)
              reset()
            }}
            placeholder="JEE100002"
            style={{ textTransform: 'uppercase' }}
            aria-invalid={Boolean(ownerError)}
            aria-describedby={describedBy(`${uid}-allocowner`, ownerError)}
            className={`${CONTROL_CLASSES} ${borderClasses(ownerError)} font-mono`}
          />
        </Field>

        <div>
          <Button type="submit" disabled={!canSubmit} pending={pending} size="lg">
            {pending ? 'Allocating…' : 'Allocate batch'}
          </Button>
        </div>
      </form>
    </Panel>
  )
}
