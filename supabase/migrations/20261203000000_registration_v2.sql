-- ############################################################################
-- #                                                                          #
-- #  REGISTRATION v2 — Sponsor ID + Placement ID + Position                  #
-- #                                                                          #
-- #    Chosen placement, the declarations, one ID per PAN, and the            #
-- #    server-side Member-ID sign-in lookup.                                  #
-- #                                                                          #
-- #    NO PHONE OTP. Nothing in this file touches phone authentication.       #
-- #                                                                          #
-- ############################################################################
--
-- WHAT THIS IS, AND WHAT IT DELIBERATELY IS NOT.
--
-- The registration form grew three things: a PLACEMENT ID (the immediate upline
-- the applicant wants to sit under, optional, defaulting to the sponsor), a
-- POSITION under that placement member, and two required DECLARATIONS. This
-- migration is the database half of that, and nothing else.
--
-- It is NOT a port of `phone-auth`. That branch carries the same placement work
-- entangled with a phone-OTP rework, and the entanglement is not cosmetic:
--
--   * `20261128000000_phone_auth.sql` makes `members.email` NULLABLE and adds
--     `members_mobile_unique`, because there the mobile number IS the login.
--   * `20261128010000_identity_fixes.sql` renames `register_member`'s second
--     parameter from `p_email` to `p_phone`, moves the email into the payload as
--     an optional profile field, and REPOINTS `JV117` from `email` to `mobile`
--     inside `members_immutable_columns`.
--
-- Phone OTP is on hold, so none of that is here. Email + password stays the
-- login, `members.email` stays `not null`, `JV117` stays email's, and
-- `register_member` keeps main's `p_email` parameter. The placement work was
-- lifted out of those function bodies and re-based onto the bodies that are
-- actually deployed.
--
-- ---------------------------------------------------------------------------
-- THE PLACEMENT RULE, STATED ONCE
--
-- A placement may be the SPONSOR THEMSELF or anybody INSIDE THE SPONSOR'S
-- DOWNLINE, and must be in the tree. That is one predicate,
-- `placement_is_eligible`, used by both the form's pre-check
-- (`validate_placement`, callable by an anonymous visitor) and the authority
-- (`register_member`). They must agree, and a duplicated two-line rule is
-- exactly the kind of thing that drifts apart.
--
-- At ACTIVATION the stored placement is resolved: the named slot if it is free,
-- otherwise the next free slot straight down the chosen side. That is one line
-- of difference from the walk already in production —
-- `coalesce(p_placement_id, p_sponsor_id)` as the starting node — so a member
-- who named nobody is placed by exactly the algorithm that was in force when
-- they registered.
--
-- ---------------------------------------------------------------------------
-- WHY `register_member` IS DROPPED AND RECREATED RATHER THAN REPLACED
--
-- `create or replace function` cannot rename an input parameter, and the
-- `jeevon_test` database currently carries the phone-auth signature
-- `register_member(p_auth_user_id uuid, p_phone text, p_payload jsonb)`. A plain
-- replace there fails with "cannot change name of input parameter"; production
-- has `p_email` and would have been fine. Dropping first makes this file apply
-- to both, which is what lets it be tested at all.
--
-- THE PRICE, and it is a real one: dropping a function discards its ACL, and on
-- Supabase `pg_default_acl` then grants EXECUTE on the recreated function to
-- `anon`, `authenticated` and `service_role`. `register_member` takes the auth
-- user id as an argument, so a client that could call it could register a member
-- row against somebody else's login. Block 8 therefore re-issues the Phase 1
-- revoke BY ROLE NAME, and `tests/db/placement.test.js` asserts it. Replacing a
-- function keeps its ACL; dropping one does not, and that asymmetry is the whole
-- reason the revoke is repeated here.
--
-- ---------------------------------------------------------------------------
-- ERROR CODES ADDED HERE
--
--   JV103  that Placement ID is not in your sponsor's team
--   JV105  that PAN is already registered to a member (one ID per PAN)
--   JV118  the placement is frozen once the member has been placed
--
-- JV103 is raised inside the `auth.users` trigger, so GoTrue wraps it in its own
-- 500 and it does NOT reach the browser with its own code. It exists for the
-- Postgres log and the SQL tests; the user-facing half of the rule is
-- `validate_placement`, which the form calls before it submits.
-- ============================================================================


-- ############################################################################
-- #  BLOCK 1 — columns, constraints, indexes                                 #
-- ############################################################################

-- ----------------------------------------------------------------------------
-- members.intended_placement_id — the upline the applicant ASKED for
--
-- A REQUEST, not a placement, exactly as `intended_leg` is. It is recorded at
-- registration and consumed once, by `activate_member_internal`, which turns it
-- into the real `placement_parent_id` / `leg` pair. Null means "no preference",
-- which the walk reads as "start at the sponsor" — so every member who
-- registered before this migration is placed by the algorithm that was in force
-- when they registered, with no back-fill and no special case.
--
-- ON DELETE RESTRICT rather than SET NULL, and the reason is the freeze below.
-- SET NULL would perform an UPDATE on the referencing row, which fires
-- `members_immutable_columns`, which raises JV118 for an activated member — so
-- the delete would fail anyway, just with a confusing error. RESTRICT fails
-- honestly, and `admin_delete_member` is taught about it in block 6 so an
-- administrator gets JV261 instead of a raw foreign-key violation.
-- ----------------------------------------------------------------------------
alter table public.members
  add column if not exists intended_placement_id uuid;

