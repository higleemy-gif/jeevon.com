-- ============================================================================
-- Phase 1 addendum — identity fixes for phone authentication
--
-- Three corrections to the move from email/password to phone-number OTP, plus
-- one piece of carried-forward behaviour that the live database cannot reach any
-- other way.
--
-- WHY THIS IS A NEW FILE AND NOT AN EDIT TO 20261101000000_mlm_phase_1.sql.
-- The self-hosted production database already has Phase 1 applied. Editing that
-- file changes what a FRESH database gets and nothing else, so a correction
-- written there would be live on `jeevon_test` (which is bootstrapped and
-- migrated from scratch) and absent from production — the worst of the two
-- places to be wrong. Only a new migration reaches a database that has already
-- been migrated.
--
-- Apply it with the project's own runner:
--
--   npm run db:migrate -- supabase/migrations/20261128010000_identity_fixes.sql
--   npm run db:migrate -- supabase/migrations/20261128010000_identity_fixes.sql --dry-run
--
-- Safe to re-run. Every function is `create or replace`; the two privilege
-- statements are a GRANT and a REVOKE, both of which are no-ops when the
-- database is already in the state they describe.
--
-- Nothing here touches placement, spillover, the E-PIN lifecycle, commission, a
-- row-level security policy, or the point in the sign-up flow at which
-- registration happens.
--
-- ----------------------------------------------------------------------------
-- FIX 1 — `email` becomes EDITABLE.
--
--   It was frozen by `members_immutable_columns` with JV117, on the stated
--   grounds that it "is the login identity; it is changed through auth, not
--   here". That was true and is now false. Email is an optional profile field:
--   `register_member` reads it from the registration payload, a registrant may
--   leave it blank, and 20261128000000_phone_auth.sql made the column nullable
--   to allow exactly that. Freezing it meant a member who registered without an
--   email could never add one — a field that is optional at registration and
--   unreachable forever afterwards, which is not "optional", it is "lost".
--
--   Two mechanisms held it shut and both have to open, because either one alone
--   still refuses the write:
--     * the trigger, which raised JV117 (removed below);
--     * the column-level UPDATE grant in block A3, which never included `email`
--       and would have answered 42501 (granted below).
--
--   `members_email_key` is deliberately UNTOUCHED. A member may set, change and
--   clear their own address; they may not take one that another member already
--   holds. Postgres treats nulls as distinct in a unique index, so any number of
--   members may have no email while no two may share one. A collision surfaces
--   as 23505, which is the honest answer — the row that holds it is not one this
--   member is allowed to be told about.
--
-- ----------------------------------------------------------------------------
-- FIX 2 — `mobile` becomes FROZEN.
--
--   The exact mirror of fix 1, for the exact opposite reason. The mobile number
--   is now the login: `auth.users.phone` is what receives the sign-in code, and
--   `members.mobile` is derived from it by `register_member`. A member who
--   edited `members.mobile` would change the number on their member row without
--   changing the number the OTP is sent to, leaving two different answers to
--   "what do I sign in with", one of which is a lie that only shows up the next
--   time they try to get in. It would also let them walk onto a number another
--   member is in the middle of registering.
--
--   Frozen in both layers, and the layers are not redundant — they cover
--   different callers, which is the point block A3 makes at length:
--     * the TRIGGER is the guarantee. It applies to `postgres`, to
--       `service_role`, and to any future `security definer` function that
--       forgets to restrict itself, none of which column grants reach.
--     * the REVOKE is defence in depth. It rejects the statement on its target
--       column list before RLS is even consulted, so a member session gets 42501
--       naming the column regardless of which row it aimed at.
--
--   It takes JV117, the code `email` has just vacated. Reusing it keeps the
--   taxonomy at one code per frozen column with no gaps, and the two meanings
--   cannot be confused because they never coexist: no deployment has a version
--   where JV117 means email AND mobile.
--
-- ----------------------------------------------------------------------------
-- CARRIED FORWARD — `register_member` and `on_auth_user_created`.
--
--   Not a fix, and not optional. These two functions were rewritten for phone
--   authentication IN the Phase 1 file, which means the rewrite reaches a fresh
--   database and does not reach production. Without them here, applying the
--   phone-auth migrations to the live database would produce a schema that
--   expects a phone and a `register_member` that still reads an email: every
--   registration would insert a NULL mobile, violate `members_mobile_format`,
--   and come back from GoTrue as "Database error saving new user".
--
--   The definitions below are spliced verbatim from
--   20261101000000_mlm_phase_1.sql, so the two copies cannot differ by a
--   transcription slip. THIS FILE IS THE LATER ONE AND THEREFORE THE AUTHORITY:
--   if the two ever disagree, the database has what is written here. The Phase 1
--   copy is kept because that file is applied first on a fresh database and must
--   be internally consistent on its own.
--
--   `register_member` is DROPPED before it is created, not merely replaced,
--   because its second parameter is renamed `p_email` -> `p_phone` and
--   `create or replace function` refuses to rename an input parameter. A drop
--   discards the function's privileges along with the function, and on a real
--   Supabase instance `pg_default_acl` then grants EXECUTE to `anon`,
--   `authenticated` and `service_role` on the newly created one — so the
--   block A3 revoke is RE-ISSUED at the end of this file. Leaving it out would
--   quietly make `register_member` callable by any visitor with the anon key,
--   which is the one thing R16.11 exists to prevent.
-- ============================================================================


