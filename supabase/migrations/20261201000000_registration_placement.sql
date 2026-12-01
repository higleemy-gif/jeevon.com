-- ============================================================================
-- Phase 1 addendum — Placement ID (the immediate upline) and the registration
-- form's declarations
--
-- Registration currently collects a Sponsor ID and a leg, and `resolve_placement`
-- starts its spillover walk AT THE SPONSOR. This file adds the missing middle
-- term: the registrant may also name a PLACEMENT ID — the member they sit
-- directly under in the binary tree — and the walk starts there instead.
--
-- Apply it with the project's own runner:
--
--   npm run db:migrate -- supabase/migrations/20261201000000_registration_placement.sql --dry-run
--   npm run db:migrate -- supabase/migrations/20261201000000_registration_placement.sql
--
-- Additive and safe to re-run. Three nullable columns go on, two indexes go on,
-- and six functions are `create or replace`d. No column is dropped, no row is
-- rewritten, and no RLS policy, E-PIN object or commission rule is touched.
--
-- ONE PRECONDITION THAT CAN FAIL THE MIGRATION. `members_pan_unique` cannot be
-- built if the target database already holds two members with the same PAN. That
-- is the correct outcome — which of the two accounts owns a PAN is not a question
-- a migration can answer — but find out before you run it, not during:
--
--   select pan, count(*) from public.members
--    where pan is not null group by pan having count(*) > 1;
--
-- ----------------------------------------------------------------------------
-- WHAT "PLACEMENT" MEANS HERE, because two different words were doing one job.
--
--   sponsor_id              who introduced me. Earns the referral bonus.
--                           Required. Already existed.
--   intended_placement_id   who I sit DIRECTLY under in the tree. Optional; when
--                           null it defaults to the sponsor, which is exactly
--                           the behaviour that shipped before this file. NEW.
--   intended_leg            which side of the PLACEMENT MEMBER — not of the
--                           sponsor. Required. Already existed; its meaning is
--                           narrowed by this file, and nothing else changes.
--
-- THE CONFINEMENT RULE, and why it is in the database rather than the form.
-- A Placement ID must be the sponsor themself, or a member inside the sponsor's
-- own downline. Without that rule a registrant could name any Member ID in the
-- company and drop themselves into a stranger's team — which moves commission,
-- is invisible to the person it happens to, and is permanent, because
-- `members_immutable_columns` freezes a placement the moment it is written.
-- A form check would be advisory: `register_member` is reachable from a trigger
-- on `auth.users`, so the authority has to sit where the write happens.
--
-- ----------------------------------------------------------------------------
-- THE WALK IS UNCHANGED. ONLY ITS STARTING NODE MOVES.
--
-- This is the part worth understanding before editing anything below, because it
-- is why this file is short. The required behaviour is:
--
--   * the named left/right slot under the placement member is empty -> go there;
--   * it is taken -> walk down that same side to the first empty spot;
--   * no placement named -> start at the sponsor.
--
-- The first two sentences are a verbatim description of what `resolve_placement`
-- already does, starting from whatever node it is given. So the function does not
-- need a new algorithm; it needs a new first value for `v_node`. The 3-argument
-- overload below is the 2-argument body with `coalesce(p_placement_id,
-- p_sponsor_id)` as the start, and the 2-argument version becomes a wrapper so
-- every existing caller, grant and test keeps working untouched.
--
-- ----------------------------------------------------------------------------
-- THE BLOCKED-MEMBER DIVERGENCE, recorded rather than fixed.
--
-- `resolve_placement` counts only `active` members as occupants, while
-- `members_slot_unique` is deliberately not status-filtered, so a BLOCKED member
-- holds a slot that the walk considers vacant. The pre-existing consequence,
-- documented in 20261101000000_mlm_phase_1.sql: the walk picks that slot, the
-- write hits 23505, the retry picks it again, and the caller gets JV311.
--
-- `validate_placement` below reports `left_free` / `right_free` as "there is no
-- child row in that slot AT ALL", any status — not "no active child". The two
-- definitions disagree on exactly one case, a blocked occupant, and the stricter
-- one is the honest answer to the question the form is actually asking, which is
-- "will I land exactly here". Reporting a blocked slot as free would promise a
-- placement that JV311 is about to refuse.
--
-- Making the walk agree — by treating a blocked member as an occupant — would
-- change which slot a joining lands in for every existing network. That is an
-- owner's decision, not a migration's, and it is out of scope here.
--
-- ----------------------------------------------------------------------------
-- WHERE THE ERRORS SURFACE, stated plainly because it shapes the whole design.
--
-- `register_member` runs inside the trigger on `auth.users`, so GoTrue wraps
-- anything it raises as a generic `unexpected_failure`: JV103 below will NOT
-- reach the browser carrying its own code. It is raised anyway, for the same two
-- reasons JV100 and JV101 are — it is what a developer reads in the Postgres log,
-- and it is what the SQL tests assert on — and the browser gets a usable message
-- from `validate_placement`, which it calls BEFORE submitting. That pre-check is
-- the user-facing half of this rule; the raise is the authority.
-- ============================================================================