do $jv_reg2_placement_fk$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'members_intended_placement_id_fkey'
       and conrelid = 'public.members'::regclass
  ) then
    alter table public.members
      add constraint members_intended_placement_id_fkey
      foreign key (intended_placement_id)
      references public.members (id) on delete restrict;
  end if;
end
$jv_reg2_placement_fk$;

do $jv_reg2_placement_self$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'members_intended_placement_not_self'
       and conrelid = 'public.members'::regclass
  ) then
    alter table public.members
      add constraint members_intended_placement_not_self
      check (intended_placement_id is null or intended_placement_id <> id);
  end if;
end
$jv_reg2_placement_self$;


-- ----------------------------------------------------------------------------
-- The declarations
--
-- Two required checkboxes on the form: the Distributor Agreement / Terms /
-- Business Plan, and "I am not already registered under another sponsor, and I
-- hold one ID per PAN".
--
-- EVIDENCE, NOT A GATE. Both columns are nullable, deliberately: every member
-- row that predates this migration has no answer to record, and a NOT NULL
-- would refuse all of them. A payload that says nothing leaves them null rather
-- than claiming an acceptance that never happened. The requirement is enforced
-- where it can be enforced honestly — in the form, which will not submit without
-- both ticked.
--
-- `declarations_accepted_at` is stamped server-side with `now()`, never from the
-- payload, so the timestamp is the moment the row was written and not whatever a
-- caller felt like sending.
-- ----------------------------------------------------------------------------
alter table public.members
  add column if not exists declarations_accepted_at timestamptz;

alter table public.members
  add column if not exists terms_version text;


-- `bank_account_holder` is NOT added here: `20261202000000_wallet_income.sql`
-- already added it and already granted it to `authenticated`. Stated rather
-- than silently omitted, because the phone-auth migration this work came from
-- does add it, and its absence here is a decision rather than an oversight.


-- ----------------------------------------------------------------------------
-- Indexes
--
-- `members_pan_unique` is the "one ID per PAN" half of the second declaration,
-- made structural. PARTIAL on `pan is not null`, because PAN is optional and a
-- plain unique index would allow exactly one member with no PAN at all.
--
-- Not an expression index on `upper(pan)`: `members_pan_format` already
-- constrains PAN to `^[A-Z]{5}[0-9]{4}[A-Z]$`, so the stored value is upper case
-- by construction and a functional index would be belt on belt.
-- ----------------------------------------------------------------------------
create index if not exists members_intended_placement_idx
  on public.members (intended_placement_id);

create unique index if not exists members_pan_unique
  on public.members (pan)
  where pan is not null;


-- ############################################################################
-- #  BLOCK 2 — the placement rule and the walk                               #
-- ############################################################################

-- ----------------------------------------------------------------------------
-- placement_is_eligible(p_placement_id, p_sponsor_id) -> boolean
--
-- THE confinement rule, in one place: a placement must be the sponsor themself
-- or inside the sponsor's downline, and must be in the tree.
--
-- Two subtleties worth keeping:
--
-- `is_in_subtree(node, ancestor)` returns true when the cursor EQUALS the
-- ancestor on its first iteration, so "the sponsor themself" needs no separate
-- arm — naming your own sponsor as the placement is just the degenerate case of
-- being inside their subtree.
--
-- The in-the-tree test is `sponsor_is_eligible(status, sponsor_id)` and not
-- `status = 'active'`, specifically so the seeded network root can be named. The
-- root is permanently `inactive` by construction (`members_active_shape` makes
-- "active with no placement parent" unreachable), so an `active` test would
-- refuse it — while leaving the field BLANK, which defaults to the sponsor,
-- would be accepted. Refusing the explicit spelling of the thing the default
-- does is the kind of inconsistency that reads as a bug.
--
-- A NULL argument answers FALSE rather than raising, because the callers mean
-- different things by it: `register_member` treats a null placement as "default
-- to the sponsor" and never asks, and a blank field must not look like a
-- rejected one.
-- ----------------------------------------------------------------------------
create or replace function public.placement_is_eligible(
    p_placement_id uuid,
    p_sponsor_id   uuid)
  returns boolean
  language plpgsql
  stable
  security definer
  set search_path = ''
as $jv_placement_is_eligible$
declare
  v_status     text;
  v_sponsor_of uuid;
begin
  if p_placement_id is null or p_sponsor_id is null then
    return false;
  end if;

  select m.status, m.sponsor_id
    into v_status, v_sponsor_of
    from public.members m
   where m.id = p_placement_id;

  if not found then
    return false;
  end if;

  -- In the tree, or the seeded root.
  if not public.sponsor_is_eligible(v_status, v_sponsor_of) then
    return false;
  end if;

  -- The sponsor themself, or beneath them.
  return public.is_in_subtree(p_placement_id, p_sponsor_id);
end
$jv_placement_is_eligible$;