-- ############################################################################
-- #  FIX 1 + FIX 2 — the frozen-column set                                   #
-- ############################################################################

-- ----------------------------------------------------------------------------
-- members_immutable_columns — BEFORE UPDATE ON public.members (R1.6, R1.7, R16.10)
--
-- Replaced wholesale rather than patched, because a trigger function is one
-- object: there is no way to add or remove a single check. Everything except the
-- always-frozen set is character-for-character what Phase 1 installed, and the
-- long rationale for the status flag and the `is distinct from` comparisons is
-- in that file rather than repeated here.
--
-- WHAT CHANGED, and only this:
--   * the `email` check is GONE          (fix 1)
--   * a `mobile` check is ADDED, on JV117 (fix 2)
--
-- The error taxonomy is therefore:
--
--   JV110  sponsor_id           JV114  activated_pin
--   JV111  placement_parent_id  JV115  member_code
--   JV112  leg                  JV116  auth_user_id
--   JV113  status               JV117  mobile          <- was `email`
--
-- `create or replace` and not drop/create, which matters twice: the
-- `members_immutable_columns` trigger on `public.members` keeps pointing at it
-- with no DDL, and the function's REVOKEd EXECUTE privileges survive, because
-- replacing a function does not reset its ACL the way dropping one does.
-- ----------------------------------------------------------------------------
create or replace function public.members_immutable_columns()
  returns trigger
  language plpgsql
  security definer
  set search_path = ''
as $mlm_members_immutable_columns$
declare
  -- R1.7's definition of "activated", read off the COMMITTED row. OLD and not
  -- NEW: the question is whether this member was already placed before the
  -- statement, so an activation that fills all four columns at once is allowed
  -- through while a later edit of the same columns is not.
  v_was_activated boolean := old.activated_pin is not null
                             or (old.status in ('active', 'blocked') and old.leg is not null);
