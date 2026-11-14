-- ============================================================================
-- Phase 1 addendum — admin_delete_selected_pins
--
-- Deletes a named set of E-PINs, for the admin console's tick-the-rows-you-want
-- selection. `admin_delete_pins` (the bulk-by-scope version) stays as it is;
-- this is the by-id sibling.
--
-- SAME REFUSAL AS THE BULK VERSION. A `used` E-PIN is an active member's proof
-- of payment — `members.activated_pin` references it ON DELETE RESTRICT and
-- `members_require_consumed_pin` insists an active member points at a `used`
-- E-PIN that is `used_by` them — so a used id in the selection is reported back
-- as `kept_used` rather than deleted, and rather than failing the whole call.
-- Partial success is the right behaviour here: an administrator who ticked
-- "select all" and sent twenty ids wants the nineteen deletable ones gone, not
-- an error about the twentieth.
--
-- `pin_history.pin_id` is ON DELETE RESTRICT and `pin_history` is append-only,
-- so history for the doomed E-PINs goes first with the guard disabled, which the
-- definer may do as the table's owner. DDL is transactional, so a failure rolls
-- the trigger state back with everything else.
--
-- Ids that do not exist are counted in `missing`, so the console can tell "I
-- deleted fewer than you asked" from "some of those were already gone".
-- ============================================================================

create or replace function public.admin_delete_selected_pins(p_pin_ids uuid[])
  returns table (deleted int, kept_used int, missing int)
  language plpgsql
  security definer
  set search_path = ''
as $mlm_admin_delete_selected_pins$
declare
  v_wanted   uuid[];
  v_target   uuid[];
  v_present  int := 0;
  v_kept     int := 0;
  v_deleted  int := 0;
begin
  if not public.is_admin() then
    raise exception 'administrator privileges are required'
      using errcode = 'JV002',
            hint    = 'You need administrator privileges to do that.';
  end if;

  -- Deduplicated and null-stripped, so a repeated id cannot make the counts lie.
  select coalesce(array_agg(distinct id), '{}')
    into v_wanted
    from unnest(coalesce(p_pin_ids, '{}'::uuid[])) as id
   where id is not null;

  if array_length(v_wanted, 1) is null then
    raise exception 'no E-PINs were selected'
      using errcode = 'JV251',
            hint    = 'Select at least one E-PIN to delete.';
  end if;

  select count(*)::int into v_present
    from public.epins e where e.id = any (v_wanted);

  select count(*)::int into v_kept
    from public.epins e where e.id = any (v_wanted) and e.status = 'used';

  select coalesce(array_agg(e.id), '{}')
    into v_target
    from public.epins e
   where e.id = any (v_wanted)
     and e.status <> 'used';

  if array_length(v_target, 1) is not null then
    alter table public.pin_history disable trigger pin_history_append_only;
    delete from public.pin_history ph where ph.pin_id = any (v_target);
    alter table public.pin_history enable trigger pin_history_append_only;

    delete from public.epins e where e.id = any (v_target);
    get diagnostics v_deleted = row_count;
  end if;

  return query select v_deleted, v_kept, array_length(v_wanted, 1) - v_present;
end
$mlm_admin_delete_selected_pins$;

revoke execute on function public.admin_delete_selected_pins(uuid[])
  from public, anon, authenticated, service_role, supabase_auth_admin;
grant  execute on function public.admin_delete_selected_pins(uuid[]) to authenticated;