-- ----------------------------------------------------------------------------
-- validate_placement(p_sponsor_code, p_placement_code)
--     -> (member_code, full_name, left_free, right_free)
--
-- The form's pre-check, callable by an anonymous visitor, so the Placement ID
-- field can show the member's name and whether each side is free BEFORE the
-- applicant submits.
--
-- FOUR COLUMNS, NEVER THE `id`, never the status, never the email. The same
-- discipline as `validate_sponsor`: a stranger typing Member IDs into this form
-- learns a name and two booleans, which is what they need to confirm they are
-- joining where they think, and nothing else.
--
-- RATE LIMITED BEFORE THE LOOKUP, so a throttled caller learns nothing at all —
-- not even whether the ID exists. It reuses `enforce_lookup_rate_limit`, the
-- same sliding window `validate_sponsor` and `lookup_member` use, because this
-- is the same kind of question and deserves the same budget.
--
-- ZERO ROWS IS THE ONLY REFUSAL, and it covers unknown sponsor, unknown
-- placement, a placement outside the sponsor's team, and an ineligible placement
-- INDISTINGUISHABLY. Telling them apart would turn this into an oracle for the
-- shape of somebody else's downline.
--
-- `left_free` / `right_free` count ANY child row regardless of status, which is
-- deliberately stricter than the walk's active-only occupancy. A blocked
-- occupant still holds that slot (R1.3), so reporting it free would promise a
-- placement that `members_slot_unique` is about to refuse.
-- ----------------------------------------------------------------------------
create or replace function public.validate_placement(
    p_sponsor_code   text,
    p_placement_code text)
  returns table (member_code text, full_name text, left_free boolean, right_free boolean)
  language plpgsql
  security definer
  set search_path = ''
as $jv_validate_placement$
declare
  v_sponsor_id   uuid;
  v_placement_id uuid;
begin
  perform public.enforce_lookup_rate_limit();

  select m.id into v_sponsor_id
    from public.members m
   where m.member_code = upper(btrim(coalesce(p_sponsor_code, '')));

  if not found then
    return;
  end if;

  select m.id into v_placement_id
    from public.members m
   where m.member_code = upper(btrim(coalesce(p_placement_code, '')));

  if not found then
    return;
  end if;

  if not public.placement_is_eligible(v_placement_id, v_sponsor_id) then
    return;
  end if;

  return query
    select m.member_code,
           m.full_name,
           not exists (select 1
                         from public.members c
                        where c.placement_parent_id = m.id
                          and c.leg = 'left'),
           not exists (select 1
                         from public.members c
                        where c.placement_parent_id = m.id
                          and c.leg = 'right')
      from public.members m
     where m.id = v_placement_id;
end
$jv_validate_placement$;


-- ----------------------------------------------------------------------------
-- resolve_placement(p_sponsor_id, p_leg, p_placement_id) — the walk
--
-- "The exact slot if it is free, otherwise the next free spot straight down the
-- same side." All three cases fall out of ONE line:
--
--     v_node := coalesce(p_placement_id, p_sponsor_id);
--
--   named slot free      -> the first iteration finds no child and returns it
--   named slot taken     -> the loop descends that same side to the first gap
--   no placement named   -> starts at the sponsor, i.e. unchanged behaviour
--
-- NO CONFINEMENT CHECK HERE, on purpose. `register_member` is where a placement
-- is accepted or refused. Re-checking at activation would let a member whose
-- placement was perfectly valid when they registered be refused activation
-- months later because the tree moved underneath them — punishing them for
-- somebody else's growth.
--
-- Every column reference is alias-qualified (`m.leg`, never bare `leg`) because
-- the OUT parameter is also named `leg`, and plpgsql would either resolve the
-- bare name to the parameter or refuse the query as ambiguous.
-- ----------------------------------------------------------------------------
create or replace function public.resolve_placement(
    p_sponsor_id   uuid,
    p_leg          text,
    p_placement_id uuid)
  returns table (parent_id uuid, leg text)
  language plpgsql
  stable
  security definer
  set search_path = ''
as $jv_resolve_placement_3$
declare
  c_max_hops constant int := 10000;
  v_node  uuid;
  v_child uuid;
begin
  if p_leg is null or p_leg not in ('left', 'right') then
    raise exception 'placement leg must be left or right, got %',
                    coalesce(quote_literal(p_leg), 'null')
      using errcode = 'JV300',
            column  = 'leg',
            hint    = 'Please choose Left or Right.';
  end if;

  if p_sponsor_id is null then
    raise exception 'cannot resolve a placement without a sponsor'
      using errcode = 'JV301',
            column  = 'sponsor_id',
            hint    = 'This account has no sponsor, so a placement cannot be resolved.';
  end if;

  v_node := coalesce(p_placement_id, p_sponsor_id);

  for i in 1 .. c_max_hops loop
    select m.id
      into v_child
      from public.members m
     where m.placement_parent_id = v_node
       and m.leg = p_leg
       and m.status = 'active';

    if not found then
      return query select v_node, p_leg;
      return;
    end if;

    v_node := v_child;
  end loop;

  raise exception 'placement walk in the % leg below % exceeded % hops',
                  p_leg, v_node, c_max_hops
    using errcode = 'JV310',
          detail  = 'the walk visited ' || c_max_hops::text
                    || ' active occupants without finding a vacancy',
          hint    = 'We could not resolve a placement in this leg.';
end
$jv_resolve_placement_3$;


