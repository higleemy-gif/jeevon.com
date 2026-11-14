-- ============================================================================
-- Phase 1 addendum — admin_delete_member
--
-- A hard delete of one member and their login, for the admin console. This did
-- not exist in the original Phase 1 surface: the design never removed a member,
-- only blocked them. An administrator now needs to clear test accounts and
-- genuine withdrawals, so this adds the one function that does it, with the
-- guards that keep it from corrupting the tree.
--
-- WHAT IT REFUSES
--   * the seeded network root (no sponsor, no placement parent) — deleting it
--     would strand the whole tree.                                      JV260
--   * any member who still has someone placed under them OR whom they
--     sponsored — every members FK is ON DELETE RESTRICT, so a hard delete
--     would orphan those rows. The downline must be dealt with first.   JV261
--
-- THE CIRCULAR REFERENCE. `members.activated_pin -> epins(id)` and
-- `epins.used_by -> members(id)` are both ON DELETE RESTRICT, so neither an
-- active member nor the E-PIN they consumed can be deleted before the other
-- while foreign keys are enforced. `members_active_shape` (a CHECK) and
-- `members_immutable_columns` (a trigger) also forbid nulling `activated_pin`
-- to break it. The tool for exactly this is `session_replication_role`:
-- 'replica' turns off FK triggers AND user triggers (including the
-- `pin_history` append-only guard) for the application-data deletes, which are
-- issued as a COMPLETE set so nothing is left dangling. The login is then
-- deleted back in 'origin' mode so GoTrue's own ON DELETE CASCADEs (identities,
-- sessions) and `admin_users`' cascade run normally.
--
-- SECURITY DEFINER, owned by `postgres`: it owns every table here, can set
-- `session_replication_role`, and can delete from `auth.users`. The `is_admin()`
-- gate is the authorisation; `authenticated` is granted EXECUTE and the gate
-- turns a non-admin caller away with JV002.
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

  -- The seeded network root anchors the tree; it has no sponsor and no parent.
  if v_sponsor is null and v_parent is null then
    raise exception 'the network root cannot be deleted'
      using errcode = 'JV260',
            hint    = 'The network root cannot be deleted.';
  end if;

  -- Anyone placed under this member, or sponsored by them, would be orphaned.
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

  -- ── application data: enforcement OFF (breaks the circular FK and the
  --    append-only history guard); a COMPLETE set, so nothing dangles ──────────
  set local session_replication_role = 'replica';

  delete from public.pin_history ph
   where ph.from_member = v_id
      or ph.to_member = v_id
      or ph.pin_id in (select e.id from public.epins e
                        where e.owner_member_id = v_id or e.used_by = v_id);

  delete from public.wallet_transactions w where w.member_id = v_id;
  delete from public.pin_requests r       where r.member_id = v_id;
  delete from public.members m             where m.id = v_id;
  delete from public.epins e               where e.owner_member_id = v_id or e.used_by = v_id;

  set local session_replication_role = 'origin';

  -- ── the login: enforcement ON, so GoTrue's cascades (identities, sessions)
  --    and the admin_users cascade run as designed ─────────────────────────────
  if v_auth is not null then
    delete from auth.users u where u.id = v_auth;
  end if;

  return query select v_code;
end
$mlm_admin_delete_member$;

revoke execute on function public.admin_delete_member(text)
  from public, anon, authenticated, service_role, supabase_auth_admin;
grant  execute on function public.admin_delete_member(text) to authenticated;