begin
  -- ── always frozen ────────────────────────────────────────────────────────
  if new.sponsor_id is distinct from old.sponsor_id then
    raise exception 'members.sponsor_id is immutable'
      using errcode = 'JV110',
            column  = 'sponsor_id',
            detail  = 'committed ' || coalesce(old.sponsor_id::text, 'null')
                      || ', attempted ' || coalesce(new.sponsor_id::text, 'null'),
            hint    = 'The sponsor is set once, by register_member, and never changes (R1.6).';
  end if;

  if new.member_code is distinct from old.member_code then
    raise exception 'members.member_code is immutable'
      using errcode = 'JV115',
            column  = 'member_code',
            detail  = 'committed ' || coalesce(old.member_code, 'null')
                      || ', attempted ' || coalesce(new.member_code, 'null'),
            hint    = 'A Member ID is allocated once at registration and is permanent.';
  end if;

  if new.auth_user_id is distinct from old.auth_user_id then
    raise exception 'members.auth_user_id is immutable'
      using errcode = 'JV116',
            column  = 'auth_user_id',
            detail  = 'committed ' || coalesce(old.auth_user_id::text, 'null')
                      || ', attempted ' || coalesce(new.auth_user_id::text, 'null'),
            hint    = 'The link between a member row and its login cannot be repointed.';
  end if;

  -- FIX 2. `mobile` is the login identity: `auth.users.phone` receives the
  -- sign-in code and this column is derived from it. Changing it here would
  -- change what the member row claims their login is without changing the login,
  -- so the two would disagree and the member would find out by being unable to
  -- sign in. A real number change is a change of auth identity — a new OTP
  -- against the new number through GoTrue — not an UPDATE on this table.
  --
  -- The INSERT path is untouched, as with every check in this function: this is
  -- a BEFORE UPDATE trigger, which is exactly why `register_member` can set the
  -- column in the first place.
  if new.mobile is distinct from old.mobile then
    raise exception 'members.mobile is immutable'
      using errcode = 'JV117',
            column  = 'mobile',
            detail  = 'committed ' || coalesce(old.mobile, 'null')
                      || ', attempted ' || coalesce(new.mobile, 'null'),
            hint    = 'The mobile number is the login identity; it is changed through auth, not here.';
  end if;

  -- FIX 1. `email` is NOT checked here, and its absence is the fix rather than
  -- an omission. It is an optional profile field now — nothing authenticates
  -- against it and no message is ever sent to it — so a member may set one they
  -- never gave at registration, correct a typo in one they did, or clear it.
  -- `members_email_key` still refuses an address another member holds.

  -- ── frozen once activated (R1.7) ─────────────────────────────────────────
  if v_was_activated then
    if new.placement_parent_id is distinct from old.placement_parent_id then
      raise exception 'members.placement_parent_id is immutable once activated'
        using errcode = 'JV111',
              column  = 'placement_parent_id',
              detail  = 'committed ' || coalesce(old.placement_parent_id::text, 'null')
                        || ', attempted ' || coalesce(new.placement_parent_id::text, 'null'),
              hint    = 'Placement is decided once, by activate_member, and the tree never moves.';
    end if;

    if new.leg is distinct from old.leg then
      raise exception 'members.leg is immutable once activated'
        using errcode = 'JV112',
              column  = 'leg',
              detail  = 'committed ' || coalesce(old.leg, 'null')
                        || ', attempted ' || coalesce(new.leg, 'null'),
              hint    = 'Placement is decided once, by activate_member, and the tree never moves.';
    end if;

    if new.activated_pin is distinct from old.activated_pin then
      raise exception 'members.activated_pin is immutable once activated'
        using errcode = 'JV114',
              column  = 'activated_pin',
              detail  = 'committed ' || coalesce(old.activated_pin::text, 'null')
                        || ', attempted ' || coalesce(new.activated_pin::text, 'null'),
              hint    = 'An E-PIN is consumed exactly once and the consuming member never changes.';
    end if;
  end if;

  -- ── frozen except under the transaction-local flag (R16.10) ──────────────
  if new.status is distinct from old.status
     and coalesce(pg_catalog.current_setting('jeevon.status_write', true), '') <> 'on' then
    raise exception 'members.status may only be changed by a sanctioned status writer'
      using errcode = 'JV113',
            column  = 'status',
            detail  = 'committed ' || coalesce(old.status, 'null')
                      || ', attempted ' || coalesce(new.status, 'null'),
            hint    = 'Only register_member, activate_member and admin_set_member_status may '
                      || 'change status, and they announce it with '
                      || 'set_config(''jeevon.status_write'', ''on'', true).';
  end if;

  return new;
end
$mlm_members_immutable_columns$;