-- ----------------------------------------------------------------------------
-- resolve_placement(p_sponsor_id, p_leg) — now a wrapper
--
-- Kept as its own function rather than folded into the three-argument version
-- with a default, for two reasons. A default would make `resolve_placement(a, b)`
-- ambiguous between the two candidates and Postgres would refuse the call
-- outright. And this overload is granted to `authenticated` and called by the
-- tree view's vacant-slot preview, so dropping it would discard that grant — and
-- on Supabase a recreated function comes back granted to `anon` as well, via
-- `pg_default_acl`.
-- ----------------------------------------------------------------------------
create or replace function public.resolve_placement(p_sponsor_id uuid, p_leg text)
  returns table (parent_id uuid, leg text)
  language plpgsql
  stable
  security definer
  set search_path = ''
as $jv_resolve_placement_2$
begin
  return query
    select r.parent_id, r.leg
      from public.resolve_placement(p_sponsor_id, p_leg, null::uuid) r;
end
$jv_resolve_placement_2$;


-- ############################################################################
-- #  BLOCK 3 — activation consumes the stored placement                      #
-- ############################################################################
--
-- Main's Phase 1 body, re-stated with exactly three changes, all of them about
-- carrying `intended_placement_id` into the walk:
--
--   1. `v_intended_placement uuid;` in the DECLARE
--   2. step 1's SELECT reads `m.intended_placement_id`
--   3. step 4 calls the THREE-argument `resolve_placement`
--
-- Everything else — the single-statement conditional UPDATE on `epins` as the
-- serialisation point, the zero-row diagnosis in the order JV213 → JV212 →
-- JV210 → JV211, the `members_slot_unique` retry loop, JV311, the
-- `jeevon.status_write` flag — is byte-identical to what is deployed, and is
-- repeated here only because a function body cannot be patched in place.
--
-- The E-PIN half is untouched, which is the point: activation behaves exactly as
-- it does today, it just starts the walk somewhere else.
-- ############################################################################

create or replace function public.activate_member_internal(
    p_member_id uuid,
    p_pin_id    uuid)
  returns table (member_code text, placement_parent_code text, leg text,
                 activated_at timestamptz)
  language plpgsql
  security definer
  set search_path = ''
as $jv_activate_member_internal$
declare
  v_member_code        text;
  v_status             text;
  v_sponsor_id         uuid;
  v_intended_leg       text;
  v_intended_placement uuid;

  v_rows               int;
  v_pin_status         text;
  v_pin_owner          uuid;
  v_pin_expiry         date;
  v_pin_found          boolean;

  v_parent_id          uuid;
  v_leg                text;
  v_parent_code        text;
  v_activated_at       timestamptz;
  v_constraint         text;
  v_placed             boolean := false;
begin
  -- ── 1. the member (R12.10, R12.11) ───────────────────────────────────────
  select m.member_code, m.status, m.sponsor_id, m.intended_leg, m.intended_placement_id
    into v_member_code, v_status, v_sponsor_id, v_intended_leg, v_intended_placement
    from public.members m
   where m.id = p_member_id;

  if not found then
    raise exception 'no member row for id %', p_member_id
      using errcode = 'JV004',
            hint    = 'This session has no member account.';
  end if;

  if v_status = 'blocked' then
    raise exception 'member % is blocked', v_member_code
      using errcode = 'JV004',
            hint    = 'Your account has been blocked. Please contact Jeevon support.';
  end if;

  if v_status = 'active' then
    raise exception 'member % is already active', v_member_code
      using errcode = 'JV220',
            hint    = 'Your account is already active.';
  end if;

  -- ── 2. THE CLAIM. First write, serialisation point, no prior read. ───────
  update public.epins e
     set status  = 'used',
         used_by = p_member_id,
         used_at = now()
   where e.id              = p_pin_id
     and e.status          = 'unused'
     and e.owner_member_id = p_member_id
     and (e.expiry_date is null or e.expiry_date >= current_date);

  get diagnostics v_rows = row_count;

  -- ── 3. zero rows: somebody else won, or it was never ours to take ────────
  if v_rows = 0 then
    select true, e.status, e.owner_member_id, e.expiry_date
      into v_pin_found, v_pin_status, v_pin_owner, v_pin_expiry
      from public.epins e
     where e.id = p_pin_id;

    if not coalesce(v_pin_found, false) then
      raise exception 'no E-PIN with id %', p_pin_id
        using errcode = 'JV213',
              hint    = 'We could not find that E-PIN.';
    end if;

    -- Ownership first, deliberately: an E-PIN in someone else's wallet must not
    -- report its status to the caller.
    if v_pin_owner is distinct from p_member_id then
      raise exception 'E-PIN % is not in member %''s wallet', p_pin_id, v_member_code
        using errcode = 'JV212',
              hint    = 'That E-PIN is not in your PIN Wallet.';
    end if;

    if v_pin_status = 'used' then
      raise exception 'E-PIN % has already been used', p_pin_id
        using errcode = 'JV210',
              hint    = 'used';
    end if;

    if v_pin_status = 'blocked' then
      raise exception 'E-PIN % has been blocked', p_pin_id
        using errcode = 'JV210',
              hint    = 'blocked';
    end if;

    if v_pin_status = 'expired' or (v_pin_expiry is not null and v_pin_expiry < current_date) then
      raise exception 'E-PIN % expired on %', p_pin_id, v_pin_expiry
        using errcode = 'JV211',
              hint    = 'That E-PIN has expired.';
    end if;

    -- Unreachable: owned, unused, unexpired and yet unclaimable. Reported rather
    -- than falling through to a placement with no consumed E-PIN behind it.
    raise exception 'E-PIN % could not be claimed', p_pin_id
      using errcode = 'JV210',
            detail  = 'status ' || coalesce(v_pin_status, 'null')
                      || ', owner ' || coalesce(v_pin_owner::text, 'null')
                      || ', expiry ' || coalesce(v_pin_expiry::text, 'null'),
            hint    = 'used';
  end if;

  -- ── 4 and 5. resolve, write, retry on a slot collision ───────────────────
  perform set_config('jeevon.status_write', 'on', true);

  for v_attempt in 1 .. 5 loop
    -- The THREE-argument overload. `v_intended_placement` is null for every
    -- member who registered before this migration, and null means "start at the
    -- sponsor" — so those members are placed by exactly the walk that was in
    -- force when they registered.
    select r.parent_id, r.leg
      into v_parent_id, v_leg
      from public.resolve_placement(v_sponsor_id, v_intended_leg, v_intended_placement) r;

    begin
      update public.members m
         set placement_parent_id = v_parent_id,
             leg                 = v_leg,
             status              = 'active',
             activated_pin       = p_pin_id,
             activated_at        = now()
       where m.id = p_member_id
         and m.status = 'inactive'
      returning m.activated_at into v_activated_at;

      if not found then
        raise exception 'member % is already active', v_member_code
          using errcode = 'JV220',
                detail  = 'a concurrent activation of the same member committed first',
                hint    = 'Your account is already active.';
      end if;

      v_placed := true;

    exception
      when unique_violation then
        get stacked diagnostics v_constraint = constraint_name;
        if v_constraint is distinct from 'members_slot_unique' then
          raise;
        end if;
        -- Another activation took the slot between the resolve and the write.
        -- Fall out of the handler and resolve again against a fresh snapshot.
    end;

    exit when v_placed;
  end loop;

  if not v_placed then
    raise exception 'could not secure a placement slot after 5 attempts'
      using errcode = 'JV311',
            detail  = 'the last slot attempted was parent ' || coalesce(v_parent_id::text, 'null')
                      || ' leg ' || coalesce(v_leg, 'null'),
            hint    = 'Another member took that slot while we were placing you.';
  end if;

  select m.member_code into v_parent_code from public.members m where m.id = v_parent_id;

  return query select v_member_code, v_parent_code, v_leg, v_activated_at;
