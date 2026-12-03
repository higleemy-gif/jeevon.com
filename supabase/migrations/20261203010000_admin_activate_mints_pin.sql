-- ============================================================================
-- Admin activation mints an E-PIN when there is none to consume
--
-- Before this, `admin_activate_member` with no `p_pin_id` looked in the member's
-- wallet, then in Admin Stock, and raised JV221 when both were empty. On a
-- fresh install Admin Stock IS empty, so the console's "Activate" button failed
-- until somebody went to PIN Stock and generated a batch first. Activating a
-- member who paid outside the system has to be one click.
--
-- WHAT CHANGES: only that last fallback. When the wallet and Admin Stock both
-- come up empty, one E-PIN is generated into Admin Stock through
-- `admin_generate_pins` — the same generator the PIN Stock screen uses, with its
-- collision retry and its `generated` history row naming the acting
-- administrator — and the function then carries on exactly as before: allocate
-- it to the member, then consume it in `activate_member_internal`.
--
-- WHAT DOES NOT CHANGE: every active member still has a consumed E-PIN behind
-- them. `members_require_consumed_pin`, the trace view and the income trigger
-- all see the same shape they always did; the trace simply reads
-- generated → allocated → used, all by the same administrator, in one
-- transaction. If activation then fails for any reason (already active,
-- blocked, no slot), the whole call rolls back and the minted E-PIN with it, so
-- a failed click never leaves a stray PIN in Admin Stock.
--
-- The minted E-PIN copies `amount` and `package` from the most recently
-- generated E-PIN, so it matches whatever the administrator is currently
-- issuing. With no E-PIN in the system at all it takes `admin_generate_pins`'
-- own default.
--
-- An explicit `p_pin_id` is still validated exactly as before and still raises
-- JV221 when it cannot be used. Nothing is minted on that path: an
-- administrator who named a specific E-PIN meant that one.
--
-- The `p_member_code` wrapper delegates to this function, so it picks the
-- change up without being redefined.
-- ============================================================================

create or replace function public.admin_activate_member(
    p_member_id uuid,
    p_pin_id    uuid default null)
  returns table (member_code text, placement_parent_code text, leg text,
                 activated_at timestamptz)
  language plpgsql
  security definer
  set search_path = ''
as $jv_admin_activate_member$
declare
  v_pin_id     uuid;
  v_pin_status text;
  v_pin_owner  uuid;
  v_amount     numeric;
  v_package    text;
  v_batch      uuid;
begin
  if not public.is_admin() then
    raise exception 'administrator privileges are required'
      using errcode = 'JV002',
            hint    = 'You need administrator privileges to do that.';
  end if;

  if not exists (select 1 from public.members m where m.id = p_member_id) then
    raise exception 'no member with id %', p_member_id
      using errcode = 'JV230',
            hint    = 'No member holds that Member ID.';
  end if;

  if p_pin_id is not null then
    select e.status, e.owner_member_id
      into v_pin_status, v_pin_owner
      from public.epins e
     where e.id = p_pin_id;

    if not found
       or v_pin_status <> 'unused'
       or (v_pin_owner is not null and v_pin_owner <> p_member_id) then
      raise exception 'E-PIN % cannot be used to activate this member', p_pin_id
        using errcode = 'JV221',
              detail  = 'status ' || coalesce(v_pin_status, 'no such E-PIN')
                        || ', owner ' || coalesce(v_pin_owner::text, 'Admin Stock'),
              hint    = 'An unused E-PIN is required.';
    end if;

    v_pin_id := p_pin_id;
  else
    -- The member's own wallet first, then Admin Stock.
    select e.id into v_pin_id
      from public.epins e
     where e.owner_member_id = p_member_id
       and e.status = 'unused'
       and (e.expiry_date is null or e.expiry_date >= current_date)
     order by e.created_at, e.id
     limit 1;

    if v_pin_id is null then
      select e.id into v_pin_id
        from public.epins e
       where e.owner_member_id is null
         and e.status = 'unused'
         and (e.expiry_date is null or e.expiry_date >= current_date)
       order by e.created_at, e.id
       limit 1;
    end if;

    -- Neither has one: mint a single E-PIN into Admin Stock and use that.
    if v_pin_id is null then
      select e.amount, e.package
        into v_amount, v_package
        from public.epins e
       order by e.created_at desc, e.id desc
       limit 1;

      if v_amount is null then
        select g.batch_id into v_batch from public.admin_generate_pins(1) g;
      else
        select g.batch_id into v_batch
          from public.admin_generate_pins(1, v_amount, v_package) g;
      end if;

      select e.id into v_pin_id
        from public.epins e
       where e.batch_id = v_batch;

      if v_pin_id is null then
        -- Unreachable: admin_generate_pins either inserts its row or raises.
        raise exception 'could not mint an E-PIN for member %', p_member_id
          using errcode = 'JV221',
                hint    = 'An unused E-PIN is required. None is available in this '
                          || 'member''s wallet or in Admin Stock.';
      end if;
    end if;
  end if;

  -- Allocate out of Admin Stock if that is where it is. One UPDATE, so the
  -- `allocated` history row is written by the trigger with the admin as actor.
  update public.epins e
     set owner_member_id = p_member_id
   where e.id = v_pin_id
     and e.owner_member_id is null
     and e.status = 'unused';

  return query select * from public.activate_member_internal(p_member_id, v_pin_id);
end
$jv_admin_activate_member$;

-- `create or replace` keeps the existing ACL; re-stated so the grant is exactly
-- what Phase 1 set even on a database where it drifted.
revoke execute on function public.admin_activate_member(uuid, uuid)
  from public, anon, authenticated, service_role, supabase_auth_admin;
grant execute on function public.admin_activate_member(uuid, uuid) to authenticated;
