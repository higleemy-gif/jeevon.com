import { supabase } from './supabase'

/**
 * Every server read and write the dashboard and the admin console make.
 *
 * One module, because the thing that goes wrong with Supabase calls scattered
 * across twenty components is not the calls — it is that each one invents its
 * own answer to "did this fail?". `postgrest-js` never throws: it resolves with
 * `{ data, error }`, so a component that forgets to check `error` renders
 * `data === null` as an empty state and silently hides a real failure. The two
 * helpers below throw instead, which is what lets every caller be a plain
 * `await` inside `useQuery`'s single try/catch.
 *
 * The RPC names and argument names here are not negotiable: they are the
 * deployed signatures, and PostgREST matches a function by its argument *names*,
 * so `p_pin_id` spelt `pin_id` is a 404 rather than a type error. They are
 * written out once here so no component spells one wrong.
 */

/* -------------------------------------------------------------------------- */
/* The two primitives                                                         */
/* -------------------------------------------------------------------------- */

/**
 * Call a Postgres function and return its rows.
 *
 * @throws The `PostgrestError`, so `messageFor` can turn its `JV` code into a
 *         sentence. Never swallowed, never logged-and-ignored.
 */
export async function rpc(name, args = undefined) {
  const { data, error } = await supabase.rpc(name, args)
  if (error) throw error
  return Array.isArray(data) ? data : data == null ? [] : [data]
}

/**
 * Call a Postgres function that returns at most one row.
 *
 * Returns `null` for zero rows rather than throwing, because "no row" is a
 * legitimate answer from several of these — `lookup_member` on an unknown code,
 * `session_state` for an auth user with no member row — and it is the caller
 * who knows whether that is an error.
 */
export async function rpcRow(name, args = undefined) {
  const rows = await rpc(name, args)
  return rows[0] ?? null
}

/* -------------------------------------------------------------------------- */
/* Member reads                                                               */
/* -------------------------------------------------------------------------- */

/** The columns the dashboard and the profile form between them display. */
const MEMBER_COLUMNS = [
  'id',
  'member_code',
  'full_name',
  'email',
  'mobile',
  'status',
  'kyc_status',
  'leg',
  'intended_leg',
  'sponsor_id',
  'placement_parent_id',
  'activated_at',
  'created_at',
  'father_name',
  'mother_name',
  'gender',
  'dob',
  'marital_status',
  'occupation',
  'address',
  'city',
  'state',
  'pincode',
  'pan',
  'bank_name',
  'bank_account_holder',
  'bank_account',
  'bank_ifsc',
  'nominee_name',
  'nominee_relation',
  'nominee_dob',
].join(', ')

/**
 * The signed-in member's own row.
 *
 * Filtered on `auth_user_id` explicitly even though `members_select_own` already
 * restricts the result to one row — because an administrator is *also* covered by
 * `members_select_admin`, which returns every member. Without the filter an
 * administrator who is also a distributor would get an arbitrary row here, and
 * "arbitrary" means "whichever one Postgres felt like", which is the sort of bug
 * that shows up in production and nowhere else.
 *
 * `maybeSingle` rather than `single`: an admin-only login has no member row, and
 * `single` turns that into PGRST116, an error for a state that is expected.
 */
export async function fetchMyMember(authUserId) {
  if (!authUserId) return null

  const { data, error } = await supabase
    .from('members')
    .select(MEMBER_COLUMNS)
    .eq('auth_user_id', authUserId)
    .maybeSingle()

  if (error) throw error
  return data
}

/**
 * Who introduced this member, by name.
 *
 * Read from `user_metadata.sponsor_code` and resolved through `lookup_member`,
 * not by selecting the sponsor's row — `members_select_own` admits exactly one
 * row and it is not the sponsor's, so a join or a second select returns nothing.
 * The sponsor's Member ID survives on the auth user because that is where
 * `register_member` read it from in the first place.
 *
 * Returns `null` when there is no sponsor code or no such member, which the
 * network root legitimately is.
 */
export async function fetchSponsor(sponsorCode) {
  if (!sponsorCode) return null
  return rpcRow('lookup_member', { p_member_code: sponsorCode })
}

/** Every E-PIN in this member's wallet, newest first. */
export async function fetchMyPins() {
  const { data, error } = await supabase
    .from('epins')
    .select('id, pin_code, status, amount, package, expiry_date, created_at, used_at')
    .order('created_at', { ascending: false })

  if (error) throw error
  return data ?? []
}