end
$jv_activate_member_internal$;


-- ############################################################################
-- #  BLOCK 4 — register_member: placement, declarations, one ID per PAN      #
-- ############################################################################
--
-- Main's body, with main's `p_email` parameter KEPT, plus four additions:
--
--   step 2b   the placement, re-checked against the committed tree (JV103)
--   step 4c   the declarations
--   insert    `intended_placement_id`, `bank_account_holder`,
--             `declarations_accepted_at`, `terms_version`
--   handler   a `members_pan_unique` arm raising JV105
--
-- WHAT IS NOT HERE, and must not be: the `p_phone` parameter, the `v_mobile`
-- derivation, the mobile JV102 pre-check, the payload-sourced optional email,
-- and the `members_mobile_unique` handler arm. Those are the phone-OTP rework.
-- The mobile is still read from the payload exactly as main reads it, and the
-- email is still the auth user's.
--
-- WHY THE PLACEMENT IS RE-CHECKED HERE even though the form already called
-- `validate_placement`: this function runs from a trigger on `auth.users`, and
-- nothing stops a caller putting whatever they like in `raw_user_meta_data`.
-- The form's check is for the applicant's benefit; this one is the rule.
-- ############################################################################

-- See the file header: `create or replace` cannot rename an input parameter, and
-- `jeevon_test` holds the phone-auth `p_phone` signature. The revoke in block 8
-- is what makes dropping safe.
drop function if exists public.register_member(uuid, text, jsonb);

create or replace function public.register_member(
    p_auth_user_id uuid,
    p_email        text,
    p_payload      jsonb)
  returns table (member_code text, sponsor_code text, intended_leg text)
  language plpgsql
  security definer
  set search_path = ''
