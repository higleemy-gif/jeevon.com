-- ============================================================================
-- Phase 1 addendum — admin_delete_pins
--
-- Bulk removal of E-PINs from the admin console, for clearing test stock.
--
-- WHAT IT WILL NOT DELETE, AND WHY THAT IS NOT NEGOTIABLE.
--
-- A `used` E-PIN is the receipt for an active member's slot. `members.activated_pin`
-- references `epins(id)` ON DELETE RESTRICT, and `members_require_consumed_pin`
-- insists that a member in status `active` or `blocked` with a leg points at an
-- E-PIN that is itself `used` and `used_by` that member. Deleting a used E-PIN
-- would therefore either be refused outright by the foreign key, or — if the FK
-- were dropped the way `admin_delete_member` has to — leave an active member
-- with no proof of payment, breaking the bijection between consumed E-PINs and
-- placed members that the whole scheme rests on.
--
-- So this function deletes every E-PIN whose status is NOT `used` — the unused
-- stock, plus anything blocked or expired — and reports the used ones as kept
-- rather than failing. "Delete all" means "delete all that can be deleted",
-- which is the only version of the operation that leaves the database correct.
-- Clearing a used E-PIN is a member deletion, and `admin_delete_member` is the
-- function for that.
--
-- `p_only_admin_stock` narrows it further to E-PINs nobody owns, so an
-- administrator can clear their own stock without reaching into the wallets of
-- members who are about to activate. Default false, matching "delete all".
--
-- `pin_history.pin_id` is also ON DELETE RESTRICT and `pin_history` is
-- append-only, so the history for the doomed E-PINs is removed first with the
-- guard trigger disabled — permitted because the definer owns the table. DDL is
-- transactional in Postgres, so a failure rolls the trigger state back too.
-- ============================================================================

create or replace function public.admin_delete_pins(
    p_only_admin_stock boolean default false)
  returns table (deleted int, kept_used int)
  language plpgsql
  security definer
  set search_path = ''
as $mlm_admin_delete_pins$
declare
  v_ids     uuid[];
  v_deleted int := 0;
  v_kept    int := 0;
begin
  if not public.is_admin() then
    raise exception 'administrator privileges are required'
      using errcode = 'JV002',
            hint    = 'You need administrator privileges to do that.';
  end if;

  -- Everything that may go: never `used`, and optionally only unowned stock.
  select coalesce(array_agg(e.id), '{}')
    into v_ids
    from public.epins e
   where e.status <> 'used'
     and (not coalesce(p_only_admin_stock, false) or e.owner_member_id is null);

  select count(*)::int into v_kept from public.epins e where e.status = 'used';

  if array_length(v_ids, 1) is null then
    return query select 0, v_kept;
    return;
  end if;

  -- History first: it references epins with RESTRICT and refuses deletes.
  alter table public.pin_history disable trigger pin_history_append_only;
  delete from public.pin_history ph where ph.pin_id = any (v_ids);
  alter table public.pin_history enable trigger pin_history_append_only;

  delete from public.epins e where e.id = any (v_ids);
  get diagnostics v_deleted = row_count;

  return query select v_deleted, v_kept;
end
$mlm_admin_delete_pins$;

revoke execute on function public.admin_delete_pins(boolean)
  from public, anon, authenticated, service_role, supabase_auth_admin;
grant  execute on function public.admin_delete_pins(boolean) to authenticated;