-- ############################################################################
-- #  1 — SCHEMA: three nullable columns and two indexes                      #
-- ############################################################################

-- ----------------------------------------------------------------------------
-- intended_placement_id — the member this registrant asked to sit under.
--
-- NULLABLE AND DEFAULTING TO NULL IS THE COMPATIBILITY STORY. Every row that
-- exists today gets null, and null means "start at the sponsor", which is what
-- those rows were placed by. So this column changes the behaviour of no existing
-- member, including the ones not yet activated.
--
-- ON DELETE RESTRICT matches `sponsor_id` and `placement_parent_id`: a member
-- named as somebody's intended placement cannot be deleted out from under them.
-- `admin_delete_member` already refuses a member with dependents (JV261), and
-- this adds one more kind of dependent to that count.
--
-- `add column if not exists` rather than a `pg_attribute` lookup — Postgres has
-- supported the guard since 9.6 and it is the narrower statement.
-- ----------------------------------------------------------------------------
alter table public.members
  add column if not exists intended_placement_id uuid;

do $mlm_intended_placement_fkey$
begin
  if not exists (
    select 1
      from pg_constraint
     where conname = 'members_intended_placement_id_fkey'
       and conrelid = 'public.members'::regclass
  ) then
    alter table public.members
      add constraint members_intended_placement_id_fkey
      foreign key (intended_placement_id) references public.members (id) on delete restrict;
  end if;
end
$mlm_intended_placement_fkey$;

-- Nobody may ask to be placed under themselves. The row does not exist yet when
-- `register_member` runs, so this can only ever be violated by a later UPDATE —
-- which `members_immutable_columns` also refuses once activated. Cheap, and it
-- closes the shape rather than trusting two functions to.
do $mlm_intended_placement_not_self$
begin
  if not exists (
    select 1
      from pg_constraint
     where conname = 'members_intended_placement_not_self'
       and conrelid = 'public.members'::regclass
  ) then
    alter table public.members
      add constraint members_intended_placement_not_self
      check (intended_placement_id is null or intended_placement_id <> id);
  end if;
end
$mlm_intended_placement_not_self$;


-- ----------------------------------------------------------------------------
-- The declarations the registration form now requires (R14.2).
--
-- Two columns, both nullable, because the DATABASE is not the place this rule is
-- enforced: the checkboxes are required by the form, and a NOT NULL here would
-- refuse every member row that predates this file. What the columns are for is
-- evidence — which version of the agreement a member accepted, and when.
--
-- `terms_version` is free text rather than a foreign key to a versions table,
-- because there is no versions table and inventing one to hold a date string
-- would be the larger change. The client sends the constant it rendered the
-- links with, so the two cannot drift without somebody editing both.
-- ----------------------------------------------------------------------------
alter table public.members
  add column if not exists declarations_accepted_at timestamptz;

alter table public.members
  add column if not exists terms_version text;


-- ----------------------------------------------------------------------------
-- bank_account_holder — the name on the bank account.
--
-- The bank section collects four values and `members` had columns for three of
-- them (`bank_name`, `bank_account`, `bank_ifsc`). Without this column the
-- account holder's name would be typed into the form and discarded, which is
-- worse than not asking: a payout that has to be matched against a bank record
-- needs the name on that record, and it is routinely not the member's own —
-- a joint account, a maiden name, a spouse's account.
--
-- Nullable and member-editable, like the other three. The "Re-enter account
-- number" box on the form has no column and must not get one: it is a typo
-- check, not a fact, and storing it would mean storing the same number twice
-- with no rule keeping the copies in step.
-- ----------------------------------------------------------------------------
alter table public.members
  add column if not exists bank_account_holder text;