/** This member's PIN requests, newest first. */
export async function fetchMyPinRequests() {
  const { data, error } = await supabase
    .from('pin_requests')
    .select('id, count, status, created_at, handled_at')
    .order('created_at', { ascending: false })

  if (error) throw error
  return data ?? []
}

/**
 * The people this member personally referred.
 *
 * `sponsor_id` is the referral edge and it is *not* the tree edge — a direct
 * referral can sit anywhere in the subtree once spillover has had its way, which
 * is why this is a separate read from `get_downline` and not a filter over it.
 *
 * Phase 1 has no RPC for it and RLS gives a member exactly one `members` row, so
 * there is nothing to select. Resolved from the downline instead: everyone whose
 * placement parent is this member is shown under the tree, and the honest
 * referral list is the subset of the downline we can see. Returns the downline
 * rows at depth 1 and 2, which is what the page labels.
 */
export async function fetchDownline(rootId = null, maxDepth = 6) {
  return rpc('get_downline', { p_root: rootId, p_max_depth: maxDepth })
}

/** Active member counts in each leg, excluding the root itself. */
export async function fetchLegCounts(rootId = null) {
  const row = await rpcRow('get_leg_counts', { p_root: rootId })
  return {
    left: Number(row?.left_count ?? 0),
    right: Number(row?.right_count ?? 0),
  }
}

/** The audit trail for E-PINs this member has held. */
export async function fetchMyPinHistory() {
  const { data, error } = await supabase
    .from('pin_history')
    .select('id, pin_id, action, note, created_at')
    .order('created_at', { ascending: false })
    .limit(100)

  if (error) throw error
  return data ?? []
}

/**
 * The member's own wallet statement, newest first, one page at a time.
 *
 * A direct select rather than an RPC, because `wallet_transactions_select_own`
 * already confines the result to the caller's rows and there is nothing to join:
 * `income_type` is what the page's type badge reads, and the `note` carries the
 * sentence the database wrote at the time. Paged with `range()` and an exact
 * count, because a member with a working business has hundreds of rows and the
 * browser wants none of the ones it is not showing.
 */
export async function fetchWalletTransactions({ page = 0, pageSize = 25 } = {}) {
  const from = page * pageSize
  const { data, error, count } = await supabase
    .from('wallet_transactions')
    .select(
      'id, type, amount, note, income_type, pairs, week_start, payout_id, created_at',
      { count: 'exact' },
    )
    .order('created_at', { ascending: false })
    .range(from, from + pageSize - 1)

  if (error) throw error
  return { rows: data ?? [], total: count ?? 0 }
}

/**
 * Everything the Wallet screen shows above the transactions table, in one row.
 *
 * One RPC rather than four selects: the balance, the weekly subtotals, the pair
 * count against the cap and the unlock flag are all answers about the same
 * instant, and fetching them separately is four chances for the page to show a
 * balance from before a credit next to a pair count from after it.
 */
export async function fetchWalletSummary() {
  return rpcRow('my_wallet_summary')
}

/**
 * The member's own payout history.
 *
 * `payouts_select_own` restricts this to their rows, so no member id is passed.
 * The amounts are the SNAPSHOT taken when the payout was created, which is the
 * point of reading them from here rather than recomputing from `plan_settings`.
 */
export async function fetchMyPayouts() {
  const { data, error } = await supabase
    .from('payouts')
    .select(
      'id, week_start, week_end, gross, admin_charge, tds, net, status, reference, created_at, handled_at',
    )
    .order('week_start', { ascending: false })
    .limit(52)

  if (error) throw error
  return data ?? []
}

/* -------------------------------------------------------------------------- */
/* Member writes                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Spend an E-PIN and join the tree.
 *
 * The single most consequential call in the application: it consumes a PIN,
 * resolves a placement and flips `status` to `active`, all in one transaction.
 * It is never retried automatically — see `RETRYABLE_CODES` in `lib/errors.js`
 * for why — so a failure comes back to the member as a sentence and a button.
 */
export async function activateWithPin(pinId) {
  return rpcRow('activate_member', { p_pin_id: pinId })
}