as $jv_register_member$
declare
  v_sponsor_code   text;
  v_sponsor_id     uuid;
  v_sponsor_ok     boolean;
  v_placement_code text;
  v_placement_id   uuid;
  v_leg            text;
  v_email          text;
  v_declared       boolean;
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

  -- ── 2b. the placement: the immediate upline (JV103) ──────────────────────
  -- OPTIONAL. A blank field is the common case and is not an error: it means
  -- "put me under my sponsor", which is what a null `intended_placement_id`
  -- makes the walk do.
  v_placement_code := upper(nullif(btrim(p_payload ->> 'placement_code'), ''));

  if v_placement_code is not null then
    select m.id into v_placement_id
      from public.members m
     where m.member_code = v_placement_code;

    if not found then
      raise exception 'no member holds Placement ID %', v_placement_code
        using errcode = 'JV103',
              column  = 'intended_placement_id',
              hint    = 'This Placement ID is not in your sponsor''s team.';
    end if;

    if not public.placement_is_eligible(v_placement_id, v_sponsor_id) then
      raise exception 'placement % is not the sponsor % or inside their downline',
                      v_placement_code, v_sponsor_code
        using errcode = 'JV103',
              column  = 'intended_placement_id',
              detail  = 'a placement must be the sponsor themself, or a member in '
                        || 'the sponsor''s own downline, and must be in the tree',
              hint    = 'This Placement ID is not in your sponsor''s team.';
    end if;
  end if;

  -- ── 3. the position (R16.1, JV101) ───────────────────────────────────────
  -- Still a PREFERENCE rather than a guarantee, but a narrower one than it was:
  -- it is now the side of the NAMED PLACEMENT member, and `resolve_placement`
  -- seats the member in that exact slot when it is free.
  v_leg := lower(nullif(btrim(p_payload ->> 'intended_leg'), ''));

  if v_leg is null or v_leg not in ('left', 'right') then
    raise exception 'intended_leg must be left or right, got %',
                    coalesce(quote_literal(p_payload ->> 'intended_leg'), 'null')
      using errcode = 'JV101',
            column  = 'intended_leg',
            hint    = 'Please choose Left or Right.';
  end if;

  -- ── 4. the email (R16.3, JV102) ──────────────────────────────────────────
  -- From the AUTH USER, never from the payload: GoTrue owns the login identity,
  -- and a payload key named `email` is one of the keys this function ignores.
  -- Unchanged from main — the phone-auth branch moves this into the payload and
  -- makes it optional, and that is exactly what is not being ported.
  v_email := lower(btrim(p_email));

  if exists (select 1 from public.members m where m.email = v_email) then
    raise exception 'email % is already held by a member row', v_email
      using errcode = 'JV102',
            column  = 'email',
            hint    = 'That email address is already registered.';
  end if;

  -- ── 4c. the declarations ─────────────────────────────────────────────────
  -- Evidence, not a gate; see block 1. A payload that says nothing leaves both
  -- columns null rather than recording an acceptance that did not happen.
  v_declared := coalesce(lower(btrim(p_payload ->> 'declarations_accepted')), '')
                  in ('true', 't', '1', 'yes');

  -- ── 5. the serialisation point (R16.2, R16.5, Decision 3) ────────────────
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('jeevon.member_code'));

  -- ── 6. allocate a code and insert, with a bounded retry ──────────────────
  for v_attempt in 1 .. 5 loop
    select max(m.member_code) into v_max from public.members m;
    v_next := coalesce(substr(v_max, 4)::int, 100000) + 1;
    v_code := 'JEE' || lpad(v_next::text, 6, '0');

    begin
      insert into public.members (
          member_code, auth_user_id, full_name, mobile, email,
          sponsor_id, intended_leg, intended_placement_id, status,
          father_name, mother_name, gender, dob, marital_status,
          address, city, state, pincode, pan, occupation,
          bank_name, bank_account, bank_ifsc, bank_account_holder,
          nominee_name, nominee_relation, nominee_dob,
          declarations_accepted_at, terms_version)
      values (
          v_code,
          p_auth_user_id,
          nullif(btrim(p_payload ->> 'full_name'), ''),
          regexp_replace(coalesce(p_payload ->> 'mobile', ''), '[^0-9]', '', 'g'),
          v_email,
          v_sponsor_id,
          v_leg,
          v_placement_id,
          'inactive',
          nullif(btrim(p_payload ->> 'father_name'), ''),
          -- `mother_name`, `marital_status` and `occupation` are still read and
          -- still stored. The form stopped COLLECTING them; the columns and this
          -- INSERT keep working, so an admin tool or a later form revision can
          -- set them without another migration.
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
          nullif(btrim(p_payload ->> 'bank_account_holder'), ''),
          nullif(btrim(p_payload ->> 'nominee_name'), ''),
          nullif(btrim(p_payload ->> 'nominee_relation'), ''),
          nullif(btrim(p_payload ->> 'nominee_dob'), '')::date,
          case when v_declared then now() else null end,
          nullif(btrim(p_payload ->> 'terms_version'), ''));

      return query select v_code, v_sponsor_code, v_leg;
      return;

    exception
      when unique_violation then
        get stacked diagnostics v_constraint = constraint_name;

        if v_constraint = 'members_email_key' then
          raise exception 'email % is already held by a member row', v_email
            using errcode = 'JV102',
                  column  = 'email',
                  hint    = 'That email address is already registered.';
        elsif v_constraint = 'members_pan_unique' then
          -- One ID per PAN, the second declaration made structural. It needs its
          -- own arm for the same reason the email arm has one: without it a
          -- duplicate PAN arrives as a bare 23505 whose message names an index
          -- rather than a field, and the form has nowhere to put it.
          raise exception 'PAN % is already held by a member row',
                          upper(nullif(btrim(p_payload ->> 'pan'), ''))
            using errcode = 'JV105',
                  column  = 'pan',
                  hint    = 'That PAN is already registered to a Jeevon member.';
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
$jv_register_member$;


-- `on_auth_user_created` is deliberately NOT redefined. Main's version passes
-- `new.email` as the second argument, which is exactly right for this signature.
-- The phone-auth branch changes it to `new.phone`; that is the change being left
-- behind.


-- ############################################################################
-- #  BLOCK 5 — the placement is frozen once it has been resolved (JV118)     #
-- ############################################################################
--
-- Main's `members_immutable_columns`, unchanged, plus ONE new branch inside the
-- `if v_was_activated then` block.
--
-- WHY IT BELONGS WITH THE OTHER THREE. `intended_placement_id` is an input to
-- `resolve_placement`, consumed exactly once at activation. After that the real
-- answer lives in `placement_parent_id` and `leg`, which are already frozen.
-- Leaving the request editable would let a member rewrite the history of a
-- decision that has already been made — the row would claim it asked for one
-- slot while sitting in another.
--
-- Before activation it stays EDITABLE, on purpose: an applicant who named the
-- wrong upline should be able to have it corrected, and nothing has been decided
-- yet.
--
-- `JV117` STAYS EMAIL'S. The phone-auth branch repoints it to `mobile` and drops
-- the email check, because there the mobile is the login. Here email is still
-- the login, so the email branch stays and no mobile branch is added — which
-- also keeps the Phase 1 `grant update (… mobile …)` whitelist coherent, since a
-- member may still edit their own number.
-- ############################################################################

