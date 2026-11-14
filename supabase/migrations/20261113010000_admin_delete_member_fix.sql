-- ============================================================================
-- Fix admin_delete_member: do not touch session_replication_role.
--
-- The first version set `session_replication_role = 'replica'` to switch FK and
-- trigger enforcement off. That GUC is SUSET and its permission is checked
-- against the SESSION user, which under PostgREST is `authenticated`, not the
-- function's `postgres` definer — so it failed with 42501 on the live path.
--
-- This version uses only DDL, whose privilege is checked against the DEFINER
-- (postgres, which owns every table here):
--   * the `pin_history` append-only guard is DISABLEd around the history delete;
--   * the circular `members.activated_pin -> epins(id)` FK is DROPped for the
--     duration and re-ADDed, which is what lets the member and the E-PIN they
--     consumed both be deleted (the pair is otherwise mutually ON DELETE
--     RESTRICT).
-- DDL is transactional in Postgres, so any failure rolls the trigger and the
-- constraint back along with everything else.
-- ============================================================================

create or replace function public.admin_delete_member(p_member_code text)
  returns table (member_code text)
  language plpgsql
  security definer
  set search_path = ''
as $mlm_admin_delete_member$
declare
  v_code       text := upper(btrim(coalesce(p_member_code, '')));
  v_id         uuid;
  v_auth       uuid;
  v_sponsor    uuid;
  v_parent     uuid;
  v_dependents int;
begin
  if not public.is_admin() then
    raise exception 'administrator privileges are required'
      using errcode = 'JV002',
            hint    = 'You need administrator privileges to do that.';
  end if;

  select m.id, m.auth_user_id, m.sponsor_id, m.placement_parent_id
    into v_id, v_auth, v_sponsor, v_parent
    from public.members m
   where m.member_code = v_code;

  if not found then
    raise exception 'no member holds Member ID %', v_code
      using errcode = 'JV230',
            hint    = 'No member holds that Member ID.';
  end if;

  if v_sponsor is null and v_parent is null then
    raise exception 'the network root cannot be deleted'
      using errcode = 'JV260',
            hint    = 'The network root cannot be deleted.';
  end if;

  select count(*) into v_dependents
    from public.members m
   where m.placement_parent_id = v_id
      or m.sponsor_id = v_id;

  if v_dependents > 0 then
    raise exception '% still has % dependent member(s)', v_code, v_dependents
      using errcode = 'JV261',
            detail  = v_dependents::text || ' member(s) are placed under or sponsored by ' || v_code,
            hint    = 'This member still has people placed under or referred by them. '
                      || 'Remove or reassign those members first.';
  end if;

  -- History is append-only; disable the guard (table owner can) for this delete.
  alter table public.pin_history disable trigger pin_history_append_only;

  delete from public.pin_history ph
   where ph.from_member = v_id
      or ph.to_member = v_id
      or ph.pin_id in (select e.id from public.epins e
                        where e.owner_member_id = v_id or e.used_by = v_id);

  alter table public.pin_history enable trigger pin_history_append_only;

  delete from public.wallet_transactions w where w.member_id = v_id;
  delete from public.pin_requests r       where r.member_id = v_id;

  -- Break the circular members<->epins RESTRICT pair for the duration.
  alter table public.members drop constraint members_activated_pin_fkey;

  delete from public.epins e   where e.owner_member_id = v_id or e.used_by = v_id;
  delete from public.members m where m.id = v_id;

  alter table public.members
    add constraint members_activated_pin_fkey
    foreign key (activated_pin) references public.epins (id) on delete restrict;

  -- The login, with enforcement on, so GoTrue's and admin_users' cascades run.
  if v_auth is not null then
    delete from auth.users u where u.id = v_auth;
  end if;

  return query select v_code;
end
$mlm_admin_delete_member$;