-- ----------------------------------------------------------------------------
-- The column-level UPDATE privileges, amended.
--
-- Two statements rather than a re-issued `grant update (...)` of the whole list,
-- because a GRANT adds and never removes: re-granting the amended list would
-- leave the old `mobile` privilege exactly where it was. The REVOKE is the only
-- thing that takes it away.
--
-- The resulting member-writable set is the registration form's optional profile
-- fields plus `email`, and nothing that carries authority or identity:
--
--   writable  full_name, father_name, mother_name, gender, dob, marital_status,
--             EMAIL, address, city, state, pincode, pan, occupation, bank_name,
--             bank_account, bank_ifsc, nominee_name, nominee_relation,
--             nominee_dob
--   refused   member_code, auth_user_id, MOBILE, sponsor_id, intended_leg,
--             placement_parent_id, leg, status, activated_pin, activated_at,
--             kyc_status, created_at, id
--
-- `intended_leg` is on the refused side and always was: it is the input
-- `resolve_placement` reads, so a member who could edit it after activation
-- could describe a placement they did not get.
-- ----------------------------------------------------------------------------

-- FIX 1: a member may now maintain their own optional email address.
grant update (email) on public.members to authenticated;

-- FIX 2: and may no longer touch the number they sign in with.
revoke update (mobile) on public.members from authenticated;


-- ############################################################################
-- #  CARRIED FORWARD — the phone-auth registration path                      #
-- #                                                                          #
-- #  Spliced verbatim from 20261101000000_mlm_phase_1.sql. See the header.    #
-- ############################################################################

drop function if exists public.register_member(uuid, text, jsonb);

create or replace function public.register_member(
    p_auth_user_id uuid,
    p_phone        text,
    p_payload      jsonb)
  returns table (member_code text, sponsor_code text, intended_leg text)
  language plpgsql
  security definer
  set search_path = ''
as $mlm_register_member$
declare
  v_sponsor_code   text;
  v_sponsor_id     uuid;
  v_sponsor_ok     boolean;
  v_leg            text;
  v_mobile         text;
  v_email          text;
  v_code           text;
  v_max            text;
  v_next           int;
  v_constraint     text;