/**
 * Check a Placement ID against a Sponsor ID, before the form is submitted.
 *
 * `validate_placement` is `SECURITY DEFINER` and granted to `anon`, which is
 * what lets an unauthenticated visitor use it. It returns **one row or none**:
 * an ineligible placement — unknown, outside the sponsor's team, not in the
 * tree — is zero rows rather than an error, so the form cannot tell those apart
 * and neither can anybody probing it.
 *
 * The row carries the member's name and which of their two slots are free, and
 * nothing else. No id, no status, no email.
 *
 * Rate limited server-side on the same sliding window as the sponsor lookup,
 * which is why the form calls this on blur rather than on every keystroke.
 */
export async function validatePlacement(sponsorCode, placementCode) {
  return rpcRow('validate_placement', {
    p_sponsor_code: sponsorCode,
    p_placement_code: placementCode,
  })
}

/** Hand E-PINs to another member by Member ID. All or nothing. */
export async function transferPins(pinIds, recipientCode) {
  return rpcRow('transfer_pins', {
    p_pin_ids: pinIds,
    p_recipient_code: recipientCode,
  })
}

/** Ask an administrator for `count` E-PINs. At most one pending request. */
export async function createPinRequest(count) {
  return rpcRow('create_pin_request', { p_count: count })
}

/**
 * The member-editable half of the profile.
 *
 * The column GRANT on `members` is what makes this safe rather than this list:
 * `authenticated` has UPDATE privilege on these columns and no others, so naming
 * `status` here would be refused by Postgres with 42501 rather than applied. The
 * list exists to keep the UI honest about what it offers, not to enforce it.
 */
export async function updateMyProfile(memberId, patch) {
  const { data, error } = await supabase
    .from('members')
    .update(patch)
    .eq('id', memberId)
    .select(MEMBER_COLUMNS)
    .maybeSingle()

  if (error) throw error
  return data
}

/* -------------------------------------------------------------------------- */
/* Admin reads                                                                */
/* -------------------------------------------------------------------------- */

/**
 * The member list, filtered and paged server-side.
 *
 * `members_select_admin` returns every row to an administrator, so this is a
 * direct select rather than an RPC — Phase 1 ships no `admin_list_members`.
 * Paging is `range()` rather than a fetch-everything-and-slice, because a
 * network that works is a network with more rows than a browser wants.
 */
export async function fetchMembers({ search = '', status = '', page = 0, pageSize = 25 } = {}) {
  let query = supabase
    .from('members')
    .select(
      'id, member_code, full_name, email, mobile, status, kyc_status, leg, activated_at, created_at',
      { count: 'exact' },
    )
    .order('created_at', { ascending: false })

  if (status) query = query.eq('status', status)

  const term = search.trim()
  if (term) {
    // `or` with `ilike` across the three things an administrator actually types
    // into a member search. Commas and parens are the filter language's own
    // syntax, so they are stripped rather than escaped — a search for "a,b"
    // should find nothing, not become two filters.
    const safe = term.replace(/[(),*]/g, '')
    query = query.or(
      `member_code.ilike.%${safe}%,full_name.ilike.%${safe}%,email.ilike.%${safe}%`,
    )
  }

  const from = page * pageSize
  const { data, error, count } = await query.range(from, from + pageSize - 1)

  if (error) throw error
  return { rows: data ?? [], total: count ?? 0 }
}

/**
 * Every member, trimmed to what the network tree needs.
 *
 * `members_select_admin` returns all rows to an administrator, so this is a
 * direct select. The tree is built client-side from `placement_parent_id` (see
 * `buildNetworkTree`); only the columns that shape or label a node are pulled.
 */
export async function fetchNetwork() {
  const { data, error } = await supabase
    .from('members')
    .select('id, member_code, full_name, status, leg, placement_parent_id, sponsor_id, created_at')
    .order('created_at', { ascending: true })

  if (error) throw error
  return data ?? []
}

/** One member, in full, for the admin detail panel. */
export async function fetchMemberById(id) {
  const { data, error } = await supabase
    .from('members')
    .select(MEMBER_COLUMNS)
    .eq('id', id)
    .maybeSingle()

  if (error) throw error
  return data
}

/** Every E-PIN in the system, filtered and paged. */
export async function fetchAllPins({ status = '', search = '', page = 0, pageSize = 25 } = {}) {
  let query = supabase
    .from('epins')
    .select(
      'id, pin_code, status, amount, package, expiry_date, owner_member_id, used_by, batch_id, created_at, used_at',
      { count: 'exact' },
    )
    .order('created_at', { ascending: false })

  if (status) query = query.eq('status', status)

  const term = search.trim().replace(/[(),*]/g, '')
  if (term) query = query.ilike('pin_code', `%${term}%`)

  const from = page * pageSize
  const { data, error, count } = await query.range(from, from + pageSize - 1)

  if (error) throw error
  return { rows: data ?? [], total: count ?? 0 }
}