-- The member-writable whitelist is a GRANT, so it adds rather than replaces:
-- naming one column here leaves the other eighteen exactly as they are. The
-- three columns added above are deliberately NOT granted — `terms_version` and
-- `declarations_accepted_at` are evidence of what a member agreed to, which is
-- not theirs to rewrite, and `intended_placement_id` is a placement input.
grant update (bank_account_holder) on public.members to authenticated;


-- ----------------------------------------------------------------------------
-- Indexes.
--
-- `members_intended_placement_idx` supports the ON DELETE RESTRICT check and
-- `admin_delete_member`'s dependent count, both of which look the column up by
-- value. Without it each is a sequential scan of `members`.
--
-- `members_pan_unique` is R14.12's "one ID per PAN", and it is a PARTIAL index
-- because `pan` is nullable and optional: any number of members may have no PAN
-- recorded, and no two may share one. Postgres treats nulls as distinct, so the
-- `where` clause is strictly redundant for correctness — it is there to make the
-- intent unmissable and to keep the index off the null rows.
--
-- Not expression-indexed on `upper(pan)`: `members_pan_format` already requires
-- `^[A-Z]{5}[0-9]{4}[A-Z]$`, so a stored PAN is upper case by constraint and a
-- case-folding index would add a function call per lookup to normalise something
-- that cannot be mixed case.
-- ----------------------------------------------------------------------------
create index if not exists members_intended_placement_idx
  on public.members (intended_placement_id);

create unique index if not exists members_pan_unique
  on public.members (pan)
  where pan is not null;


-- ############################################################################
-- #  2 — placement_is_eligible: ONE definition of the confinement rule       #
-- ############################################################################