begin
  -- ── 1. the sponsor (R16.1, JV100) ────────────────────────────────────────
  v_sponsor_code := upper(nullif(btrim(p_payload ->> 'sponsor_code'), ''));

  if v_sponsor_code is null then
    raise exception 'registration payload carries no sponsor_code'
      using errcode = 'JV100',
            column  = 'sponsor_id',
            hint    = 'That Sponsor ID is not a valid active sponsor.';
  end if;

  select m.id, public.sponsor_is_eligible(m.status, m.sponsor_id)
    into v_sponsor_id, v_sponsor_ok
    from public.members m
   where m.member_code = v_sponsor_code;

  if not found then
    raise exception 'no member holds Sponsor ID %', v_sponsor_code
      using errcode = 'JV100',
            column  = 'sponsor_id',
            hint    = 'That Sponsor ID is not a valid active sponsor.';
  end if;

  if not v_sponsor_ok then
    raise exception 'sponsor % is not an active member', v_sponsor_code
      using errcode = 'JV100',
            column  = 'sponsor_id',
            detail  = 'only an active member, or the seeded network root, may sponsor',
            hint    = 'That Sponsor ID is not a valid active sponsor.';
  end if;

  -- ── 2. the intended leg (R16.1, JV101) ───────────────────────────────────
  -- A PREFERENCE, not a placement. `resolve_placement` reads it at activation
  -- and may seat the member much deeper in that same leg.
  v_leg := lower(nullif(btrim(p_payload ->> 'intended_leg'), ''));

  if v_leg is null or v_leg not in ('left', 'right') then
    raise exception 'intended_leg must be left or right, got %',
                    coalesce(quote_literal(p_payload ->> 'intended_leg'), 'null')
      using errcode = 'JV101',
            column  = 'intended_leg',
            hint    = 'Please choose Left or Right.';
  end if;

  -- ── 3a. the mobile number: the login identity (R16.3, JV102) ─────────────
  -- From the AUTH USER, never from the payload: GoTrue owns the login identity,
  -- and a payload key named `mobile` is one of the keys this function ignores.
  -- `p_phone` arrives as E.164 (`+919876543210`), and `members_mobile_format`
  -- wants digits only, so every non-digit comes out — which is the same
  -- transformation the old payload path applied, one source earlier.
  v_mobile := regexp_replace(coalesce(p_phone, ''), '[^0-9]', '', 'g');

  -- A pre-check, so a second registration on the same number gets JV102 and its
  -- own sentence rather than a bare 23505 from `members_mobile_unique`. The
  -- index is still the mechanism: under READ COMMITTED two concurrent inserts
  -- both pass this SELECT, and the handler below catches the loser.
  if exists (select 1 from public.members m where m.mobile = v_mobile) then
    raise exception 'mobile % is already held by a member row', v_mobile
      using errcode = 'JV102',
            column  = 'mobile',
            hint    = 'That mobile number is already registered.';
  end if;

  -- ── 3b. the email: optional, and not an identity (R16.3, JV102) ──────────
  -- From the PAYLOAD, because email is now an ordinary profile field the
  -- registration form collects and nothing authenticates against. `nullif` is
  -- what makes it optional: a blank field becomes NULL, and a NULL skips the
  -- duplicate check entirely because `members_email_key` does not constrain
  -- nulls and there is nothing to collide with.
  v_email := lower(nullif(btrim(p_payload ->> 'email'), ''));

  if v_email is not null
     and exists (select 1 from public.members m where m.email = v_email) then
    raise exception 'email % is already held by a member row', v_email
      using errcode = 'JV102',
            column  = 'email',
            hint    = 'That email address is already registered.';
  end if;

  -- ── 4. the serialisation point (R16.2, R16.5, Decision 3) ────────────────
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('jeevon.member_code'));

  -- ── 5. allocate a code and insert, with a bounded retry ──────────────────
  for v_attempt in 1 .. 5 loop
    select max(m.member_code) into v_max from public.members m;
    v_next := coalesce(substr(v_max, 4)::int, 100000) + 1;
    v_code := 'JEE' || lpad(v_next::text, 6, '0');

    begin
      insert into public.members (
          member_code, auth_user_id, full_name, mobile, email,
          sponsor_id, intended_leg, status,
          father_name, mother_name, gender, dob, marital_status,
          address, city, state, pincode, pan, occupation,
          bank_name, bank_account, bank_ifsc,
          nominee_name, nominee_relation, nominee_dob)
      values (
          v_code,
          p_auth_user_id,
          nullif(btrim(p_payload ->> 'full_name'), ''),
          v_mobile,
          v_email,
          v_sponsor_id,
          v_leg,
          'inactive',
          nullif(btrim(p_payload ->> 'father_name'), ''),
          nullif(btrim(p_payload ->> 'mother_name'), ''),
          lower(nullif(btrim(p_payload ->> 'gender'), '')),
          nullif(btrim(p_payload ->> 'dob'), '')::date,
          lower(nullif(btrim(p_payload ->> 'marital_status'), '')),
          nullif(btrim(p_payload ->> 'address'), ''),
          nullif(btrim(p_payload ->> 'city'), ''),
          nullif(btrim(p_payload ->> 'state'), ''),
          nullif(btrim(p_payload ->> 'pincode'), ''),
          upper(nullif(btrim(p_payload ->> 'pan'), '')),
          nullif(btrim(p_payload ->> 'occupation'), ''),
          nullif(btrim(p_payload ->> 'bank_name'), ''),
          nullif(btrim(p_payload ->> 'bank_account'), ''),
          upper(nullif(btrim(p_payload ->> 'bank_ifsc'), '')),
          nullif(btrim(p_payload ->> 'nominee_name'), ''),
          nullif(btrim(p_payload ->> 'nominee_relation'), ''),
          nullif(btrim(p_payload ->> 'nominee_dob'), '')::date);

      return query select v_code, v_sponsor_code, v_leg;
      return;

    exception
      when unique_violation then
        get stacked diagnostics v_constraint = constraint_name;

        if v_constraint = 'members_mobile_unique' then
          -- The losing side of two concurrent registrations on one number. The
          -- pre-check in 3a cannot see the other transaction's uncommitted row,
          -- so this arm is the only place that failure becomes JV102 instead of
          -- a bare 23505.
          raise exception 'mobile % is already held by a member row', v_mobile
            using errcode = 'JV102',
                  column  = 'mobile',
                  hint    = 'That mobile number is already registered.';
        elsif v_constraint = 'members_email_key' then
          raise exception 'email % is already held by a member row', v_email
            using errcode = 'JV102',
                  column  = 'email',
                  hint    = 'That email address is already registered.';
        elsif v_constraint is distinct from 'members_member_code_key' then
          -- `members_auth_user_id_key`, or anything added later. Laundering it
          -- into JV104 would say "try again" about something retrying cannot fix.
          raise;
        end if;
        -- A member_code collision: fall out of the handler and recompute.
    end;
  end loop;

  raise exception 'could not allocate a Member ID after 5 attempts'
    using errcode = 'JV104',
          column  = 'member_code',
          detail  = 'the last code attempted was ' || coalesce(v_code, 'none'),
          hint    = 'We could not issue a Member ID just now. Please try again.';