create or replace function public.members_immutable_columns()
  returns trigger
  language plpgsql
  security definer
  set search_path = ''
as $jv_members_immutable_columns$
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

  if new.email is distinct from old.email then
    raise exception 'members.email is immutable'
      using errcode = 'JV117',
            column  = 'email',
            detail  = 'committed ' || coalesce(old.email, 'null')
                      || ', attempted ' || coalesce(new.email, 'null'),
            hint    = 'The email address is the login identity; it is changed through auth, not here.';
  end if;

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

    -- NEW: the placement request, once it has been resolved into a slot.
    if new.intended_placement_id is distinct from old.intended_placement_id then
      raise exception 'members.intended_placement_id is immutable once activated'
        using errcode = 'JV118',
              column  = 'intended_placement_id',
              detail  = 'committed ' || coalesce(old.intended_placement_id::text, 'null')
                        || ', attempted ' || coalesce(new.intended_placement_id::text, 'null'),
              hint    = 'The placement this member asked for has already been resolved into a slot.';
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
$jv_members_immutable_columns$;


-- ############################################################################
-- #  BLOCK 6 — admin_delete_member learns about the new reference            #
-- ############################################################################
--
-- `intended_placement_id` is ON DELETE RESTRICT, so a member who is somebody's
-- named placement can no longer be deleted. Without this change that arrives as
-- a raw 23503 naming a constraint, from a console whose other refusals are all
-- friendly sentences.
--
-- The body is the deployed one from `20261113010000_admin_delete_member_fix.sql`
-- with ONE line added to the dependent count:
--
--     or m.intended_placement_id = v_id
--
-- so the existing JV261 — "this member still has people placed under or referred
-- by them" — covers the third kind of dependant too. The wording already fits:
-- naming somebody as your placement is a kind of reference to them.
-- ############################################################################

create or replace function public.admin_delete_member(p_member_code text)
  returns table (member_code text)
  language plpgsql
  security definer
  set search_path = ''
as $jv_admin_delete_member$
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
      or m.sponsor_id = v_id
      -- NEW: the ON DELETE RESTRICT reference added by this migration.
      or m.intended_placement_id = v_id;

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
$jv_admin_delete_member$;


-- ############################################################################
-- #  BLOCK 7 — signing in with a Member ID                                   #
-- ############################################################################
--
-- Members know their Member ID (JEE…) far better than the email address they
-- registered with months ago, so the sign-in form takes either. GoTrue only
-- authenticates by email, so something has to turn `JEE100042` into an address.
--
-- THAT LOOKUP MUST NOT BE REACHABLE FROM A BROWSER. Member IDs are sequential,
-- so a client-callable "give me the email for this Member ID" is a complete
-- address book for anybody holding the (public) anon key. This function is
-- therefore granted to `service_role` AND NOTHING ELSE, and is called from the
-- Cloudflare Worker's `POST /api/login` route — server-side, where the service
-- key lives as a Worker secret. The browser posts an identifier and a password
-- and gets back a session or a refusal; it never sees an address it did not
-- already know.
--
-- IT RETURNS NULL FOR AN UNKNOWN MEMBER ID rather than raising, so the Worker
-- can answer an unknown ID and a wrong password with the SAME message. An
-- enumeration oracle built out of two different error strings is the thing
-- Phase 1's sign-in was already careful about, and routing through a Member ID
-- must not reintroduce it.
--
-- AN EMAIL IS HANDED STRAIGHT BACK, lower-cased. The function is the one place
-- that decides which kind of identifier it was looking at, so the Worker holds
-- no copy of that regex.
--
-- RATE LIMITED ON A CALLER KEY THE WORKER SUPPLIES (the client IP), not on
-- `auth.uid()`. The Phase 1 limiter derives its own key from the session, and
-- every call here arrives with the same service-role credential and no JWT —
-- so it would collapse into one global budget and the first noisy client would
-- lock everybody out. The ledger is `member_lookup_log`, reused because this is
-- the same kind of question; the key is namespaced `login:` so it shares a table
-- with Member ID lookups without sharing a budget.
-- ############################################################################

create or replace function public.login_lookup(
    p_identifier text,
    p_caller_key text default null)
  returns text
  language plpgsql
  security definer
  set search_path = ''
as $jv_login_lookup$
declare
  -- Twenty attempts a minute per IP. Generous for a person mistyping a
  -- password, useless for walking the Member ID space.
  c_window constant interval := interval '60 seconds';
  c_max    constant int      := 20;

  v_key   text := 'login:' || coalesce(nullif(btrim(p_caller_key), ''), 'unknown');
  v_hits  int;
  v_ident text := btrim(coalesce(p_identifier, ''));
  v_email text;