/** Pending PIN requests first, because those are the ones needing a decision. */
export async function fetchAllPinRequests({ status = '' } = {}) {
  let query = supabase
    .from('pin_requests')
    // Embed the member so the console can show the Member ID (JEE…) and name
    // rather than the raw member_id uuid. The FK pin_requests.member_id ->
    // members.id drives the embed, and `members_select_admin` lets an
    // administrator read the embedded row.
    .select('id, member_id, count, status, created_at, handled_at, member:members(member_code, full_name)')
    .order('created_at', { ascending: false })
    .limit(200)

  if (status) query = query.eq('status', status)

  const { data, error } = await query
  if (error) throw error
  return data ?? []
}

/** The full lifecycle of one E-PIN, as JSON, for the admin trace drawer. */
export async function fetchPinTrace(pinId) {
  const rows = await rpc('admin_pin_trace', { p_pin_id: pinId })
  return rows[0]?.admin_pin_trace ?? rows[0] ?? null
}

/* -------------------------------------------------------------------------- */
/* Admin writes                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Mint E-PINs. `ownerCode` null means they land in Admin Stock rather than in a
 * member's wallet, which is the usual case.
 */
export async function generatePins({ count, amount = 2999, pkg = null, expiry = null, ownerCode = null }) {
  return rpcRow('admin_generate_pins', {
    p_count: count,
    p_amount: amount,
    p_package: pkg,
    p_expiry: expiry,
    p_owner_code: ownerCode,
  })
}

/** Move E-PINs out of Admin Stock into a member's wallet. */
export async function allocatePins({ pinIds = null, batchId = null, ownerCode }) {
  return rpcRow('admin_allocate_pins', {
    p_pin_ids: pinIds,
    p_batch_id: batchId,
    p_owner_code: ownerCode,
  })
}

/** Take an unused E-PIN out of circulation permanently. */
export async function blockPin(pinId) {
  return rpcRow('admin_block_pin', { p_pin_id: pinId })
}

/**
 * Delete E-PINs in bulk. Irreversible.
 *
 * `admin_delete_pins` removes every E-PIN that is not `used` and reports the
 * used ones as `kept_used` rather than failing on them. That asymmetry is the
 * point: a used E-PIN is an active member's proof of payment, referenced by
 * `members.activated_pin` with ON DELETE RESTRICT, so removing one is a member
 * deletion and belongs to `deleteMember` instead.
 *
 * @param {boolean} [onlyAdminStock=false]  Limit to E-PINs nobody owns, leaving
 *        members' wallets alone.
 * @returns {Promise<{deleted: number, kept_used: number}|null>}
 */
export async function deleteAllPins(onlyAdminStock = false) {
  return rpcRow('admin_delete_pins', { p_only_admin_stock: onlyAdminStock })
}

/**
 * Delete a named set of E-PINs — the console's tick-the-rows selection.
 *
 * Partial success by design: a `used` E-PIN in the selection comes back as
 * `kept_used` rather than failing the call, so ticking "select all" deletes
 * everything deletable instead of erroring on the one row that cannot go.
 * `missing` counts ids that no longer exist.
 *
 * @param {string[]} pinIds
 * @returns {Promise<{deleted: number, kept_used: number, missing: number}|null>}
 */
export async function deleteSelectedPins(pinIds) {
  return rpcRow('admin_delete_selected_pins', { p_pin_ids: pinIds })
}

/** Approve or reject a member's PIN request. Approving mints the E-PINs. */
export async function handlePinRequest(requestId, decision) {
  return rpcRow('admin_handle_pin_request', {
    p_request_id: requestId,
    p_decision: decision,
  })
}

/**
 * Activate a member on their behalf.
 *
 * `pinId` null lets the function pick an unused E-PIN — from the member's own
 * wallet first, then Admin Stock, and if both are empty it generates one into
 * Admin Stock and uses that. It never activates without consuming one:
 * `members_require_consumed_pin` would reject the row, which is the invariant
 * that makes "every active member paid" true by construction.
 *
 * Addressed by Member ID rather than by uuid, so the console never has to hold
 * an internal id to do the one thing an administrator asks for by code.
 */
