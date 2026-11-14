import { useCallback } from 'react'
import { useQuery } from '../../hooks/useQuery'
import { fetchWalletTransactions } from '../../lib/api'
import { formatPrice } from '../../lib/format'
import { formatDateTime } from '../../lib/dates'
import { WalletIcon } from '../icons'
import {
  PageHeader,
  Panel,
  PanelHeader,
  QueryState,
  TableShell,
  Td,
  Th,
} from '../ui/Panel'

/**
 * The earnings wallet — a real table with no writer in Phase 1.
 *
 * It reads `wallet_transactions` rather than hard-coding an empty state, because
 * the point of the table existing now is that Phase 2's commission logic will
 * write to it and this screen will show those rows with no change here. Today the
 * read returns nothing and the page says so plainly, rather than pretending a
 * feature that does not exist yet is "coming soon".
 */
export default function WalletPlaceholder() {
  const read = useCallback(() => fetchWalletTransactions(), [])
  const query = useQuery(read)

  const rows = query.data ?? []
  const balance = rows.reduce((sum, row) => sum + Number(row.amount ?? 0), 0)

  return (
    <>
      <PageHeader title="Earnings" intro="Your commission wallet. This fills up as Jeevon rolls out payouts." />

      <div className="grid gap-6">
        <Panel className="bg-sage-50">
          <div className="flex flex-wrap items-center gap-5">
            <div className="grid size-14 place-items-center rounded-2xl bg-sage-600">
              <WalletIcon className="size-7 text-ivory" />
            </div>
            <div>
              <p className="text-xs font-semibold tracking-[0.12em] text-sage-700 uppercase">
                Current balance
              </p>
              <p className="mt-1 font-serif text-4xl text-ink">{formatPrice(balance)}</p>
            </div>
          </div>

          <p className="mt-5 text-sm leading-relaxed text-sage-800">
            Commission payouts begin in Phase 2. Your binary tree is already recording placements,
            so your team is building value now — there is simply nothing to withdraw yet.
          </p>
        </Panel>

        <Panel>
          <PanelHeader title="Transactions" hint="Every credit and debit on your wallet, newest first." />

          <div className="mt-5">
            <QueryState
              loading={query.loading}
              error={query.error}
              onRetry={query.reload}
              empty={rows.length === 0}
              emptyMessage="No transactions yet. Earnings will appear here once Phase 2 payouts begin."
            >
              <TableShell label="Wallet transactions">
                <thead>
                  <tr>
                    <Th>Date</Th>
                    <Th>Description</Th>
                    <Th>Amount</Th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.id}>
                      <Td className="text-ink-soft">{formatDateTime(row.created_at)}</Td>
                      <Td>{row.description ?? row.type ?? '—'}</Td>
                      <Td className="font-semibold">{formatPrice(row.amount)}</Td>
                    </tr>
                  ))}
                </tbody>
              </TableShell>
            </QueryState>
          </div>
        </Panel>
      </div>
    </>
  )
}