begin
  -- Logged BEFORE the answer is computed, so a throttled caller learns nothing.
  insert into public.member_lookup_log (caller_key) values (v_key);

  select count(*) into v_hits
    from public.member_lookup_log l
   where l.caller_key = v_key
     and l.at > now() - c_window;

  if v_hits > c_max then
    raise exception 'too many sign-in lookups for %', v_key
      using errcode = 'JV003',
            hint    = 'Too many attempts just now. Please wait a minute and try again.';
  end if;

  if v_ident = '' then
    return null;
  end if;

  -- Not shaped like a Member ID: it is an email address, and the caller may use
  -- it as-is. No lookup, no row read, nothing leaked.
  if upper(v_ident) !~ '^JEE[0-9]{6}$' then
    return lower(v_ident);
  end if;

  select m.email
    into v_email
    from public.members m
   where m.member_code = upper(v_ident);

  -- Null for an unknown Member ID. The caller MUST render that identically to a
  -- wrong password.
  return v_email;
end
$jv_login_lookup$;


-- ############################################################################
-- #  BLOCK 8 — execute privileges                                            #
-- ############################################################################
--
-- The Phase 1 pattern: REVOKE FROM EVERY ROLE BY NAME, then grant the intended
-- list. `revoke … from public` alone is not enough on a real Supabase instance,
-- because `pg_default_acl` carries per-role EXECUTE grants that are written into
-- `proacl` at CREATE time and are not touched by revoking the PUBLIC
-- pseudo-role.
--
-- THE TWO THAT MATTER MOST HERE:
--
--   `register_member` was DROPPED and recreated by block 4, so it came back with
--   the default ACL — which on Supabase means `anon` can call it. It takes the
--   auth user id as an argument, so that would let anyone register a member row
--   against somebody else's login. The revoke below is not ceremony.
--
--   `login_lookup` resolves a Member ID to an email address. It is granted to
--   `service_role` only, so the only caller is the Worker. A grant to `anon`
--   here would hand out every member's email address.
-- ############################################################################

-- PUBLIC — the form's pre-check, used before there is a session.
revoke execute on function public.validate_placement(text, text)
  from public, anon, authenticated, service_role, supabase_auth_admin;
grant  execute on function public.validate_placement(text, text) to anon, authenticated;

-- MEMBER — the vacant-slot preview in the tree view.
revoke execute on function public.resolve_placement(uuid, text)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.resolve_placement(uuid, text, uuid)
  from public, anon, authenticated, service_role, supabase_auth_admin;
grant  execute on function public.resolve_placement(uuid, text)       to authenticated;
grant  execute on function public.resolve_placement(uuid, text, uuid) to authenticated;

-- ADMIN — granted to `authenticated`, gated internally by is_admin().
revoke execute on function public.admin_delete_member(text)
  from public, anon, authenticated, service_role, supabase_auth_admin;
grant  execute on function public.admin_delete_member(text) to authenticated;

-- SERVER-SIDE ONLY — the Cloudflare Worker's sign-in route, nothing else.
revoke execute on function public.login_lookup(text, text)
  from public, anon, authenticated, service_role, supabase_auth_admin;
grant  execute on function public.login_lookup(text, text) to service_role;

-- INTERNAL — reachable only from inside another security-definer function.
revoke execute on function public.placement_is_eligible(uuid, uuid)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.register_member(uuid, text, jsonb)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.activate_member_internal(uuid, uuid)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.members_immutable_columns()
  from public, anon, authenticated, service_role, supabase_auth_admin;


-- ----------------------------------------------------------------------------
-- Column privileges
--
-- The three new columns are deliberately NOT granted. Phase 1's
-- `grant update (…19 columns…) on public.members to authenticated` is a
-- WHITELIST — `revoke all` removed UPDATE entirely first — so anything not named
-- there is unwritable by a member and a newly added column fails CLOSED. That is
-- the right default for all three:
--
--   intended_placement_id     frozen by trigger once activated, and before that
--                             it is an administrative correction, not self-serve
--   declarations_accepted_at  evidence; a member must not be able to backdate it
--   terms_version             the same
--
-- Stated rather than left implicit, because "I added a column and forgot to
-- grant it" and "I added a column and deliberately did not grant it" look
-- identical in a schema dump.
-- ----------------------------------------------------------------------------


-- ############################################################################
-- #  BLOCK 9 — column documentation                                          #
-- ############################################################################

comment on column public.members.intended_placement_id is
  'The immediate upline the applicant ASKED to sit under. Optional; null means '
  '"under my sponsor". Consumed once by activate_member_internal, which turns it '
  'into placement_parent_id/leg, and frozen thereafter (JV118).';

comment on column public.members.intended_leg is
  'The side of intended_placement_id (or of the sponsor, when none was named) '
  'the applicant asked for. resolve_placement seats them in that exact slot when '
  'it is free, otherwise the next free slot straight down that side.';

comment on column public.members.declarations_accepted_at is
  'When the applicant ticked the Distributor Agreement / Terms / Business Plan '
  'and the one-ID-per-PAN declarations. Null for rows that predate the v2 form. '
  'Stamped server-side, never from the payload.';

comment on column public.members.terms_version is
  'Which version of the terms the declarations above refer to, as sent by the '
  'form. Free text; null for rows that predate the v2 form.';

comment on column public.members.pan is
  'Optional. Unique when present (members_pan_unique), which is the structural '
  'half of the one-ID-per-PAN declaration.';


-- --------------------------------------------------------- END REGISTRATION v2