end
$mlm_register_member$;


create or replace function public.on_auth_user_created()
  returns trigger
  language plpgsql
  security definer
  set search_path = ''
as $mlm_on_auth_user_created$
begin
  if coalesce(btrim(new.raw_user_meta_data ->> 'sponsor_code'), '') = '' then
    return new;
  end if;

  -- `new.phone`, not `new.email`: the mobile number is the login identity and
  -- the only identity GoTrue authenticated. On a phone sign-up `new.email` is
  -- null, so passing it would hand `register_member` nothing to derive a mobile
  -- from and the insert would die on `members_mobile_format`.
  perform public.register_member(
            new.id,
            new.phone,
            coalesce(new.raw_user_meta_data, '{}'::jsonb));

  return new;
end
$mlm_on_auth_user_created$;


-- ----------------------------------------------------------------------------
-- R16.11, re-asserted.
--
-- `register_member` was dropped and recreated above, which discarded the
-- privileges Phase 1 set on it. On a real Supabase instance the replacement is
-- created WITH EXECUTE granted to `anon`, `authenticated` and `service_role`,
-- because `pg_default_acl` carries
--
--   alter default privileges in schema public grant execute on functions
--     to anon, authenticated, service_role
--
-- and those are per-role grants written into `proacl` at CREATE time. Revoking
-- the `PUBLIC` pseudo-role does not touch them, which is why every role is named.
--
-- Without this, a visitor holding only the public anon key could call
-- `register_member` directly and pass any `p_auth_user_id` they liked. The only
-- intended caller is `on_auth_user_created`, which is `security definer` and so
-- needs no grant of its own.
--
-- `on_auth_user_created` is `create or replace`d rather than dropped, so its own
-- revoke survives; it is repeated here anyway, because a revoke is idempotent
-- and "the privileges are correct after this file" is worth being able to read
-- in one place.
-- ----------------------------------------------------------------------------
revoke execute on function public.register_member(uuid, text, jsonb)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.on_auth_user_created()
  from public, anon, authenticated, service_role, supabase_auth_admin;


-- ----------------------------------------------------------------------------
-- Documentation, so the next reader of the table sees the current rules.
-- ----------------------------------------------------------------------------
comment on column public.members.mobile is
  'The login identity. Digits only, derived from auth.users.phone by register_member. Unique (members_mobile_unique) and IMMUTABLE after insert (JV117).';

comment on column public.members.email is
  'Optional profile field. NEVER used for login or OTP. Member-editable, and unique when present (members_email_key).';