export async function adminActivateMember(memberCode, pinId = null) {
  return rpcRow('admin_activate_member', {
    p_member_code: memberCode,
    p_pin_id: pinId,
  })
}

/** Block or unblock a member. */
export async function adminSetMemberStatus(memberCode, status) {
  return rpcRow('admin_set_member_status', {
    p_member_code: memberCode,
    p_status: status,
  })
}

/* -------------------------------------------------------------------------- */
/* Admin income and payouts (Phase 2a)                                        */
/* -------------------------------------------------------------------------- */

/** The whole plan's state as one row: the Income screen's tiles. */
export async function fetchIncomeSummary() {
  return rpcRow('admin_income_summary')
}

/**
 * Activations whose income the engine failed to credit.
 *
 * Unresolved by default: an unresolved row is a member who is owed money and
 * has not been paid it, which is the only thing on this list worth acting on.
 */
export async function fetchIncomeErrors({ includeResolved = false } = {}) {
  return rpc('admin_list_income_errors', { p_include_resolved: includeResolved })
}

/**
 * Run the income engine again for one member's activation.
 *
 * Safe to press twice: the database refuses a retry when no unresolved error
 * remains (JV411), and skips the engine entirely if a credit for that
 * activation already exists. It raises if the engine fails again, which leaves
 * the error unresolved rather than marking a broken row as fixed.
 */
export async function retryActivationIncome(memberId) {
  return rpcRow('admin_retry_activation_income', { p_member_id: memberId })
}

/**
 * The most recent wallet CREDITS across every member, for the Income screen.
 *
 * A direct select with an embedded member, the same shape `fetchAllPinRequests`
 * uses: `wallet_transactions_select_admin` returns every row to an
 * administrator and the FK `wallet_transactions.member_id -> members.id` drives
 * the embed, so the console shows the Member ID rather than a uuid.
 *
 * Credits only. A debit on this screen is a payout, and payouts have their own
 * page; mixing them here would make "income paid out this week" ambiguous.
 */
export async function fetchRecentIncome({ limit = 50 } = {}) {
  const { data, error } = await supabase
    .from('wallet_transactions')
    .select(
      'id, type, amount, note, income_type, pairs, week_start, created_at, ' +
        'member:members!wallet_transactions_member_id_fkey(member_code, full_name)',
    )
    .eq('type', 'credit')
    .order('created_at', { ascending: false })
    .limit(limit)

  if (error) throw error
  return data ?? []
}

/**
 * What the week's bank run would look like, before anything is written.
 *
 * `weekStart` must be a Monday as `YYYY-MM-DD`; the database refuses anything
 * else with JV400 rather than quietly producing an overlapping window.
 */
export async function fetchPayoutPreview(weekStart) {
  return rpc('admin_payout_preview', { p_week_start: weekStart })
}

/**
 * Create the week's payouts. Writes the payout rows AND the wallet debits.
 *
 * Idempotent at the database — `UNIQUE (member_id, week_start)` plus an
 * advisory lock — so a double click creates nothing the second time. Refused
 * with JV401 while the week is still running.
 */
export async function createPayouts(weekStart) {
  return rpcRow('admin_create_payouts', { p_week_start: weekStart })
}

/** The week's payout rows, or every week's when `weekStart` is null. */
export async function fetchPayouts(weekStart = null) {
  return rpc('admin_list_payouts', { p_week_start: weekStart })
}

/** Record that the bank transfers have been made, against one UTR. */
export async function markPayoutsPaid(ids, reference) {
  return rpcRow('admin_mark_payouts_paid', { p_ids: ids, p_reference: reference })
}

/** Call off a pending payout, crediting the gross back to the member's wallet. */
export async function cancelPayout(id) {
  return rpcRow('admin_cancel_payout', { p_id: id })
}

/* -------------------------------------------------------------------------- */

/**
 * Permanently delete a member and their login.
 *
 * All the real work and every guard is server-side in `admin_delete_member`:
 * it refuses the network root (JV260) and any member who still has people
 * placed under or sponsored by them (JV261), and otherwise removes the member,
 * their E-PINs, requests, wallet and history, and the auth login, in one
 * transaction. Irreversible.
 */
export async function deleteMember(memberCode) {
  return rpcRow('admin_delete_member', { p_member_code: memberCode })
}