-- ----------------------------------------------------------------------------
-- placement_is_eligible(p_placement_id uuid, p_sponsor_id uuid) -> boolean
--     — INTERNAL
--
-- "May this member be named as the placement for a registrant sponsored by that
-- sponsor?" Both halves of the rule, in one place:
--
--   (a) CONFINEMENT. The placement must be the sponsor themself or sit inside
--       the sponsor's own downline. `is_in_subtree(node, ancestor)` answers both
--       at once — it returns true when the cursor equals the ancestor on its
--       first iteration — so there is no separate `= p_sponsor_id` arm to keep in
--       step with it.
--
--   (b) THE PLACEMENT MEMBER MUST BE IN THE TREE. Expressed as
--       `sponsor_is_eligible(status, sponsor_id)` rather than as
--       `status = 'active'`, and the difference is the seeded network root.
--
--       The root (JEE100001) is permanently `inactive` by construction —
--       `members_active_shape` makes "active with no placement parent"
--       unreachable — and it is the sponsor of every first joining on a new
--       network. With a bare `status = 'active'` test, naming the root explicitly
--       as the placement would be REFUSED while leaving the field blank (which
--       defaults to the sponsor, the root) would be ACCEPTED, for the same
--       resulting placement. Reusing the predicate `register_member` and
--       `validate_sponsor` already share makes the explicit and implicit paths
--       agree, which is the property worth having.
--
-- WHY A SEPARATE HELPER AND NOT AN INLINE PREDICATE. `validate_placement` (the
-- form's pre-check) and `register_member` (the authority) must answer this
-- identically, or the form refuses a placement the database accepts, or — far
-- worse — accepts one the database is about to refuse with a GoTrue 500. This is
-- the same reason `sponsor_is_eligible` exists, and the same failure it prevents.
--
-- `stable` and `security definer`: it reads `members` and calls `is_in_subtree`,
-- which is itself granted to nobody. Granted to nobody here too — it is reachable
-- only from inside the two definer functions below, which run as the owner.
-- Handing it out would be handing out the tree-shape oracle `is_in_subtree` is
-- withheld to protect.
-- ----------------------------------------------------------------------------
create or replace function public.placement_is_eligible(
    p_placement_id uuid,
    p_sponsor_id   uuid)
  returns boolean
  language plpgsql
  stable
  security definer
  set search_path = ''
as $mlm_placement_is_eligible$
declare
  v_status     text;
  v_sponsor_of uuid;
begin
  -- A null placement is not "ineligible", it is "not named" — the caller decides
  -- what that means. `register_member` treats it as "default to the sponsor";
  -- `validate_placement` is never called with one. Answering false here would
  -- make a blank field look like a rejected field.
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

  -- (b) in the tree, or the seeded root.
  if not public.sponsor_is_eligible(v_status, v_sponsor_of) then
    return false;
  end if;

  -- (a) the sponsor themself, or beneath them.
  return public.is_in_subtree(p_placement_id, p_sponsor_id);
end
$mlm_placement_is_eligible$;


-- ############################################################################
-- #  3 — validate_placement: the form's anon-callable pre-check              #
-- ############################################################################

-- ----------------------------------------------------------------------------
-- validate_placement(p_sponsor_code text, p_placement_code text)
--     -> (member_code text, full_name text, left_free boolean, right_free boolean)
--
-- The registration form's Placement ID check, granted to `anon` because the
-- person filling the form has no session yet. The sibling of `validate_sponsor`,
-- and deliberately built to the same four rules:
--
--   1. RATE LIMITED FIRST, by the same `enforce_lookup_rate_limit()`. The
--      accounting happens before the lookup, so a throttled caller learns
--      nothing about whether the code they asked about exists.
--
--   2. EXACTLY FOUR FIELDS, AND NEVER `id`. `validate_sponsor`'s comment calls
--      its own return type "the entire public surface of the member directory",
--      and this widens that surface by two booleans about tree shape. It does
--      NOT expose phone, email, status, sponsor, depth or anything else, and
--      adding a column here is a privacy decision rather than a convenience.
--
--      `left_free` / `right_free` are a deliberate, bounded disclosure: they say
--      whether one named slot under one named member is open. The registrant is
--      about to be placed into that slot and needs to know which side is
--      available; their own sponsor's tree already shows them this much.
--
--   3. BOTH CODES MATCHED WITH `=` ON THE FULL STRING. No `like`, no prefix, no
--      range — the same R15.2 rule, for the same reason.
--
--   4. ZERO ROWS IS THE ONLY REFUSAL. An unknown sponsor, an unknown placement,
--      an ineligible placement and a placement outside the sponsor's downline are
--      all one observable result, so the form's single message is accurate for
--      every one of them without distinguishing them (R15.3). The form says "This
--      Placement ID is not in your sponsor's team", which is true of all four.
--
-- TAKES THE SPONSOR CODE TOO, and must. "Is this a valid Placement ID" is not a
-- question about one member — it is a question about the relationship between two
-- of them, and a function given only the placement code could not answer it
-- without trusting the client to have checked confinement, which is the whole
-- thing being enforced.
--
-- `left_free` COUNTS ANY CHILD ROW, NOT JUST AN ACTIVE ONE. See the header: this
-- is the one place where "free" is stricter than `resolve_placement`'s
-- active-only occupancy, because the honest answer to "will I land exactly here"
-- has to account for a blocked member sitting in the slot.
-- ----------------------------------------------------------------------------
create or replace function public.validate_placement(
    p_sponsor_code   text,
    p_placement_code text)
  returns table (member_code text, full_name text, left_free boolean, right_free boolean)
  language plpgsql
  security definer
  set search_path = ''
as $mlm_validate_placement$
declare
  v_sponsor_id   uuid;
  v_placement_id uuid;
begin
  perform public.enforce_lookup_rate_limit();

  select m.id into v_sponsor_id
    from public.members m
   where m.member_code = upper(btrim(coalesce(p_sponsor_code, '')));

  if not found then
    return;                        -- zero rows: unknown sponsor
  end if;

  select m.id into v_placement_id
    from public.members m
   where m.member_code = upper(btrim(coalesce(p_placement_code, '')));

  if not found then
    return;                        -- zero rows: unknown placement
  end if;

  if not public.placement_is_eligible(v_placement_id, v_sponsor_id) then
    return;                        -- zero rows: not in this sponsor's team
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
$mlm_validate_placement$;


-- ############################################################################
-- #  4 — resolve_placement: the same walk, from a different starting node    #
-- ############################################################################

-- ----------------------------------------------------------------------------
-- resolve_placement(p_sponsor_id uuid, p_leg text, p_placement_id uuid)
--     -> (parent_id uuid, leg text)
--
-- The 3-argument overload. Character for character the body that shipped in
-- 20261101000000_mlm_phase_1.sql, with ONE line changed:
--
--   was   v_node := p_sponsor_id;
--   now   v_node := coalesce(p_placement_id, p_sponsor_id);
--
-- Everything the original comment says still holds and is not repeated here: the
-- walk is depth-first extreme-leg spillover, the leg is chosen once at the top
-- and every hop uses that same leg, only `active` members count as occupants,
-- the 10,000-hop ceiling is a diagnostic rather than a business limit, and
-- termination rests on `members_slot_unique`, `members_no_placement_cycle` and
-- that ceiling together.
--
-- THE THREE REQUIRED CASES ALL FALL OUT OF THAT ONE LINE:
--
--   slot under the placement member is empty  -> the loop's first iteration finds
--                                               no child and returns it exactly
--   slot is taken                             -> the loop descends that same side
--                                               to the first vacancy, which is
--                                               the pre-existing spillover
--   no placement named                        -> `coalesce` falls through to the
--                                               sponsor, i.e. the old behaviour
--
-- THE SPONSOR IS STILL REQUIRED even when a placement is given, and is still
-- what JV301 is about. It is not the start of the walk any more, but it is the
-- member who earns the referral bonus, and a row that reached activation without
-- one is corrupt rather than merely unplaced.
--
-- NO CONFINEMENT CHECK HERE, and that is on purpose. This function is `stable`,
-- is granted to `authenticated` for the tree view's vacant-slot preview, and
-- answers "where would this land". `register_member` is where a placement is
-- accepted or refused; re-checking at activation would mean a member whose
-- placement was valid at registration could be refused activation months later
-- because the tree moved, which is a worse failure than the one it prevents.
--
-- EVERY COLUMN REFERENCE IS ALIAS-QUALIFIED (`m.leg`, never `leg`). The OUT
-- parameter is also named `leg`, and plpgsql resolves a bare `leg` to it — or
-- refuses as ambiguous. This is the difference between a walk and a silent no-op.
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
as $mlm_resolve_placement_3$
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

  -- The one line that is not in the 2-argument original.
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
$mlm_resolve_placement_3$;


-- ----------------------------------------------------------------------------
-- resolve_placement(p_sponsor_id uuid, p_leg text) — now a wrapper.
--
-- Kept, rather than dropped in favour of a defaulted third parameter, for two
-- reasons that both matter:
--
--   * A DEFAULT WOULD MAKE THE PAIR AMBIGUOUS. `resolve_placement(a, b)` could
--     resolve to either function, and Postgres refuses the call rather than
--     guessing. Two explicit signatures cannot collide.
--
--   * IT IS GRANTED TO `authenticated` AND CALLED FROM THE UI. Dropping it would
--     discard that grant and break the tree view's vacant-slot preview until the
--     grant was re-issued — and on a real Supabase instance a dropped-and-
--     recreated function comes back granted to `anon` as well, courtesy of
--     `pg_default_acl`. `create or replace` keeps the ACL exactly as it is.
--
-- `select *` rather than `return query select r.parent_id, r.leg from ... r`
-- would work equally; the explicit column list is here because the OUT parameter
-- shadowing rule above makes bare names a hazard worth not re-introducing.
-- ----------------------------------------------------------------------------
create or replace function public.resolve_placement(p_sponsor_id uuid, p_leg text)
  returns table (parent_id uuid, leg text)
  language plpgsql
  stable
  security definer
  set search_path = ''
as $mlm_resolve_placement$
begin
  return query
    select r.parent_id, r.leg
      from public.resolve_placement(p_sponsor_id, p_leg, null::uuid) r;
end
$mlm_resolve_placement$;


-- ############################################################################
-- #  5 — activate_member_internal: pass the placement into the walk          #
-- ############################################################################

-- ----------------------------------------------------------------------------
-- activate_member_internal(p_member_id uuid, p_pin_id uuid)
--
-- Spliced verbatim from 20261101000000_mlm_phase_1.sql, with TWO changes and
-- nothing else:
--
--   * step 1 also reads `intended_placement_id` into `v_intended_placement`;
--   * step 4 calls the 3-argument `resolve_placement` and passes it.
--
-- THE E-PIN HALF IS UNTOUCHED, deliberately and by instruction. The conditional
-- single-statement UPDATE is still the first write and still the serialisation
-- point; the zero-row diagnosis still orders ownership before status so another
-- member's E-PIN never reports its state; the retry still distinguishes
-- `members_slot_unique` from every other `unique_violation` and still becomes
-- JV311 after five attempts. If you are reviewing this function, diff it against
-- the Phase 1 copy — the two changes above are the entire delta.
--
-- `set_config('jeevon.status_write', 'on', true)` is still here and still
-- load-bearing: `members_immutable_columns` raises JV113 for any status change
-- that does not announce itself.
-- ----------------------------------------------------------------------------
create or replace function public.activate_member_internal(
    p_member_id uuid,
    p_pin_id    uuid)
  returns table (member_code text, placement_parent_code text, leg text,
                 activated_at timestamptz)
  language plpgsql
  security definer
  set search_path = ''
as $mlm_activate_member_internal$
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
    -- The 3-argument overload. `v_intended_placement` is null for every member
    -- who registered before this migration, and null means "start at the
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
$mlm_activate_member_internal$;


-- ############################################################################
-- #  6 — register_member: accept, re-check and store the placement           #
-- ############################################################################

-- ----------------------------------------------------------------------------
-- register_member(p_auth_user_id uuid, p_phone text, p_payload jsonb)
--
-- Spliced from 20261128010000_identity_fixes.sql — THE AUTHORITY for this
-- function, not the Phase 1 copy — with one new validation step and three new
-- stored columns. The delta, in full:
--
--   NEW step 2b   the placement: read `placement_code`, resolve it, re-check
--                 confinement with `placement_is_eligible`, raise JV103 on
--                 failure. Null and blank both mean "default to the sponsor",
--                 which is stored as NULL rather than as the sponsor's id —
--                 see below.
--   NEW columns   intended_placement_id, declarations_accepted_at, terms_version
--                 in the INSERT.
--
-- `create or replace` and NOT drop/create, because the signature is unchanged.
-- That matters here more than usual: identity_fixes had to drop this function to
-- rename `p_email` -> `p_phone`, which discarded its ACL and forced the revoke to
-- be re-issued. Replacing preserves the revoke, so `register_member` stays
-- callable by nobody but `on_auth_user_created`. The revoke is re-stated at the
-- end of this file anyway, because it is idempotent and because "the privileges
-- are correct after this file" is worth being able to read in one place.
--
-- WHY A BLANK PLACEMENT IS STORED AS NULL AND NOT AS THE SPONSOR'S ID. The two
-- would resolve identically today — `coalesce` in the walk makes them the same
-- starting node — but they are different FACTS, and the column is evidence. NULL
-- records "this registrant did not name a placement"; the sponsor's id records
-- "this registrant deliberately named their sponsor". A support conversation
-- about where somebody was placed wants to be able to tell those apart, and
-- flattening them at write time destroys the distinction permanently.
--
-- ORDER OF CHECKS IS THE ORDER OF THE FORM'S FIELDS, and that is not cosmetic:
-- sponsor, then placement, then leg, then identity. The first refusal wins, so a
-- registrant with two mistakes is told about the one nearest the top of the page
-- rather than the one the function happened to check first.
-- ----------------------------------------------------------------------------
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
  v_placement_code text;
  v_placement_id   uuid;
  v_leg            text;
  v_mobile         text;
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
  --
  -- When one IS named, both halves of the confinement rule are re-checked here
  -- against the committed tree, by the same predicate the form's pre-check used.
  -- The form cannot be trusted with this — `on_auth_user_created` fires on an
  -- `auth.users` insert, and nothing stops a caller putting whatever they like
  -- in `raw_user_meta_data`.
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

  -- ── 3. the leg (R16.1, JV101) ────────────────────────────────────────────
  -- Now read as "which side OF THE PLACEMENT MEMBER", where it used to mean
  -- "which side of the sponsor". Identical when no placement is named, which is
  -- why no existing row's meaning changes.
  v_leg := lower(nullif(btrim(p_payload ->> 'intended_leg'), ''));

  if v_leg is null or v_leg not in ('left', 'right') then
    raise exception 'intended_leg must be left or right, got %',
                    coalesce(quote_literal(p_payload ->> 'intended_leg'), 'null')
      using errcode = 'JV101',
            column  = 'intended_leg',
            hint    = 'Please choose Left or Right.';
  end if;

  -- ── 4a. the mobile number: the login identity (R16.3, JV102) ─────────────
  v_mobile := regexp_replace(coalesce(p_phone, ''), '[^0-9]', '', 'g');

  if exists (select 1 from public.members m where m.mobile = v_mobile) then
    raise exception 'mobile % is already held by a member row', v_mobile
      using errcode = 'JV102',
            column  = 'mobile',
            hint    = 'That mobile number is already registered.';
  end if;

  -- ── 4b. the email: optional, and not an identity (R16.3, JV102) ──────────
  v_email := lower(nullif(btrim(p_payload ->> 'email'), ''));

  if v_email is not null
     and exists (select 1 from public.members m where m.email = v_email) then
    raise exception 'email % is already held by a member row', v_email
      using errcode = 'JV102',
            column  = 'email',
            hint    = 'That email address is already registered.';
  end if;

  -- ── 4c. the declarations ─────────────────────────────────────────────────
  -- Evidence, not a gate. The required checkboxes are the form's rule; both
  -- columns are nullable because every member row that predates this migration
  -- has no answer to record. A payload that says nothing leaves them null rather
  -- than claiming an acceptance that did not happen.
  v_declared := coalesce(lower(btrim(p_payload ->> 'declarations_accepted')), '') in ('true', 't', '1', 'yes');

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
          v_mobile,
          v_email,
          v_sponsor_id,
          v_leg,
          v_placement_id,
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

        if v_constraint = 'members_mobile_unique' then
          raise exception 'mobile % is already held by a member row', v_mobile
            using errcode = 'JV102',
                  column  = 'mobile',
                  hint    = 'That mobile number is already registered.';
        elsif v_constraint = 'members_email_key' then
          raise exception 'email % is already held by a member row', v_email
            using errcode = 'JV102',
                  column  = 'email',
                  hint    = 'That email address is already registered.';
        elsif v_constraint = 'members_pan_unique' then
          -- R14.12, one ID per PAN. New in this file, and it needs its own arm
          -- for the same reason the two above have theirs: without it a duplicate
          -- PAN arrives as a bare 23505 whose message names an index rather than
          -- a field.
          raise exception 'PAN % is already held by a member row',
                          upper(nullif(btrim(p_payload ->> 'pan'), ''))
            using errcode = 'JV105',
                  column  = 'pan',
                  hint    = 'That PAN is already registered to a Jeevon member.';
        elsif v_constraint is distinct from 'members_member_code_key' then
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


-- ############################################################################
-- #  7 — members_immutable_columns: freeze the placement input too           #
-- ############################################################################

-- ----------------------------------------------------------------------------
-- members_immutable_columns — BEFORE UPDATE ON public.members
--
-- Replaced wholesale rather than patched, because a trigger function is one
-- object and there is no way to add a single check to it. Everything here is
-- character for character what 20261128010000_identity_fixes.sql installed —
-- including `email` being absent from the frozen set and `mobile` being in it —
-- with ONE addition:
--
--   * `intended_placement_id` is frozen ONCE ACTIVATED, on JV118.
--
-- WHY FROZEN ONLY AFTER ACTIVATION, AND NOT ALWAYS. Before activation the column
-- is an unused preference: the member has no slot, nothing has been resolved from
-- it, and letting an administrator correct a mis-keyed Placement ID for a member
-- who has not activated yet is a feature rather than a hole. The moment it has
-- been consumed — `resolve_placement` has read it and a slot has been written —
-- editing it would leave the row describing a placement it did not get. That is
-- the same reasoning, and the same trigger branch, as `leg` and
-- `placement_parent_id`.
--
-- It is additionally unreachable from a member session, because the column-level
-- UPDATE grant in block A3 is a WHITELIST: a column nobody granted is a column
-- nobody can write, so `intended_placement_id`, `declarations_accepted_at` and
-- `terms_version` all fail closed for `authenticated` without this file naming
-- them. The trigger covers what grants do not — `postgres`, `service_role`, and
-- any future definer function that forgets to restrict itself.
--
-- `create or replace` and not drop/create: the trigger on `public.members` keeps
-- pointing at it with no DDL, and the function's REVOKEd privileges survive.
--
--   JV110 sponsor_id            JV114 activated_pin
--   JV111 placement_parent_id   JV115 member_code
--   JV112 leg                   JV116 auth_user_id
--   JV113 status                JV117 mobile
--   JV118 intended_placement_id  <- new in this file
-- ----------------------------------------------------------------------------
create or replace function public.members_immutable_columns()
  returns trigger
  language plpgsql
  security definer
  set search_path = ''
as $mlm_members_immutable_columns$
declare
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

  if new.mobile is distinct from old.mobile then
    raise exception 'members.mobile is immutable'
      using errcode = 'JV117',
            column  = 'mobile',
            detail  = 'committed ' || coalesce(old.mobile, 'null')
                      || ', attempted ' || coalesce(new.mobile, 'null'),
            hint    = 'The mobile number is the login identity; it is changed through auth, not here.';
  end if;

  -- `email` is NOT checked here, and its absence is the fix identity_fixes made
  -- rather than an omission. It is an optional profile field a member maintains.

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

    -- NEW in 20261201000000_registration_placement.sql.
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
$mlm_members_immutable_columns$;


-- ############################################################################
-- #  8 — Privileges                                                          #
-- #                                                                          #
-- #  revoke from every role BY NAME, then grant the intended list. Revoking   #
-- #  only `public` is not enough: Supabase's `pg_default_acl` writes per-role  #
-- #  grants into `proacl` at CREATE time, so a `create or replace` of an      #
-- #  existing function keeps its ACL while a brand-new one arrives granted to #
-- #  anon. Both of the new functions below are brand new.                     #
-- ############################################################################

-- PUBLIC — the registration form calls this with no session, exactly as it
-- calls validate_sponsor. These are now the only two anon-callable RPCs.
revoke execute on function public.validate_placement(text, text)
  from public, anon, authenticated, service_role, supabase_auth_admin;
grant  execute on function public.validate_placement(text, text) to anon, authenticated;

-- MEMBER — the tree view's vacant-slot preview uses both overloads.
revoke execute on function public.resolve_placement(uuid, text)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.resolve_placement(uuid, text, uuid)
  from public, anon, authenticated, service_role, supabase_auth_admin;
grant  execute on function public.resolve_placement(uuid, text)       to authenticated;
grant  execute on function public.resolve_placement(uuid, text, uuid) to authenticated;

-- INTERNAL — reachable only from inside another security-definer function.
--
-- `placement_is_eligible` is on this list for the same reason `is_in_subtree` is:
-- it answers a question about the tree's shape for an arbitrary pair of members,
-- which is precisely the oracle the confinement rule exists to withhold. Handing
-- it to `anon` would let a visitor map the company's structure one call at a time.
revoke execute on function public.placement_is_eligible(uuid, uuid)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.register_member(uuid, text, jsonb)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.activate_member_internal(uuid, uuid)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.members_immutable_columns()
  from public, anon, authenticated, service_role, supabase_auth_admin;


-- ############################################################################
-- #  9 — Documentation                                                       #
-- ############################################################################

comment on column public.members.intended_placement_id is
  'The member this registrant asked to sit DIRECTLY under. Optional: NULL means "start the spillover walk at the sponsor", which is the pre-20261201 behaviour. Must be the sponsor themself or inside the sponsor''s downline (placement_is_eligible, JV103). Immutable once activated (JV118).';

comment on column public.members.intended_leg is
  'The side the registrant asked for, OF THE PLACEMENT MEMBER (intended_placement_id) when one is named, otherwise of the sponsor. A preference, not a placement: resolve_placement may seat them deeper down that same side.';

comment on column public.members.declarations_accepted_at is
  'When the registrant accepted the Distributor Agreement and the single-ID declaration. NULL for rows that predate 20261201, and for a payload that did not claim acceptance.';

comment on column public.members.terms_version is
  'The version string of the agreement the registrant was shown. Free text, sent by the client that rendered the links.';

comment on column public.members.pan is
  'Optional, format-checked (members_pan_format) and UNIQUE when present (members_pan_unique) — one Jeevon ID per PAN (R14.12). A duplicate surfaces as JV105.';
