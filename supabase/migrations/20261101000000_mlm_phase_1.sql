-- ============================================================================
-- Jeevon — MLM Phase 1
--
-- ONE migration file holds every Phase 1 database object (Requirement 3.1):
-- tables, constraints, indexes, security-definer helpers, invariant triggers,
-- row-level security policies and the KYC storage bucket.
--
-- Apply it with the project's own runner, which wraps the whole file in a single
-- transaction so a failure applies nothing:
--
--   npm run db:migrate -- supabase/migrations/20261101000000_mlm_phase_1.sql
--   npm run db:migrate -- supabase/migrations/20261101000000_mlm_phase_1.sql --dry-run
--
-- The default target is TEST_DATABASE_URL. Production requires naming
-- DATABASE_URL and passing --confirm-production, which is two deliberate acts.
--
-- Safe to re-run (Requirement 3.10). Every statement is guarded:
-- `create table if not exists`, `create index if not exists`, `create or replace`
-- for functions, `drop policy if exists` before `create policy`, and
-- `pg_constraint` lookups before `alter table ... add constraint`. A second
-- application reaches the identical state, without error, and touches no row
-- written between the two applications.
--
-- This file does not name either of the two pre-existing storefront tables from
-- 20261020000000_init.sql anywhere. Requirement 3.12 — their columns,
-- constraints, indexes, policies and row counts are unchanged by this migration
-- — is satisfied by omission rather than by care.
--
-- Naming note (design Decision 9): the requirements document calls the placement
-- leg column `position`, which is a reserved word in the SQL standard and needs
-- double quoting at every single occurrence. The design renamed it. The mapping
-- is:
--
--   requirements `members.position`          -> shipped `members.leg`
--   requirements `members.intended_position` -> shipped `members.intended_leg`
--
-- Every acceptance criterion naming the old spelling applies verbatim to the new
-- one. There is exactly one spelling per concept in this file.
--
-- File layout. The blocks are filled by separate tasks and are appended to, never
-- rewritten, so the banners below are load-bearing:
--
--   BLOCK A1 — SCHEMA      tables, constraints, indexes            (task 2.1)
--   BLOCK A2 — BEHAVIOUR   helpers, triggers, registration, seeds  (task 3.x)
--   BLOCK A3 — RLS         grants and row-level security policies  (task 4.x)
--   BLOCK A4 — KYC         storage bucket and object policies      (task 5.x)
-- ============================================================================


-- ############################################################################
-- #                                                                          #
-- #  BLOCK A1 — SCHEMA: tables, constraints and indexes      (task 2.1)      #
-- #                                                                          #
-- #  Tables, CHECK constraints, foreign keys and indexes only. No trigger,    #
-- #  no function, no policy, no grant, no seed row — those are A2/A3/A4.      #
-- #                                                                          #
-- ############################################################################

-- gen_random_uuid() is built into Postgres 13+. pgcrypto is therefore best
-- effort: the existing init migration already enables it, and a test database
-- whose role cannot create extensions must not fail the whole migration here.
do $mlm_pgcrypto$
begin
  create extension if not exists pgcrypto;
exception
  when others then
    raise notice 'pgcrypto not installed (%); relying on the built-in gen_random_uuid()', sqlerrm;
end
$mlm_pgcrypto$;


-- ----------------------------------------------------------------------------
-- members
--
-- One row per registered person. Registration writes a lead — `status`
-- 'inactive', no placement, no PIN. Activation writes a tree slot. The two shape
-- CHECKs below are what make that separation structural rather than a convention
-- the application has to remember.
--
-- `activated_pin` has no foreign key yet: it points at `epins`, which points
-- back here, so the reference is added by a guarded ALTER TABLE once both tables
-- exist (Requirement 3.9).
-- ----------------------------------------------------------------------------
create table if not exists public.members (
  id                   uuid primary key default gen_random_uuid(),

  -- R3.2 / Property 11: 'JEE' + exactly six digits, so exactly nine characters.
  member_code          text not null
                         constraint members_member_code_key unique
                         constraint members_member_code_format
                           check (member_code ~ '^JEE[0-9]{6}$'),

  -- R4.3: the login this member signs in with. RESTRICT, because deleting an
  -- auth user out from under a placed member would orphan a tree node.
  auth_user_id         uuid not null
                         constraint members_auth_user_id_key unique
                         constraint members_auth_user_id_fkey
                           references auth.users (id) on delete restrict,

  full_name            text not null
                         constraint members_full_name_length
                           check (length(btrim(full_name)) >= 2),

  -- R3.3: digits only, 7 to 15 inclusive. THE LOGIN IDENTITY: `register_member`
  -- (task 3.4) derives it from `auth.users.phone` — the number GoTrue sent the
  -- OTP to — by stripping every non-digit, so an E.164 `+919876543210` is stored
  -- as twelve digits and lands inside this CHECK.
  --
  -- Uniqueness is added by 20261128000000_phone_auth.sql as the
  -- `members_mobile_unique` index rather than declared here, because this table
  -- predates phone authentication and the column is `create table if not
  -- exists` — a constraint added inline would never reach an existing database.
  mobile               text not null
                         constraint members_mobile_format
                           check (mobile ~ '^[0-9]{7,15}$'),

  -- An OPTIONAL profile field, and nothing more: no OTP is sent to it and
  -- nothing authenticates against it. Unique when present, which with nulls
  -- treated as distinct means "any number of members with no email, no two
  -- sharing one".
  --
  -- The NOT NULL below is dropped by 20261128000000_phone_auth.sql, for the same
  -- `if not exists` reason as the mobile index. On a database that has had both
  -- files applied this column is nullable.
  email                text not null
                         constraint members_email_key unique,

  -- Optional profile. Nothing here carries authority; all of it is the
  -- registrant's own data and all of it is member-updatable in block A3.
  father_name          text,
  mother_name          text,
  occupation           text,
  address              text,
  city                 text,
  state                text,
  bank_name            text,
  bank_account         text,
  nominee_name         text,
  nominee_relation     text,
  nominee_dob          date,

  gender               text
                         constraint members_gender_values
                           check (gender is null or gender in ('male', 'female', 'other')),

  marital_status       text
                         constraint members_marital_status_values
                           check (marital_status is null
                                  or marital_status in ('single', 'married', 'other')),

  -- R14.14: members must be 18 or older. `current_date` inside a CHECK is
  -- deliberate and bounded: it is evaluated per write, never re-evaluated
  -- against existing rows, so an aging row never becomes invalid.
  dob                  date
                         constraint members_dob_adult
                           check (dob is null or dob <= current_date - interval '18 years'),

  -- R14.13 / R14.12 / IFSC: null is allowed, a present value must be well formed.
  pincode              text
                         constraint members_pincode_format
                           check (pincode is null or pincode ~ '^[0-9]{6}$'),
  pan                  text
                         constraint members_pan_format
                           check (pan is null or pan ~ '^[A-Z]{5}[0-9]{4}[A-Z]$'),
  bank_ifsc            text
                         constraint members_bank_ifsc_format
                           check (bank_ifsc is null or bank_ifsc ~ '^[A-Z]{4}0[A-Z0-9]{6}$'),

  -- R1.6: who referred this member. Written once by `register_member`, frozen
  -- afterwards by the `members_immutable_columns` trigger in block A2.
  sponsor_id           uuid
                         constraint members_sponsor_id_fkey
                           references public.members (id) on delete restrict,

  -- The leg the registrant ASKED for. A preference, not a placement: spillover
  -- (task 3.3) may seat them deeper in that same leg.
  intended_leg         text
                         constraint members_intended_leg_values
                           check (intended_leg is null or intended_leg in ('left', 'right')),

  -- The binary tree edge. Both columns are null until activation and frozen
  -- afterwards by `members_immutable_columns` (R1.7).
  --
  -- `leg` is the column the requirements document calls by the SQL-reserved
  -- spelling; design Decision 9 renamed it, and `intended_leg` above is the
  -- renamed `intended_position`. See the naming note in this file's header. If
  -- you are reading the two documents side by side, that is the only difference.
  placement_parent_id  uuid
                         constraint members_placement_parent_id_fkey
                           references public.members (id) on delete restrict,
  leg                  text
                         constraint members_leg_values
                           check (leg is null or leg in ('left', 'right')),

  -- R3.4. `status` is additionally frozen by a trigger in task 3.2 — it may only
  -- change inside a function that sets the transaction-local `jeevon.status_write`
  -- flag, which is what keeps `activate_member` the only activator (R16.10).
  status               text not null default 'inactive'
                         constraint members_status_values
                           check (status in ('inactive', 'active', 'blocked')),

  -- The consumed E-PIN. FK added by ALTER below; uniqueness by partial index.
  activated_pin        uuid,
  activated_at         timestamptz,

  -- R6.10. Drives the KYC upload and delete policies in block A4.
  kyc_status           text not null default 'pending'
                         constraint members_kyc_status_values
                           check (kyc_status in ('pending', 'submitted', 'verified')),

  created_at           timestamptz not null default now(),

  -- ==========================================================================
  -- Table-level CHECKs (R3.13): every invariant that depends only on the values
  -- of this one row. Anything needing another row or a previous value is a
  -- unique index or a trigger instead.
  -- ==========================================================================

  -- R1.1 / Property 3. An active member is a placed member holding a consumed
  -- PIN. Strict, and deliberately so.
  --
  -- Known and accepted consequence: combined with `members_not_own_parent`,
  -- "active with no placement parent" is unreachable, so the network cannot be
  -- rooted by an active member. It is rooted by a permanently `inactive` seed
  -- member instead (task 3.6). That is the design's answer, not an oversight.
  constraint members_active_shape
    check (status <> 'active'
           or (placement_parent_id is not null
               and leg is not null
               and activated_pin is not null
               and activated_at is not null)),

  -- R1.2 / Property 8. An inactive member holds no slot and no PIN.
  -- `activated_at` is not named here: the design lists exactly these three
  -- columns, and `activated_at` is unreachable without `activated_pin` anyway.
  constraint members_inactive_shape
    check (status <> 'inactive'
           or (placement_parent_id is null
               and leg is null
               and activated_pin is null)),

  -- R1.11. Nobody sponsors themselves.
  constraint members_not_own_sponsor
    check (sponsor_id is null or sponsor_id <> id),

  -- R1.10, the self case. The general cycle case needs an upward walk, so it is
  -- the `members_no_placement_cycle` trigger in block A2.
  constraint members_not_own_parent
    check (placement_parent_id is null or placement_parent_id <> id)
);


-- ----------------------------------------------------------------------------
-- epins
--
-- One row per E-PIN. A PIN is generated into Admin Stock (`owner_member_id`
-- null), allocated or transferred to a member, and consumed exactly once at
-- activation. `status` moves only forward, enforced by
-- `epins_status_transition_guard` in block A2 (R1.9).
-- ----------------------------------------------------------------------------
create table if not exists public.epins (
  id               uuid primary key default gen_random_uuid(),

  -- R3.6 / Property 12: exactly ten digits, unique. Frozen by
  -- `epins_immutable_columns` in block A2 (R1.8).
  pin_code         text not null
                     constraint epins_pin_code_key unique
                     constraint epins_pin_code_format
                       check (pin_code ~ '^[0-9]{10}$'),

  -- Free text, set per generated batch.
  package          text,

  -- R3.6.
  amount           numeric(10, 2) not null default 2999.00
                     constraint epins_amount_positive check (amount > 0),

  -- R3.6.
  status           text not null default 'unused'
                     constraint epins_status_values
                       check (status in ('unused', 'used', 'blocked', 'expired')),

  -- NULL owner means Admin Stock.
  owner_member_id  uuid
                     constraint epins_owner_member_id_fkey
                       references public.members (id) on delete restrict,

  -- The member who consumed it. Frozen once non-null (R1.9).
  used_by          uuid
                     constraint epins_used_by_fkey
                       references public.members (id) on delete restrict,

  -- The administrator who generated it. SET NULL, because losing the generator's
  -- login must not delete the audit row.
  generated_by     uuid
                     constraint epins_generated_by_fkey
                       references auth.users (id) on delete set null,

  -- The generation batch. Frozen by `epins_immutable_columns` (R1.8).
  batch_id         uuid not null,

  -- R3.6: NULL means it never expires.
  expiry_date      date,

  created_at       timestamptz not null default now(),
  used_at          timestamptz,

  -- Property 1. A used PIN always records who consumed it and when.
  constraint epins_used_shape
    check (status <> 'used' or (used_by is not null and used_at is not null)),

  -- The converse: a PIN that is unused, blocked or expired can never carry a
  -- consumer. Together with the guard trigger this is what makes "consumed
  -- exactly once" a state invariant and not just a transition rule.
  constraint epins_unused_shape
    check (status = 'used' or (used_by is null and used_at is null))
);


-- ----------------------------------------------------------------------------
-- pin_history — append-only audit trail
--
-- Rows are written by the `epins_write_history` trigger (block A2), never by an
-- RPC and never by a client. That is what makes "every lifecycle event has a
-- history row" a database guarantee. Updates and deletes are rejected by
-- `pin_history_append_only` (R1.12).
-- ----------------------------------------------------------------------------
create table if not exists public.pin_history (
  id           uuid primary key default gen_random_uuid(),

  -- R3.7. RESTRICT: an E-PIN cannot be deleted out from under its own history.
  pin_id       uuid not null
                 constraint pin_history_pin_id_fkey
                   references public.epins (id) on delete restrict,

  -- R3.7.
  action       text not null
                 constraint pin_history_action_values
                   check (action in ('generated', 'allocated', 'transferred',
                                     'used', 'blocked', 'expired')),

  from_member  uuid
                 constraint pin_history_from_member_fkey
                   references public.members (id) on delete restrict,
  to_member    uuid
                 constraint pin_history_to_member_fkey
                   references public.members (id) on delete restrict,

  -- The acting session. SET NULL for the same reason as `epins.generated_by`.
  by_user      uuid
                 constraint pin_history_by_user_fkey
                   references auth.users (id) on delete set null,

  note         text,

  -- R13.6: the ordering key for the admin trace view.
  created_at   timestamptz not null default now()
);


-- ----------------------------------------------------------------------------
-- pin_requests
--
-- A member asks the administrator for N E-PINs. R11.3 — at most one pending
-- request per member — is enforced by a partial unique index below, not by a
-- read-then-write check that two concurrent requests could both pass.
-- ----------------------------------------------------------------------------
create table if not exists public.pin_requests (
  id          uuid primary key default gen_random_uuid(),

  member_id   uuid not null
                constraint pin_requests_member_id_fkey
                  references public.members (id) on delete restrict,

  -- R3.8: 1 to 100 inclusive.
  count       int not null
                constraint pin_requests_count_range check (count between 1 and 100),

  -- R3.8.
  status      text not null default 'pending'
                constraint pin_requests_status_values
                  check (status in ('pending', 'approved', 'rejected')),

  created_at  timestamptz not null default now(),

  -- R3.8: nullable, no default. Set when an administrator decides.
  handled_at  timestamptz,
  handled_by  uuid
                constraint pin_requests_handled_by_fkey
                  references auth.users (id) on delete set null
);


-- ----------------------------------------------------------------------------
-- wallet_transactions — read-only in Phase 1
--
-- The table exists so the dashboard's wallet placeholder reads a real relation
-- and so Phase 2 commission logic has somewhere to write. Phase 1 writes no row
-- and block A3 grants no write path (R3.15, R21.x).
-- ----------------------------------------------------------------------------
create table if not exists public.wallet_transactions (
  id          uuid primary key default gen_random_uuid(),

  member_id   uuid not null
                constraint wallet_transactions_member_id_fkey
                  references public.members (id) on delete restrict,

  -- R3.15.
  type        text not null
                constraint wallet_transactions_type_values check (type in ('credit', 'debit')),

  -- R3.15: zero is rejected. A transaction that moves nothing is a bug.
  amount      numeric(12, 2) not null
                constraint wallet_transactions_amount_nonzero check (amount <> 0),

  note        text,
  created_at  timestamptz not null default now()
);


-- ----------------------------------------------------------------------------
-- admin_users
--
-- Membership of this table IS the administrator role; `is_admin()` (task 3.1)
-- reads nothing else. CASCADE, because an administrator whose login is gone is
-- not an administrator. The idempotent seed is task 3.6 (R4.5).
-- ----------------------------------------------------------------------------
create table if not exists public.admin_users (
  auth_user_id  uuid primary key
                  constraint admin_users_auth_user_id_fkey
                    references auth.users (id) on delete cascade,
  created_at    timestamptz not null default now()
);


-- ----------------------------------------------------------------------------
-- member_lookup_log — rate-limit ledger (design Decision 7)
--
-- The seventh table, beyond the six Requirement 3.1 enumerates. It exists
-- because R5.16's "at most N lookups within ANY 60-second window" is a sliding
-- window, which cannot be expressed in a row-level security policy, and because
-- `inet_client_addr()` inside a PostgREST call returns the pooler's address
-- rather than the visitor's.
--
-- One row per Member ID lookup attempt — hits and misses alike, written before
-- the result is computed, so a throttled caller learns nothing. No member data,
-- no `id` column, and block A3 gives it no policies at all, so no role can read
-- it directly; only the lookup functions touch it.
-- ----------------------------------------------------------------------------
create table if not exists public.member_lookup_log (
  caller_key  text not null,
  at          timestamptz not null default now()
);


-- ----------------------------------------------------------------------------
-- The circular reference (R3.9)
--
-- `members.activated_pin` -> `epins(id)` and `epins.owner_member_id` /
-- `epins.used_by` -> `members(id)`. One of the two directions has to be added
-- after both tables exist, and `members` is created first, so it is this one.
--
-- Guarded on `pg_constraint`, so a second application of this file is a silent
-- no-op rather than a duplicate-object error (R3.10).
-- ----------------------------------------------------------------------------
do $mlm_activated_pin_fkey$
begin
  if not exists (
    select 1
      from pg_constraint
     where conname = 'members_activated_pin_fkey'
       and conrelid = 'public.members'::regclass
  ) then
    alter table public.members
      add constraint members_activated_pin_fkey
      foreign key (activated_pin) references public.epins (id) on delete restrict;
  end if;
end
$mlm_activated_pin_fkey$;


-- ----------------------------------------------------------------------------
-- Indexes (R3.11)
--
-- `members.member_code`, `members.email` and `epins.pin_code` are already
-- indexed by their UNIQUE constraints, so they are not repeated here. So is
-- `members.mobile`, by the `members_mobile_unique` index in
-- 20261128000000_phone_auth.sql.
-- ----------------------------------------------------------------------------

-- Lookup, filter and tree-walk paths.
create index if not exists members_sponsor_idx            on public.members (sponsor_id);
create index if not exists members_status_idx             on public.members (status);
create index if not exists members_placement_parent_idx   on public.members (placement_parent_id);
create index if not exists members_auth_user_idx          on public.members (auth_user_id);
create index if not exists epins_owner_idx                on public.epins (owner_member_id);
create index if not exists epins_status_idx               on public.epins (status);
create index if not exists epins_batch_idx                on public.epins (batch_id);
create index if not exists pin_history_pin_idx            on public.pin_history (pin_id, created_at);
create index if not exists pin_requests_member_idx        on public.pin_requests (member_id);
create index if not exists wallet_transactions_member_idx on public.wallet_transactions (member_id);

-- Decision 7: the sliding-window count reads the newest rows for one caller.
create index if not exists member_lookup_log_caller_idx
  on public.member_lookup_log (caller_key, at desc);

-- ============================================================================
-- members_slot_unique — the single most consequential object in this schema.
--
-- R1.3 / Property 4: one member per slot, where a slot is a (parent, leg) pair.
--
-- It is filtered ONLY on both columns being non-null. It is deliberately NOT
-- filtered on `status`, and that must never be "tidied up":
--
--   * A `blocked` member keeps their slot (R1.3, R20.8). Adding
--     `and status = 'active'` would let a new activation land on top of a
--     blocked member, silently giving one slot two occupants.
--   * This index — not any application-level check — is what makes two
--     concurrent activations unable to pick the same slot. Under READ COMMITTED
--     a unique index is the only mechanism in Postgres that can refuse a
--     *predicate* conflict between two uncommitted transactions; a SELECT-then-
--     INSERT cannot, because neither transaction sees the other's row.
--
-- The `placement_parent_id is not null and leg is not null` filter is what lets
-- unlimited unplaced (inactive) members coexist: null slots are simply outside
-- the index.
-- ============================================================================
create unique index if not exists members_slot_unique
  on public.members (placement_parent_id, leg)
  where placement_parent_id is not null and leg is not null;

-- R1.4 / Property 1: one member per consumed E-PIN. The backstop behind
-- `activate_member`'s conditional UPDATE, not the primary mechanism.
create unique index if not exists members_activated_pin_unique
  on public.members (activated_pin)
  where activated_pin is not null;

-- R11.3: at most one pending request per member, structurally. A member may
-- hold any number of approved or rejected requests.
create unique index if not exists pin_requests_one_pending_per_member
  on public.pin_requests (member_id)
  where status = 'pending';

-- ---------------------------------------------------------------- END BLOCK A1


-- ############################################################################
-- #                                                                          #
-- #  BLOCK A2 — BEHAVIOUR: helpers, triggers, registration, seeds            #
-- #                                                                          #
-- #  PLACEHOLDER — filled by task 3 (3.1 through 3.6). Append below this      #
-- #  banner; do not edit block A1.                                           #
-- #                                                                          #
-- #    3.1  security-definer helpers: is_admin, current_member_id,            #
-- #         current_member_status, is_blocked, kyc_object_count               #
-- #    3.2  members invariant triggers: members_immutable_columns,            #
-- #         members_require_consumed_pin, members_no_placement_cycle          #
-- #    3.3  epins triggers and resolve_placement                              #
-- #    3.4  register_member and the on_auth_user_created trigger              #
-- #    3.5  pin_history_append_only                                          #
-- #    3.6  idempotent seeds: the root member and the administrator           #
-- #                                                                          #
-- ############################################################################

-- ============================================================================
-- 3.1 — The five security-definer helpers
--
-- WHY THEY EXIST (design Decision 6). Three of the five answer a question about
-- the CALLER'S OWN `members` row: which row is it, what is its status, and is it
-- `blocked`. R5.17 needs that answer inside the `members` policies themselves —
-- but a policy on `members` that subqueries `members` re-enters its own policy
-- and Postgres aborts the statement with SQLSTATE 42P17, "infinite recursion
-- detected in policy for relation members".
--
-- A `security definer` function owned by the table owner does not apply the
-- caller's row policies to its own queries, so the read happens outside RLS and
-- there is no re-entry. That is the whole trick, and it is why every policy in
-- block A3 can be written `using (not public.is_blocked() and <ownership>)`
-- without recursion. `kyc_object_count` is the same pattern one table over: a
-- policy on `storage.objects` that counted `storage.objects` would recurse
-- identically (design Decision 10).
--
-- FIVE PROPERTIES SHARED BY ALL FIVE, each of which is load-bearing:
--
--   1. `security definer` — the read bypasses the caller's policies. Without it
--      there is no point to any of this.
--   2. `stable` — Postgres evaluates the call once per statement instead of once
--      per row. A `volatile` helper in a policy would re-query `members` for
--      every candidate row of every scan.
--   3. `set search_path = ''` — the standard hardening for a definer function. An
--      empty path means no schema is searched implicitly, so a caller who creates
--      `pg_temp.members` or their own `members` cannot make a function that runs
--      as `postgres` read their table instead of ours. The cost is that EVERY
--      object reference below must be schema-qualified, including the operators'
--      home schema for `pg_catalog`; bare `members`, bare `uid()` or an unqualified
--      cast to a non-built-in type would fail at runtime.
--   4. `(select auth.uid())` rather than `auth.uid()` — the same InitPlan
--      convention block A3 uses, so the sub-select is evaluated once.
--   5. `execute` revoked from `public`, then granted by name. `public` means
--      every role present and future; revoking first and granting explicitly is
--      what keeps a definer function from being a privilege-escalation gadget for
--      a role nobody considered.
--
-- NULL DISCIPLINE. "No session" is not an error condition here — it is the
-- ordinary state of every anonymous page load, and these functions are called
-- from policies that anonymous requests hit. So `auth.uid()` being null must
-- produce `false` / null, never an exception:
--
--   * `is_admin()` returns false, not null (R4.4). `exists` is never null, which
--     is why it is written as `exists` and not as a count comparison.
--   * `current_member_id()` / `current_member_status()` return null — there is
--     genuinely no answer, and null is the honest one.
--   * `is_blocked()` returns false for BOTH "no session" and "session with no
--     `members` row". The second case is not a technicality: the owner's own
--     administrator login has no `members` row by design (its authority comes
--     from `admin_users`), so a helper that treated an absent member as blocked
--     would lock the administrator out of the admin console on day one.
-- ============================================================================


-- ----------------------------------------------------------------------------
-- is_admin() — R4.4
--
-- Membership of `admin_users` IS the administrator role; this function reads
-- nothing else. Three required outcomes, all from one `exists`:
--
--   uid in admin_users      -> true
--   uid not in admin_users  -> false
--   no session (uid null)   -> false, WITHOUT raising
--
-- The third falls out of `auth_user_id = null` being unknown for every row, so
-- the `exists` is false. Written as `exists` rather than `count(*) > 0` or
-- `uid in (select ...)` because `exists` cannot return null, and R4.4 asks for
-- boolean false rather than a null the caller would have to coalesce.
--
-- Granted to `anon` as well as `authenticated`: the storage SELECT policy in
-- block A4 and several admin-gated functions call it on requests that may carry
-- no session, and a permission error there would be an error where R4.4 demands
-- a false.
-- ----------------------------------------------------------------------------
create or replace function public.is_admin()
  returns boolean
  language sql
  stable
  security definer
  set search_path = ''
as $mlm_is_admin$
  select exists (
    select 1
      from public.admin_users a
     where a.auth_user_id = (select auth.uid())
  )
$mlm_is_admin$;


-- ----------------------------------------------------------------------------
-- current_member_id()
--
-- The caller's `members.id`, or null when the session maps to no member row.
--
-- `members.auth_user_id` is UNIQUE and NOT NULL (R4.3), so the lookup returns at
-- most one row and no `limit` is needed for correctness. Its value to block A3 is
-- that it removes the `auth_user_id -> id` join from every other table's policy:
-- `epins`, `pin_history`, `pin_requests` and `wallet_transactions` all key on
-- `members.id`, and without this helper each of their policies would carry its
-- own subquery against `members` — four more chances to write a recursive one.
-- ----------------------------------------------------------------------------
create or replace function public.current_member_id()
  returns uuid
  language sql
  stable
  security definer
  set search_path = ''
as $mlm_current_member_id$
  select m.id
    from public.members m
   where m.auth_user_id = (select auth.uid())
$mlm_current_member_id$;


-- ----------------------------------------------------------------------------
-- current_member_status()
--
-- The caller's `members.status` — one of `inactive`, `active`, `blocked` per the
-- `members_status_values` CHECK — read outside RLS, or null when the session maps
-- to no member row.
--
-- Deliberately a separate function from `is_blocked()` rather than an inlined
-- subquery inside it: `session_state()` (task 3.5) has to REPORT a `blocked`
-- status rather than act on it, so the raw status needs its own recursion-free
-- accessor.
-- ----------------------------------------------------------------------------
create or replace function public.current_member_status()
  returns text
  language sql
  stable
  security definer
  set search_path = ''
as $mlm_current_member_status$
  select m.status
    from public.members m
   where m.auth_user_id = (select auth.uid())
$mlm_current_member_status$;


-- ----------------------------------------------------------------------------
-- is_blocked() — R5.17, R5.12
--
-- The recursion-free basis of the whole blocking story. Every member-facing
-- policy in block A3 is `using (not public.is_blocked() and <ownership test>)`,
-- and every member-facing RPC begins with `assert_member_not_blocked()`.
--
-- Because this reads LIVE TABLE STATE and not a JWT claim, a session established
-- BEFORE the block stops reading data the moment the block commits — which is
-- exactly what R5.17 asks for and what a claim-based check could not deliver
-- until the next token refresh.
--
-- The `coalesce` is the contract, not a formality. Three cases collapse to false:
--
--   status = 'blocked'        -> true
--   status in (inactive, active) -> false
--   no session, or a session with no `members` row -> null = 'blocked' is null,
--                                                    coalesced to FALSE
--
-- Returning true for an absent member would be the safer-looking default and the
-- wrong one: the administrator's login has no `members` row, so `not is_blocked()`
-- would be false for the owner and the admin console would deny itself. Anonymous
-- requests are likewise not "blocked" — they are simply unauthenticated, and the
-- ownership half of each policy is what returns them zero rows (R5.13).
-- ----------------------------------------------------------------------------
create or replace function public.is_blocked()
  returns boolean
  language sql
  stable
  security definer
  set search_path = ''
as $mlm_is_blocked$
  select coalesce(public.current_member_status() = 'blocked', false)
$mlm_is_blocked$;


-- ----------------------------------------------------------------------------
-- kyc_object_count(uuid) — design Decision 10
--
-- Counts the objects already stored under one auth uid's prefix in the private
-- `kyc` bucket, so the INSERT policy in block A4 can enforce the 10-file cap with
-- `public.kyc_object_count((select auth.uid())) < 10`.
--
-- The cap is the one KYC limit that cannot live in bucket configuration: size and
-- MIME type are bucket columns, but "at most ten" is a count, and a policy on
-- `storage.objects` whose `with check` counted `storage.objects` would recurse
-- exactly as Decision 6 describes. Hence a definer counter.
--
-- WHY plpgsql AND NOT sql. This function is created HERE, in block A2, while the
-- `kyc` bucket is created later in block A4 of the same file — and `storage` is
-- not ours. The handler makes two absences return 0 instead of raising:
--
--   * no `kyc` BUCKET ROW yet — already harmless, since a bucket that holds no
--     objects simply matches no rows; the count is 0 with no handler needed.
--   * no `storage.objects` TABLE at all — on a stripped database this would raise
--     42P01 at first execution. `undefined_table` is caught and reported as 0, so
--     block A4's policies and task 5.x can be reasoned about without this helper
--     being a hard dependency on the Storage extension being installed.
--
-- The prefix test is `name like p_uid::text || '/%'`, matching the
-- `{auth_user_id}/{uuid}.{ext}` path convention. A uuid rendered as text contains
-- only hex digits and hyphens, so it can carry no `%` or `_` metacharacter — the
-- pattern is an exact prefix match and stays index-usable, with no escaping to
-- get wrong. A null `p_uid` makes the pattern null, matches nothing, and returns
-- 0 rather than counting the whole bucket.
-- ----------------------------------------------------------------------------
create or replace function public.kyc_object_count(p_uid uuid)
  returns integer
  language plpgsql
  stable
  security definer
  set search_path = ''
as $mlm_kyc_object_count$
declare
  v_count integer;
begin
  select count(*)::integer
    into v_count
    from storage.objects o
   where o.bucket_id = 'kyc'
     and o.name like p_uid::text || '/%';

  return coalesce(v_count, 0);
exception
  when undefined_table then
    -- Storage is not installed on this database. Zero objects is the truthful
    -- answer, and it keeps block A4 from failing closed for the wrong reason.
    return 0;
end
$mlm_kyc_object_count$;


-- ----------------------------------------------------------------------------
-- Execute privileges on the five helpers
--
-- The grant list per helper is the design's Security-definer helpers table:
--
--   is_admin()                anon, authenticated — called on requests that may
--                             carry no session, where R4.4 requires false and not
--                             a permission error
--   current_member_id()       authenticated — meaningless without a session
--   current_member_status()   authenticated — likewise
--   is_blocked()              anon, authenticated — appears in policies that
--                             anonymous requests evaluate
--   kyc_object_count(uuid)    authenticated — only an uploader's own policy needs it
--
-- `postgres` owns all five and needs no grant. `service_role` is absent on
-- purpose: it bypasses row-level security, so it never evaluates a policy that
-- calls these, and a definer function that reads `members` outside RLS is not
-- something to hand out for no reason.
--
-- WHY EACH REVOKE NAMES ROLES AND NOT JUST `public`. `revoke ... from public`
-- alone is NOT sufficient on a real Supabase database, and finding that out is
-- why this block looks heavier than the design's one-line description.
--
-- Postgres's built-in default is EXECUTE to `PUBLIC`, which `revoke ... from
-- public` removes. But a Supabase instance also carries
--
--     alter default privileges in schema public
--       grant execute on functions to anon, authenticated, service_role;
--
-- recorded in `pg_default_acl` (objtype `f`, schema `public`, twice over — once
-- by `postgres` and once by `supabase_admin`). Those are per-role grants written
-- into `proacl` at CREATE time, not the `PUBLIC` pseudo-role, so revoking
-- `public` does not touch them. Applied with only the `public` revoke, all five
-- helpers came out on production granted to `anon, authenticated, service_role`
-- — `current_member_id()` and `kyc_object_count()` included, neither of which
-- the design grants to `anon` or `service_role`. `jeevon_test`, which has no
-- such default privileges, came out correct, so the two databases disagreed.
--
-- Naming the roles makes the final ACL a property of this file instead of a
-- property of whichever defaults the target instance happens to carry. The order
-- is revoke-everything-then-grant-the-list, so the result is the same whether or
-- not the function already existed and whatever the defaults add.
--
-- Every statement here is idempotent: revoking an absent privilege and granting
-- a held one both succeed and leave `proacl` byte-identical, which is what keeps
-- a second application of this file a no-op.
-- ----------------------------------------------------------------------------
revoke execute on function public.is_admin()
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.current_member_id()
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.current_member_status()
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.is_blocked()
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.kyc_object_count(uuid)
  from public, anon, authenticated, service_role, supabase_auth_admin;

grant  execute on function public.is_admin()              to anon, authenticated;
grant  execute on function public.current_member_id()     to authenticated;
grant  execute on function public.current_member_status() to authenticated;
grant  execute on function public.is_blocked()            to anon, authenticated;
grant  execute on function public.kyc_object_count(uuid)  to authenticated;


-- ============================================================================
-- 3.2 — The three `members` invariant triggers
--
-- WHAT THESE THREE ARE FOR. Block A1 already carries every invariant a single
-- row can state by itself: `members_active_shape`, `members_inactive_shape`,
-- `members_not_own_sponsor`, `members_not_own_parent`, `members_slot_unique`
-- and `members_activated_pin_unique`. What a CHECK constraint cannot do is
--
--   * compare a row against ITS OWN COMMITTED VALUE      -> immutability (R1.6, R1.7)
--   * read ANOTHER TABLE                                  -> the E-PIN half of R1.1 (R1.13)
--   * follow a chain of rows                              -> the general cycle case (R1.10)
--
-- Those are the three triggers below, in that order. Everything they enforce
-- holds for every write path — anon key, member session, administrator session,
-- a `security definer` RPC and direct service-role SQL — because neither a
-- CHECK nor a trigger is bypassed by any role (R1.15). The one documented
-- escape remains an operational prohibition rather than a technical control: a
-- superuser can `alter table ... disable trigger` or set
-- `session_replication_role = replica`. That is written down in the design's
-- trigger table on purpose, so it is a known rule rather than an unexamined
-- assumption.
--
-- WHY `security definer` ON A TRIGGER FUNCTION. `members_no_placement_cycle`
-- and `members_require_consumed_pin` read rows the caller is not entitled to
-- see: an upward walk crosses other members' rows, and the E-PIN check reads
-- `epins`. Under block A3's policies a member-issued `UPDATE` running those
-- reads as the member would see nothing and both guards would silently pass.
-- Running as the owner is what makes them true invariants instead of
-- invariants-when-the-caller-happens-to-have-read-access. `set search_path = ''`
-- is the matching hardening, exactly as for the 3.1 helpers, so every object
-- reference below is schema-qualified.
--
-- NO-OP REWRITES ARE PERMITTED, AND THAT IS LOAD-BEARING (R1.7). PostgREST and
-- any ORM happily send every column of a row on a profile edit, so
-- `update members set leg = leg, sponsor_id = sponsor_id, ... where id = $1`
-- is the NORMAL shape of an ordinary update, not an abuse. Every test below is
-- therefore `new.x is distinct from old.x` — a comparison of VALUES — and never
-- "did this column appear in the SET list", which plpgsql cannot ask anyway.
-- `is distinct from` rather than `<>` because `<>` is null for a null operand
-- and `if null then` is a silent pass, which would let null -> null and, worse,
-- a frozen column be cleared to null without complaint.
--
-- ONE ERROR CODE PER COLUMN (design's error taxonomy, the `JV11x` row). Eight
-- columns, eight codes, so a rejection names the column by SQLSTATE and not
-- only by message text:
--
--   JV110  sponsor_id           JV114  activated_pin
--   JV111  placement_parent_id  JV115  member_code
--   JV112  leg                  JV116  auth_user_id
--   JV113  status               JV117  email
--
-- Each also sets the error's COLUMN field, so a client that prefers the
-- structured field over the five-character code gets the same answer.
-- ============================================================================


-- ----------------------------------------------------------------------------
-- members_immutable_columns — BEFORE UPDATE ON public.members (R1.6, R1.7, R16.10)
--
-- Three classes of frozen column, each frozen for a different reason.
--
-- ALWAYS FROZEN: `sponsor_id`, `member_code`, `auth_user_id`, `email`.
--   `sponsor_id` is R1.6 verbatim, and it is the one that matters commercially:
--   the sponsor chain is what Phase 2 pays commission against, so a mutable
--   `sponsor_id` would make history rewritable. `member_code` is the public
--   identity every other member types into a transfer or a sponsor field;
--   `auth_user_id` is the join to the login; `email` is unique and is what a
--   password reset is sent to. Re-pointing any of the three at another row is
--   account takeover expressed as an UPDATE.
--
-- FROZEN ONCE ACTIVATED: `placement_parent_id`, `leg`, `activated_pin`.
--   R1.7 defines activated for this purpose exactly — `activated_pin is not
--   null`, OR status in (`active`, `blocked`) with a non-null `leg`. The second
--   arm is not redundant: `blocked` is reachable for a member who holds a slot,
--   and R1.3 says a blocked member keeps that slot, so the placement of a
--   blocked row has to be as frozen as an active one's. Before activation these
--   columns are null and `activate_member` fills them in one statement, which is
--   permitted because the OLD row is not yet activated. `activated_pin` joins
--   this group because swapping the consumed E-PIN of an already-active member
--   would break the bijection between `used` E-PINs and placed members
--   (Property 8) while satisfying every per-row CHECK.
--
-- FROZEN EXCEPT UNDER AN EXPLICIT FLAG: `status`.
--   This is the settled ruling the design's "One write path must be allowed to
--   change `status`" section records. R16.10 wants activation to be the ONLY
--   path that sets `active`, and "only" has to mean something stronger than a
--   convention the next function author might not know about. So `status` is
--   frozen against everybody — including a `security definer` function, which
--   is precisely where column GRANTs do not apply — and the single sanctioned
--   escape is a transaction-local flag:
--
--       select set_config('jeevon.status_write', 'on', true);
--
--   set as the first statement of `register_member`, `activate_member` and
--   `admin_set_member_status`, and nowhere else. The third argument makes it
--   local to the transaction, so it is gone at COMMIT or ROLLBACK and cannot
--   leak to the next user of a pooled connection — which a `set` without it, or
--   a role check, would.
--
--   THE READ IS `coalesce(current_setting('jeevon.status_write', true), '')`,
--   and both halves of that are load-bearing. The `true` is missing_ok: without
--   it, reading a name that has never been set in the session raises 42704 and
--   every ordinary profile update would fail with an unhandled error instead of
--   succeeding. The `coalesce` is because the flag has TWO off-states, not one.
--   Null is "this name has never been set in this session". The empty string is
--   what it reverts TO: setting a custom GUC creates a session-level
--   placeholder, and unwinding a transaction-local set restores that
--   placeholder's reset value, which is ''. A `is not null` test would see ''
--   as "flag present" and let every subsequent status write through on any
--   connection that had ever activated a member. Comparing against 'on' and
--   coalescing the null treats both off-states identically.
--
--   Note what this does NOT do: it does not decide whether the new status is
--   legal. `members_active_shape` and `members_require_consumed_pin` still have
--   to pass. The flag only says "a status write was intended by code that is
--   allowed to intend one".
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
-- members_require_consumed_pin — BEFORE INSERT OR UPDATE (R1.1, R1.5, R1.13, P2)
--
-- The cross-table half of R1.1. `members_active_shape` can insist that an
-- `active` row carries SOME `activated_pin`; only a trigger can insist that the
-- E-PIN on the other end of that reference is actually `used` and actually
-- `used_by` this member. Without this guard an administrator with service-role
-- SQL could point a row at an `unused` E-PIN, or at an E-PIN consumed by
-- somebody else, and satisfy every constraint in block A1.
--
-- WHEN IT BITES, stated as the requirement states it (R1.13): status `active`,
-- or status `blocked` WITH a non-null `leg`. Two consequences worth being
-- explicit about, because getting either wrong breaks a whole task:
--
--   * `inactive` rows are untouched, which is what lets `register_member`
--     insert a lead with no placement and no E-PIN at all (R16.4, R16.9), and
--     what lets task 3.6 seed the permanently-`inactive` network root.
--   * a `blocked` row that never reached `active` — blocked while still a lead,
--     so `leg` is null — is also untouched. Blocking a lead must not require
--     fabricating an E-PIN. But a `blocked` row that still HOLDS a slot keeps
--     the full requirement, because R1.3 says that slot is still occupied and
--     Property 8 counts it.
--
-- `new.id` is safe to read in a BEFORE INSERT trigger: column defaults, here
-- `gen_random_uuid()`, are applied before row triggers fire.
-- ----------------------------------------------------------------------------
create or replace function public.members_require_consumed_pin()
  returns trigger
  language plpgsql
  security definer
  set search_path = ''
as $mlm_members_require_consumed_pin$
declare
  v_pin_status text;
  v_pin_used_by uuid;
begin
  if not (new.status = 'active' or (new.status = 'blocked' and new.leg is not null)) then
    return new;
  end if;

  if new.activated_pin is null then
    raise exception 'a member in status % with leg % requires a consumed E-PIN',
                    new.status, coalesce(new.leg, 'null')
      using errcode = 'JV124',
            column  = 'activated_pin',
            detail  = 'member ' || coalesce(new.member_code, new.id::text)
                      || ' has no activated_pin',
            hint    = 'Activation consumes an E-PIN; a member cannot be activated without one.';
  end if;

  select e.status, e.used_by
    into v_pin_status, v_pin_used_by
    from public.epins e
   where e.id = new.activated_pin;

  if not found then
    -- Unreachable while `members_activated_pin_fkey` exists; checked anyway so
    -- the guard does not depend on another object for its own correctness.
    raise exception 'activated_pin references no E-PIN'
      using errcode = 'JV124',
            column  = 'activated_pin',
            detail  = 'epins row ' || new.activated_pin::text || ' does not exist';
  end if;

  if v_pin_status <> 'used' or v_pin_used_by is distinct from new.id then
    raise exception 'activated_pin is not an E-PIN consumed by this member'
      using errcode = 'JV124',
            column  = 'activated_pin',
            detail  = 'epins row ' || new.activated_pin::text || ' is status ' || v_pin_status
                      || ' and used_by ' || coalesce(v_pin_used_by::text, 'null')
                      || ', expected status used and used_by ' || new.id::text,
            hint    = 'The E-PIN must be marked used by this member before the member becomes active.';
  end if;

  return new;
end
$mlm_members_require_consumed_pin$;


-- ----------------------------------------------------------------------------
-- members_no_placement_cycle — BEFORE INSERT OR UPDATE (R1.10, R1.11, P5)
--
-- `members_not_own_parent` in block A1 covers the one-hop case. The general
-- case needs to follow the chain, which no CHECK can do, so: walk
-- `placement_parent_id` upward from the proposed parent and refuse if the walk
-- comes back to this row.
--
-- WHY THE LOOP IS COUNTED AND NOT `while`. Two separate reasons, and the second
-- is the one that would bite.
--
--   1. R1.10 asks for a rejection inside one second for a chain up to 100
--      levels. A counted loop over primary-key lookups is a few hundred
--      microseconds at that depth; the 10,000 ceiling matches the diagnostic
--      ceiling `resolve_placement` uses (JV310) so the two agree on what "this
--      tree is pathological" means.
--   2. A cycle that ALREADY EXISTS above the proposed parent must not hang the
--      trigger. The design's Property 5 test deliberately creates one, by
--      disabling this trigger as the owner, to prove the readers survive it —
--      and this trigger has to survive it too, because the next ordinary write
--      underneath that cycle would otherwise spin for ever holding its row
--      locks. Exhausting the ceiling is therefore reported as JV123 rather than
--      as a timeout: the walk did not reach a root, which is the observable
--      meaning of a loop.
--
-- A null parent is the root case and returns immediately, so the seeded root of
-- task 3.6 and every `inactive` lead pass without a single query. The first
-- iteration compares the proposed parent itself against `new.id`, so the
-- self-parent case is caught here with JV123 before `members_not_own_parent`
-- gets a chance to raise 23514 — a BEFORE trigger runs ahead of CHECK
-- evaluation. The constraint stays as the backstop for the day somebody
-- disables the trigger.
-- ----------------------------------------------------------------------------
create or replace function public.members_no_placement_cycle()
  returns trigger
  language plpgsql
  security definer
  set search_path = ''
as $mlm_members_no_placement_cycle$
declare
  c_max_hops constant int := 10000;
  v_cursor uuid := new.placement_parent_id;
  v_hops int := 0;
begin
  if v_cursor is null then
    return new;
  end if;

  for v_hops in 1 .. c_max_hops loop
    if v_cursor is null then
      -- Reached a root. The walk terminates, so no cycle passes through NEW.
      return new;
    end if;

    if v_cursor = new.id then
      raise exception 'placement would make member % its own ancestor',
                      coalesce(new.member_code, new.id::text)
        using errcode = 'JV123',
              column  = 'placement_parent_id',
              detail  = 'walking placement_parent_id upward from '
                        || new.placement_parent_id::text || ' returned to ' || new.id::text
                        || ' after ' || v_hops::text || ' hop(s)',
              hint    = 'The placement tree must stay acyclic (R1.10).';
    end if;

    select m.placement_parent_id
      into v_cursor
      from public.members m
     where m.id = v_cursor;

    if not found then
      -- The parent is not committed yet or has gone. Nothing above it to walk,
      -- and the foreign key is the object that decides whether that is legal.
      return new;
    end if;
  end loop;

  raise exception 'placement walk for member % did not terminate within % hops',
                  coalesce(new.member_code, new.id::text), c_max_hops
    using errcode = 'JV123',
          column  = 'placement_parent_id',
          detail  = 'no root found above ' || new.placement_parent_id::text
                    || ' within ' || c_max_hops::text || ' hops',
          hint    = 'A chain this long is a pre-existing cycle, not a legitimate leg.';
end
$mlm_members_no_placement_cycle$;


-- ----------------------------------------------------------------------------
-- The triggers themselves
--
-- `drop trigger if exists` before each `create trigger`, because `create
-- trigger` has no `or replace` in the Postgres this targets and a second
-- application of this file must be a no-op (R3.10). The function bodies above
-- are `create or replace`, so the pair leaves `pg_proc` and `pg_trigger`
-- describing exactly the same objects after a re-run.
--
-- FIRING ORDER IS ALPHABETICAL by trigger name, which Postgres guarantees for
-- same-timing row triggers. That gives
--
--   members_immutable_columns -> members_no_placement_cycle -> members_require_consumed_pin
--
-- and the order is the useful one: a write that both moves a frozen column and
-- breaks a structural rule is reported as the immutability violation, which is
-- the error the caller can actually act on.
--
-- No `when` clauses. A `when (old.* is distinct from new.*)` filter would look
-- like an optimisation and would be a correctness hole, because a trigger that
-- does not fire cannot check anything, and `members_require_consumed_pin` has
-- to re-verify the E-PIN on every update of an `active` row — including one
-- that touches no column this trigger mentions, because the E-PIN it points at
-- lives in another table that the same transaction may have changed.
-- ----------------------------------------------------------------------------
drop trigger if exists members_immutable_columns on public.members;
create trigger members_immutable_columns
  before update on public.members
  for each row
  execute function public.members_immutable_columns();

drop trigger if exists members_no_placement_cycle on public.members;
create trigger members_no_placement_cycle
  before insert or update on public.members
  for each row
  execute function public.members_no_placement_cycle();

drop trigger if exists members_require_consumed_pin on public.members;
create trigger members_require_consumed_pin
  before insert or update on public.members
  for each row
  execute function public.members_require_consumed_pin();


-- ----------------------------------------------------------------------------
-- Execute privileges on the three trigger functions
--
-- A function returning `trigger` cannot be invoked from SQL at all — Postgres
-- refuses with "trigger functions can only be called as triggers" — so these
-- grants are not a privilege boundary in the way the 3.1 helpers' grants are.
-- They are revoked from everybody anyway, for one reason: the same Supabase
-- `pg_default_acl` entries that silently granted the 3.1 helpers to `anon`,
-- `authenticated` and `service_role` apply to these too, and an ACL that
-- differs between `jeevon_test` and production is a difference somebody will
-- eventually have to explain. Revoking makes the final state a property of this
-- file rather than of the target instance's defaults, and the statements are
-- idempotent on both.
-- ----------------------------------------------------------------------------
revoke execute on function public.members_immutable_columns()
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.members_require_consumed_pin()
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.members_no_placement_cycle()
  from public, anon, authenticated, service_role, supabase_auth_admin;


-- ============================================================================
-- 3.3 — The `epins` triggers, and `pin_history_append_only`
--
-- Three guards on `epins` and one on `pin_history`. Together they are what makes
-- the E-PIN lifecycle a database fact rather than an application convention:
--
--   epins_immutable_columns         identity never changes          (R1.8, JV120)
--   epins_status_transition_guard   the lifecycle only moves forward (R1.9, JV121)
--   epins_write_history             every event leaves a record     (P14)
--   pin_history_append_only         and that record is permanent    (R1.12, JV122)
--
-- WHY HISTORY IS A TRIGGER AND NOT AN RPC. Every RPC in this file that moves an
-- E-PIN — `admin_generate_pins`, `admin_allocate_pins`, `transfer_pins`,
-- `admin_block_pin`, `activate_member`, `admin_handle_pin_request` — would
-- otherwise have to remember to write its own audit row, and Property 14 would
-- be "complete" only for as long as every future author remembered. Deriving the
-- action from the row diff instead means the history is complete for writes
-- nobody anticipated, including direct service-role SQL. NO RPC BELOW WRITES TO
-- `pin_history`, and that is a rule to keep.
-- ============================================================================


-- ----------------------------------------------------------------------------
-- epins_immutable_columns — BEFORE UPDATE ON public.epins (R1.8, JV120)
--
-- `pin_code` is the ten digits a member types in to activate; `batch_id` is what
-- a whole generation run is traced and allocated by. Repointing either would let
-- an already-recorded history row describe a different E-PIN than the one it was
-- written for, which is audit-trail forgery expressed as an UPDATE.
--
-- `is distinct from`, not `<>`, for the reason the 3.2 block sets out at length:
-- `<>` is null for a null operand and `if null then` is a silent pass. Both
-- columns are NOT NULL today, so this is defence against a future schema change
-- rather than a live hole — but it costs nothing and the habit is the point.
--
-- A no-op rewrite (`set pin_code = pin_code`) is permitted, because PostgREST and
-- every ORM send whole rows.
-- ----------------------------------------------------------------------------
create or replace function public.epins_immutable_columns()
  returns trigger
  language plpgsql
  security definer
  set search_path = ''
as $mlm_epins_immutable_columns$
begin
  if new.pin_code is distinct from old.pin_code then
    raise exception 'epins.pin_code is immutable'
      using errcode = 'JV120',
            column  = 'pin_code',
            detail  = 'committed ' || coalesce(old.pin_code, 'null')
                      || ', attempted ' || coalesce(new.pin_code, 'null'),
            hint    = 'An E-PIN''s code and batch cannot be changed.';
  end if;

  if new.batch_id is distinct from old.batch_id then
    raise exception 'epins.batch_id is immutable'
      using errcode = 'JV120',
            column  = 'batch_id',
            detail  = 'committed ' || coalesce(old.batch_id::text, 'null')
                      || ', attempted ' || coalesce(new.batch_id::text, 'null'),
            hint    = 'An E-PIN''s code and batch cannot be changed.';
  end if;

  return new;
end
$mlm_epins_immutable_columns$;


-- ----------------------------------------------------------------------------
-- epins_status_transition_guard — BEFORE UPDATE ON public.epins (R1.9, P15, JV121)
--
-- The monotonicity rule, stated as the only four legal moves:
--
--   unused -> used        activation consumed it
--   unused -> blocked     an administrator withdrew it
--   unused -> expired     it passed its expiry date
--   x      -> x           a no-op rewrite, permitted
--
-- Everything else raises JV121. That is sixteen ordered pairs minus four, and the
-- ones worth naming explicitly are `used -> unused` (which would resurrect a
-- consumed E-PIN and break the bijection with placed members that Property 8
-- counts) and `blocked -> unused` (which would undo an administrator's
-- withdrawal without any record that it had been withdrawn). Neither is
-- reachable, from any role, including `service_role` and direct `psql`.
--
-- WHY A TRANSITION RULE AND NOT JUST A SHAPE CHECK. Block A1's
-- `epins_used_shape` and `epins_unused_shape` constrain what a row may LOOK
-- like; they cannot see where it came from. `used -> blocked` satisfies neither
-- shape check in isolation... it satisfies both, in fact, which is exactly the
-- problem: only a comparison against the committed value can refuse it.
--
-- `used_by` AND `used_at` ARE FROZEN ONCE NON-NULL, and this is the half that
-- makes Property 1 a state invariant rather than a race. The conditional UPDATE
-- in `activate_member` decides WHO consumed an E-PIN; this clause makes that
-- decision permanent, so a second transaction cannot overwrite the winner's id
-- with its own even if it somehow passed the status test. Null -> non-null is
-- allowed (that is the activation itself); non-null -> anything-different is not.
-- ----------------------------------------------------------------------------
create or replace function public.epins_status_transition_guard()
  returns trigger
  language plpgsql
  security definer
  set search_path = ''
as $mlm_epins_status_transition_guard$
begin
  if new.status is distinct from old.status then
    if not (old.status = 'unused' and new.status in ('used', 'blocked', 'expired')) then
      raise exception 'E-PIN status cannot move from % to %', old.status, new.status
        using errcode = 'JV121',
              column  = 'status',
              detail  = 'epins row ' || old.id::text || ' (' || old.pin_code || ')'
                        || ' is committed as ' || old.status
                        || ' and only unused -> used/blocked/expired is permitted',
              hint    = 'That E-PIN''s status cannot be changed.';
    end if;
  end if;

  if old.used_by is not null and new.used_by is distinct from old.used_by then
    raise exception 'epins.used_by is frozen once set'
      using errcode = 'JV121',
            column  = 'used_by',
            detail  = 'committed ' || old.used_by::text
                      || ', attempted ' || coalesce(new.used_by::text, 'null'),
            hint    = 'An E-PIN is consumed exactly once and the consumer never changes.';
  end if;

  if old.used_at is not null and new.used_at is distinct from old.used_at then
    raise exception 'epins.used_at is frozen once set'
      using errcode = 'JV121',
            column  = 'used_at',
            detail  = 'committed ' || old.used_at::text
                      || ', attempted ' || coalesce(new.used_at::text, 'null'),
            hint    = 'An E-PIN is consumed exactly once and the moment never changes.';
  end if;

  return new;
end
$mlm_epins_status_transition_guard$;


-- ----------------------------------------------------------------------------
-- epins_write_history — AFTER INSERT OR UPDATE ON public.epins
--     (R7.8, R8.2, R10.4, R12.3, R13.4, Property 14)
--
-- One `pin_history` row per lifecycle EVENT, with the action derived from the
-- diff. "Per event" and not "per statement" is deliberate, and the difference
-- shows up in exactly one place: `admin_generate_pins` straight into a member's
-- wallet is two events in one INSERT — the E-PIN came into existence, and it
-- landed in somebody's wallet — so it writes `generated` and then `allocated`.
-- Ordering between the two is by `created_at`, which is `now()` and therefore
-- identical inside one transaction; `pin_history_pin_idx` is `(pin_id,
-- created_at)` and the trace view (task 12.1) sorts on `created_at` then on the
-- action's lifecycle rank, so the pair reads in the right order anyway.
--
-- THE ACTION MAP, which is the whole of this function:
--
--   INSERT                              -> generated
--   INSERT with owner_member_id set     -> generated, then allocated
--   UPDATE owner null -> X              -> allocated      (admin_allocate_pins)
--   UPDATE owner X    -> Y              -> transferred    (transfer_pins)
--   UPDATE owner X    -> null           -> transferred    (back to Admin Stock)
--   UPDATE status     -> used           -> used           (activate_member)
--   UPDATE status     -> blocked        -> blocked        (admin_block_pin)
--   UPDATE status     -> expired        -> expired
--
-- An owner change and a status change in the same UPDATE produce two rows,
-- because they are two events. No statement in this file does both at once, but
-- a direct service-role UPDATE could, and the history should still be complete
-- for it.
--
-- `from_member` / `to_member` follow the design verbatim: `old.owner_member_id`
-- and `new.owner_member_id`. For a status row — `used`, `blocked`, `expired` —
-- the owner does not change, so both carry the same member, and that is load
-- bearing rather than redundant: block A3's `pin_history` SELECT policy admits a
-- row when `from_member` or `to_member` is the caller, so a member can see the
-- moment their own E-PIN was consumed without being able to see anybody else's.
--
-- `by_user = auth.uid()` names the acting SESSION, not the owner. A
-- `security definer` function does not change `auth.uid()`, so an administrator
-- calling `admin_allocate_pins` is recorded as the administrator even though the
-- row's `to_member` is somebody else — which is what R13.4 and the trace view
-- need. It is null for a migration, a seed or a direct `psql` write, and the
-- column is nullable precisely so those are recordable rather than rejected.
-- ----------------------------------------------------------------------------
create or replace function public.epins_write_history()
  returns trigger
  language plpgsql
  security definer
  set search_path = ''
as $mlm_epins_write_history$
declare
  v_actor uuid := (select auth.uid());
begin
  if tg_op = 'INSERT' then
    insert into public.pin_history (pin_id, action, from_member, to_member, by_user, note)
    values (new.id, 'generated', null, new.owner_member_id, v_actor,
            'batch ' || new.batch_id::text);

    if new.owner_member_id is not null then
      insert into public.pin_history (pin_id, action, from_member, to_member, by_user, note)
      values (new.id, 'allocated', null, new.owner_member_id, v_actor,
              'generated directly into the owner''s wallet');
    end if;

    return null;
  end if;

  -- ── ownership events ─────────────────────────────────────────────────────
  if new.owner_member_id is distinct from old.owner_member_id then
    insert into public.pin_history (pin_id, action, from_member, to_member, by_user, note)
    values (new.id,
            case when old.owner_member_id is null then 'allocated' else 'transferred' end,
            old.owner_member_id,
            new.owner_member_id,
            v_actor,
            case
              when old.owner_member_id is null then 'allocated from Admin Stock'
              when new.owner_member_id is null then 'returned to Admin Stock'
              else 'transferred between members'
            end);
  end if;

  -- ── status events ────────────────────────────────────────────────────────
  -- `unused` is not in the list because no transition arrives AT `unused`:
  -- `epins_status_transition_guard` above makes it the start state only.
  if new.status is distinct from old.status and new.status in ('used', 'blocked', 'expired') then
    insert into public.pin_history (pin_id, action, from_member, to_member, by_user, note)
    values (new.id, new.status, old.owner_member_id, new.owner_member_id, v_actor,
            case new.status
              when 'used'    then 'consumed by member ' || coalesce(new.used_by::text, 'unknown')
              when 'blocked' then 'withdrawn by an administrator'
              else                'passed its expiry date'
            end);
  end if;

  return null;
end
$mlm_epins_write_history$;


-- ----------------------------------------------------------------------------
-- pin_history_append_only — BEFORE UPDATE OR DELETE ON public.pin_history
--     (R1.12, Property 14, JV122)
--
-- Block A3 gives `pin_history` a SELECT policy and no write policy at all, which
-- already stops `anon` and `authenticated` writing to it. This trigger is for
-- everybody the policies do not reach: the table OWNER, `postgres` on a direct
-- psql connection, and any future `security definer` function that is careless
-- with an UPDATE. An audit trail that its own owner can rewrite is not an audit
-- trail.
--
-- WHY THIS ONE IS `security invoker` WHILE EVERY OTHER TRIGGER FUNCTION IN THIS
-- FILE IS `security definer`. It is the only guard here whose decision depends on
-- WHO IS CALLING, and inside a `security definer` function `current_user` is the
-- function's OWNER, not the caller. Declaring this one definer would therefore
-- make the service-role exemption read `postgres = 'service_role'` — false for
-- everybody, always — and the exemption would silently never apply. Invoker is
-- correct, and it costs nothing: the function reads no table and needs no
-- privilege to raise.
--
-- THE SERVICE-ROLE EXEMPTION, and why it is not a hole. `pin_history.from_member`
-- and `to_member` are ON DELETE RESTRICT references to `members`, so a member row
-- that ever touched an E-PIN cannot be deleted while its history rows exist. The
-- test suite's production-side cleanup (`tests/fixtures/sessions.js`) deletes the
-- members it created, by id, with the service role — and without this exemption
-- it could not, so test residue would accumulate next to real data on the live
-- database. That is the entire reason, it is the design's own wording ("every
-- caller except the service role"), and the exemption is narrow: a string
-- comparison against one role name, reachable only with the service-role key,
-- which by design exists nowhere in the Phase 1 runtime.
--
-- `postgres` is deliberately NOT exempt, which is what makes this stronger than
-- the absent policies alone.
-- ----------------------------------------------------------------------------
create or replace function public.pin_history_append_only()
  returns trigger
  language plpgsql
  set search_path = ''
as $mlm_pin_history_append_only$
begin
  if current_user = 'service_role' then
    return case tg_op when 'DELETE' then old else new end;
  end if;

  raise exception 'pin_history is append-only; % is not permitted', tg_op
    using errcode = 'JV122',
          detail  = 'attempted ' || tg_op || ' on pin_history row '
                    || old.id::text || ' (pin ' || old.pin_id::text
                    || ', action ' || old.action || ') as role ' || current_user,
          hint    = 'PIN history cannot be edited.';
end
$mlm_pin_history_append_only$;


-- ----------------------------------------------------------------------------
-- The four triggers
--
-- Firing order for the two BEFORE UPDATE guards is alphabetical, which Postgres
-- guarantees for same-timing row triggers:
--
--   epins_immutable_columns -> epins_status_transition_guard
--
-- so an UPDATE that both repoints `pin_code` and makes an illegal status move is
-- reported as the immutability violation. `epins_write_history` is AFTER, so it
-- only ever sees a row that both BEFORE guards accepted — which is why it can
-- derive the action from the diff without re-validating anything.
-- ----------------------------------------------------------------------------
drop trigger if exists epins_immutable_columns on public.epins;
create trigger epins_immutable_columns
  before update on public.epins
  for each row
  execute function public.epins_immutable_columns();

drop trigger if exists epins_status_transition_guard on public.epins;
create trigger epins_status_transition_guard
  before update on public.epins
  for each row
  execute function public.epins_status_transition_guard();

drop trigger if exists epins_write_history on public.epins;
create trigger epins_write_history
  after insert or update on public.epins
  for each row
  execute function public.epins_write_history();

drop trigger if exists pin_history_append_only on public.pin_history;
create trigger pin_history_append_only
  before update or delete on public.pin_history
  for each row
  execute function public.pin_history_append_only();

-- Same reasoning as the 3.2 trigger functions: a `trigger`-returning function
-- cannot be called from SQL, so these revokes are not a privilege boundary. They
-- exist so the final ACL is a property of this file rather than of whichever
-- `pg_default_acl` entries the target instance carries.
revoke execute on function public.epins_immutable_columns()
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.epins_status_transition_guard()
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.epins_write_history()
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.pin_history_append_only()
  from public, anon, authenticated, service_role, supabase_auth_admin;


-- ============================================================================
-- 14.1 — resolve_placement
--
-- Pulled forward from Group C because `activate_member` cannot be written
-- without it. It belongs in block A2 regardless: it is behaviour, it writes
-- nothing, and the placement rule is the one piece of business logic in this
-- file that no constraint can check after the fact.
--
-- WHY THIS IS THE FUNCTION TO GET RIGHT. Every other invariant in this schema has
-- a constraint behind it: a wrong E-PIN state is refused, a wrong row shape is
-- refused, a duplicate slot is refused. An INCORRECT-BUT-LEGAL PLACEMENT is
-- refused by nothing. It satisfies `members_slot_unique`, both shape CHECKs and
-- every trigger, it commits, and `members_immutable_columns` then freezes it
-- forever. That is why the design calls the model-based test (task 14.2) the
-- single most valuable test in the suite, and why this function is a plain
-- bounded loop that a reader can check by eye.
-- ============================================================================


-- ----------------------------------------------------------------------------
-- resolve_placement(p_sponsor_id uuid, p_leg text) -> (parent_id uuid, leg text)
--     (R15.4–R15.11, Properties 9 and 10, design Decision 4)
--
-- DEPTH-FIRST EXTREME-LEG SPILLOVER, which is a walk and not a search: start at
-- the sponsor, step into the occupant of the chosen leg, repeat, and stop at the
-- first node whose chosen leg is vacant. The registrant's `intended_leg` picks
-- the leg once, at the top; every hop after that uses the SAME leg. So a sponsor
-- taking left-leg joinings builds a left-hand CHAIN, each new member under the
-- previous one, and the tree only branches when a different leg is chosen.
--
-- ONLY `active` MEMBERS COUNT AS OCCUPANTS, which is the subtle half of the rule
-- and the reason task 14.2's command set includes Block and Unblock. An
-- `inactive` member holds no slot at all — `members_inactive_shape` forbids it —
-- so they cannot be in the way. A `blocked` member is different: R1.3 keeps their
-- slot, and `members_slot_unique` is deliberately not filtered on status, so the
-- slot is still OCCUPIED in the index while not being an OCCUPANT here.
--
--   CONSEQUENCE, STATED PLAINLY BECAUSE IT IS OBSERVABLE: if an `active` member
--   is blocked, the walk treats their slot as vacant, `activate_member` attempts
--   it, `members_slot_unique` refuses with 23505, the retry re-resolves to the
--   same slot, and the caller eventually gets JV311. Blocking a placed member
--   therefore dead-ends that leg at that depth until they are unblocked. This is
--   what the requirements and the design specify between them (active-only
--   occupancy in R15.5, slot retention in R1.3) and it is implemented as
--   specified rather than quietly "fixed" here, because changing it means
--   changing which slot a joining lands in — a decision that belongs to the
--   owner, not to this function. It is recorded in the task report.
--
-- WHY A LOOP AND NOT A RECURSIVE CTE (Decision 4). The bound is the point. A CTE
-- would express the same walk, hide the ceiling inside the planner, return a set
-- we would then have to reduce to its last row, and give no natural place to put
-- JV310. The loop makes both the exit condition and the ceiling readable.
--
-- TERMINATION, from three independent facts: `members_slot_unique` means each
-- (node, leg) pair has at most one child, so the walk never branches;
-- `members_no_placement_cycle` means it can never revisit a node, so the chain
-- strictly descends; and `c_max_hops` caps it absolutely even if a superuser has
-- disabled that trigger and created a cycle by hand. The 10,000 ceiling is a
-- DIAGNOSTIC, not a business limit — each hop is one index lookup on
-- `members_placement_parent_idx`, so even an exhausted walk is well inside
-- R15.11's two-second bound, and reaching it means a bug or a tree deeper than
-- any real network. JV310 says so instead of letting the request hang.
--
-- `stable`, not `volatile`: it writes nothing, so Postgres may evaluate it once
-- per statement. It is granted to `authenticated` for the tree view's
-- vacant-slot preview and for the test harness; it leaks nothing beyond the shape
-- of a sponsor's leg, which that sponsor's own tree already shows.
--
-- EVERY COLUMN REFERENCE BELOW IS ALIAS-QUALIFIED (`m.leg`, never `leg`). The
-- return column is named `leg` and so is the table column, and plpgsql resolves
-- an unqualified `leg` to the OUT parameter — or refuses as ambiguous. Qualifying
-- is not style here, it is the difference between a walk and a silent no-op.
-- ----------------------------------------------------------------------------
create or replace function public.resolve_placement(p_sponsor_id uuid, p_leg text)
  returns table (parent_id uuid, leg text)
  language plpgsql
  stable
  security definer
  set search_path = ''
as $mlm_resolve_placement$
declare
  c_max_hops constant int := 10000;
  v_node  uuid;
  v_child uuid;
begin
  -- R15.10. Checked before the sponsor, so a form that sends a junk leg gets the
  -- field-scoped JV300 the error taxonomy maps to the Left/Right control.
  if p_leg is null or p_leg not in ('left', 'right') then
    raise exception 'placement leg must be left or right, got %',
                    coalesce(quote_literal(p_leg), 'null')
      using errcode = 'JV300',
            column  = 'leg',
            hint    = 'Please choose Left or Right.';
  end if;

  -- The seeded network root is the only member with a null `sponsor_id`, and it
  -- is permanently `inactive`, so it never activates and never reaches here. A
  -- null sponsor at this point means a corrupted row rather than bad input,
  -- which is why JV301's message sends the member to support.
  if p_sponsor_id is null then
    raise exception 'cannot resolve a placement without a sponsor'
      using errcode = 'JV301',
            column  = 'sponsor_id',
            hint    = 'This account has no sponsor, so a placement cannot be resolved.';
  end if;

  v_node := p_sponsor_id;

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
                  p_leg, p_sponsor_id, c_max_hops
    using errcode = 'JV310',
          detail  = 'the walk visited ' || c_max_hops::text
                    || ' active occupants without finding a vacancy',
          hint    = 'We could not resolve a placement in this leg.';
end
$mlm_resolve_placement$;


-- ============================================================================
-- 3.4 — register_member, and the trigger on auth.users
--
-- Registration writes a LEAD: a `members` row with `status = 'inactive'`, no
-- placement, no E-PIN. That is the first of the two invariants the whole design
-- turns on, and here it is structural rather than checked — this function does
-- not mention `placement_parent_id`, `leg`, `activated_pin` or `activated_at`
-- anywhere, so there is no payload, no argument and no code path through which a
-- registration could place somebody. Property 17 is true by construction.
--
-- WHY IT RUNS FROM A TRIGGER ON `auth.users` (Decision 2). With no application
-- server, the browser calls GoTrue's `signUp` directly, and GoTrue inserts into
-- `auth.users` in its own transaction. A trigger on that insert runs INSIDE that
-- transaction, so either both the login and the member row exist or neither does
-- (R4.2). The alternative — sign up, then call an RPC — leaves a window in which
-- a crash produces an auth user with no member row: a login that can do nothing,
-- that the member cannot clean up, and that no server exists to reconcile.
--
-- THE PRICE, named rather than hidden: an exception raised in here is wrapped by
-- GoTrue as a 500 "Database error saving new user", so JV100, JV101, JV102 and
-- JV104 never reach the browser with their own text. The mitigation is the one
-- Decision 2 priced — every failure a real registrant can hit is pre-checked
-- before `signUp`, by `validate_sponsor` for the sponsor and by the form's own
-- `validate()` for the field formats. The codes still exist because they are what
-- a developer reads in the Postgres log and what the SQL tests assert on.
-- ============================================================================


-- ----------------------------------------------------------------------------
-- sponsor_is_eligible(p_status text, p_sponsor_id uuid) -> boolean
--
-- ONE definition of "may this member be named as a sponsor", used by BOTH
-- `register_member` (the authority) and `validate_sponsor` (the pre-check the
-- registration form calls before `signUp`).
--
-- It exists because those two must agree, and a duplicated one-line predicate is
-- exactly the kind of thing that drifts. Property 24 — "the validator agrees with
-- the database" — is about catching that drift; this helper is about not creating
-- it. If the two disagreed, the form would reject a sponsor the database accepts,
-- or worse accept one it rejects and hand the registrant a GoTrue 500.
--
-- The second arm is the seeded network root: null `sponsor_id` and `inactive`.
-- Every other row in the table received its `sponsor_id` from `register_member`,
-- so the arm identifies the root and nothing else. `immutable` because it reads
-- only its arguments; it is a predicate over two column values, not a lookup.
-- ----------------------------------------------------------------------------
create or replace function public.sponsor_is_eligible(p_status text, p_sponsor_id uuid)
  returns boolean
  language sql
  immutable
as $mlm_sponsor_is_eligible$
  select coalesce(p_status = 'active' or (p_sponsor_id is null and p_status = 'inactive'), false)
$mlm_sponsor_is_eligible$;


-- ----------------------------------------------------------------------------
-- register_member(p_auth_user_id uuid, p_phone text, p_payload jsonb)
--     -> (member_code text, sponsor_code text, intended_leg text)
--     (R16.1–R16.7, R16.9, R4.2, R4.3, Properties 11, 16, 17)
--
-- `execute` is REVOKED FROM `anon` AND `authenticated` in block A3 (R16.11). The
-- only caller is `on_auth_user_created` below, which is `security definer` and
-- therefore does not need the grant. That is what stops a member calling this
-- directly with an `p_auth_user_id` that is not theirs — there is no parameter to
-- tamper with because there is no permission to call it.
--
-- THE SPONSOR RULE, including its one exemption (settled ruling 2). The sponsor
-- must be `active`: an inactive lead has no slot, so there would be nothing to
-- spill over from. The exemption is the SEEDED NETWORK ROOT, which is
-- permanently `inactive` by construction — `members_active_shape` makes
-- "active with no placement parent" unreachable, so the tree has to be rooted by
-- an inactive row (task 3.6). Without the exemption the very first real joining
-- would be impossible and the network could never start. The test is
-- `status = 'active' OR (sponsor_id is null AND status = 'inactive')`, and the
-- second arm identifies the root exactly, because every other row in the table
-- got its `sponsor_id` from this function.
--
-- GAPLESS MEMBER IDs (Decision 3, Property 11). `pg_advisory_xact_lock` on a
-- hash of a fixed string, then `max() + 1`. Two registrations therefore serialise
-- on the lock rather than racing, which is what makes the codes CONSECUTIVE and
-- not merely unique — the distinction task 3.8 tests for, because an unlocked
-- `max() + 1` also produces unique codes most of the time.
--
--   `max(m.member_code)` is read as TEXT and then sliced, not summed as an
--   integer over the whole table. Every code is `JEE` plus exactly six digits
--   (the `members_member_code_format` CHECK), so they are fixed width and
--   zero-padded, and for fixed-width zero-padded strings lexicographic order IS
--   numeric order. That lets Postgres answer from `members_member_code_key` as an
--   index-only scan instead of aggregating every row on every registration, and
--   it stays correct for as long as the CHECK does.
--
--   With no rows at all the base is 100000, so the first code issued is
--   JEE100001 — which is the root seed's code, issued by task 3.6 rather than
--   here. After the seed the next is JEE100002.
--
-- THE RETRY, and what each exhaustion means. The insert is wrapped in its own
-- BEGIN/EXCEPTION block so a `unique_violation` rolls back only the insert, not
-- the whole registration, and the advisory lock survives it: transaction-level
-- advisory locks do not honour savepoint semantics, so a subtransaction abort
-- does not release them, and the next attempt still holds the serialisation.
-- `GET STACKED DIAGNOSTICS` reads the constraint name so the three ways an insert
-- can collide stay distinguishable:
--
--   members_member_code_key  -> recompute and retry; 5 failures become JV104
--   members_mobile_unique    -> JV102 on `mobile`: the number is already a login
--   members_email_key        -> JV102 on `email`, which is what JV102 has always
--                               meant — one identity, one member row
--   anything else            -> re-raised unchanged, rather than being laundered
--                               into a misleading JV104
--
-- A `member_code` collision should be unreachable while the lock is held, so
-- JV104 reaching a log means the lock is not doing its job. That is worth being
-- able to see.
--
-- THE LOGIN IDENTITY IS THE MOBILE NUMBER, and that is why `p_phone` exists.
-- GoTrue owns the identity it authenticated, so the identity is read from the
-- AUTH USER and never from the payload: `p_phone` is `auth.users.phone`, passed
-- in by `on_auth_user_created`, and `v_mobile` is that value with every
-- non-digit stripped. A payload key named `mobile` is therefore one of the keys
-- this function ignores — it is whatever the registrant typed into the form, and
-- the form is not the authority on which number received the OTP.
--
-- THE EMAIL IS AN OPTIONAL PROFILE FIELD, and that is why it moved the other
-- way. It is read from the PAYLOAD with `nullif(btrim(...), '')`, so a
-- registrant who leaves the field blank gets a NULL rather than an empty string,
-- and the JV102 email pre-check is skipped entirely for them. It is not a login
-- and no OTP is ever sent to it. `members_email_key` still refuses a second
-- member the same address, because Postgres treats nulls as distinct in a unique
-- index: any number of members may have no email, no two may share one.
--
-- NORMALISATION (R16.6). Trim every text field; lower-case the email; strip every
-- non-digit from the mobile; upper-case PAN and IFSC. `nullif(btrim(x), '')` is
-- applied to every optional field so a form that submits empty strings stores
-- NULLs — which matters because the format CHECKs are all written
-- `x is null or x ~ ...`, and an empty string is not null and matches nothing.
--
-- NO `jeevon.status_write` FLAG IS SET HERE, and that is deliberate. The 3.2
-- block describes the flag as being set by all three status writers, but
-- `members_immutable_columns` is a BEFORE **UPDATE** trigger and this function
-- only ever INSERTs — `status` is a column value on an insert, which no trigger
-- guards. Setting the flag would widen the sanctioned window for no benefit and
-- would mean a future edit that added an UPDATE here could silently rewrite
-- `status`. Not setting it keeps `register_member` structurally incapable of
-- changing a status, which is the stronger form of R16.10.
-- ----------------------------------------------------------------------------
-- The second parameter was `p_email` before the move to phone authentication,
-- and `create or replace` cannot rename an input parameter — Postgres refuses
-- with "cannot change name of input parameter". So the old overload is dropped
-- first. The signature TYPES are unchanged, `(uuid, text, jsonb)`, so the
-- `revoke execute` in block A3 still names this function correctly and no
-- orphaned overload is left behind. `if exists` keeps the file re-appliable on a
-- database that has never seen the old version.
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


-- ----------------------------------------------------------------------------
-- on_auth_user_created() — AFTER INSERT ON auth.users (R4.2, Decision 2)
--
-- The whole of the atomicity story. Any exception `register_member` raises
-- propagates out of this trigger, aborts GoTrue's own insert, and leaves neither
-- an auth user nor a member row.
--
-- THE `sponsor_code` SKIP is what keeps the administrator out of the network. An
-- account created by hand in the Supabase dashboard, or by any flow that is not
-- the registration form, carries no `sponsor_code` in its metadata — so it gets
-- a login and no `members` row, which is exactly what an administrator is: a row
-- in `admin_users` and nothing in `members`. Without the skip, creating the owner
-- account would fail with JV100 and the first administrator could never exist.
--
-- `coalesce(..., '') = ''` rather than `is null`, because a form that submits an
-- empty sponsor field sends `""`, and an empty sponsor is not a registration
-- attempt worth failing — it is a non-registration.
-- ----------------------------------------------------------------------------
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


-- The trigger on `auth.users`.
--
-- `auth` is GoTrue's schema, not ours, and on a self-hosted instance the role
-- applying this file may or may not have the rights to add a trigger to it. The
-- DO block turns "no privilege" into a loud NOTICE instead of failing the whole
-- migration, because every other object in this file is independent of it — but
-- a NOTICE here means REGISTRATION IS NOT WIRED UP, so the verification script
-- re-checks `pg_trigger` explicitly rather than trusting a clean apply.
do $mlm_auth_trigger$
begin
  drop trigger if exists on_auth_user_created on auth.users;
  create trigger on_auth_user_created
    after insert on auth.users
    for each row
    execute function public.on_auth_user_created();
exception
  when insufficient_privilege then
    raise notice
      'could not create on_auth_user_created on auth.users (%). REGISTRATION IS NOT WIRED UP: '
      'run this statement as the owner of auth.users.', sqlerrm;
end
$mlm_auth_trigger$;


-- ============================================================================
-- 3.5 — Session state, the blocked assertion, the lookup rate limit, the two
--       Member ID lookups, and the access-token hook
--
-- Five small functions that everything else leans on. `assert_member_not_blocked`
-- is the first statement of every member-facing RPC below; `session_state` is the
-- single round trip the frontend's auth context makes; `enforce_lookup_rate_limit`
-- is the only reason `member_lookup_log` exists.
-- ============================================================================


-- ----------------------------------------------------------------------------
-- assert_member_not_blocked() — JV004 (R12.11, R5.17, Decision 8)
--
-- Layer 1 of the three-layer block story: a blocked member's live session, still
-- holding a cryptographically valid JWT, gets JV004 from every function and zero
-- rows from every policy, with NO LATENCY AT ALL. That is the layer that actually
-- protects the data; the 30-second UI poll and the refused token refresh are
-- about tidying the session up afterwards.
--
-- It reads `is_blocked()`, which reads LIVE TABLE STATE rather than a JWT claim,
-- so it bites a session established before the block — which is R5.17's actual
-- requirement and the thing a claim-based check cannot do until the next refresh.
--
-- Returns void and raises, rather than returning a boolean, so a caller cannot
-- forget to branch on the result. `session_state()` is the one function that must
-- NOT call it.
-- ----------------------------------------------------------------------------
create or replace function public.assert_member_not_blocked()
  returns void
  language plpgsql
  stable
  security definer
  set search_path = ''
as $mlm_assert_member_not_blocked$
begin
  if public.is_blocked() then
    raise exception 'member account is blocked'
      using errcode = 'JV004',
            hint    = 'Your account has been blocked. Please contact Jeevon support.';
  end if;
end
$mlm_assert_member_not_blocked$;


-- ----------------------------------------------------------------------------
-- session_state() -> (member_code text, status text, kyc_status text, is_admin boolean)
--     (R2.4, R2.8, R2.9, R4.11)
--
-- The frontend auth context's one round trip. It deliberately does NOT call
-- `assert_member_not_blocked()`: reporting `blocked` is the entire reason it
-- exists, and a function that refused to answer for a blocked member would leave
-- the dashboard unable to sign them out (R2.9).
--
-- WHY NOT JWT CLAIMS. A claim is frozen until the next token refresh, whereas
-- R4.11 bounds revocation at 60 seconds. This reads live table state, which is
-- the only thing that can meet that bound without a service-role admin call.
--
-- THE TWO-ARM UNION, and a documented deviation from the design's wording.
-- The design says "zero rows when the session matches no member". Taken
-- literally that breaks the administrator, who by construction has a row in
-- `admin_users` and NO row in `members` (see `on_auth_user_created`'s
-- `sponsor_code` skip, and the 3.1 note on why `is_blocked()` coalesces an
-- absent member to false). Zero rows would mean `isAdmin` arrives false and the
-- admin console denies itself on day one — the identical failure the 3.1 block
-- went out of its way to avoid.
--
-- So the rule implemented here is: ZERO ROWS WHEN THERE IS NO SESSION; exactly
-- one row whenever there is one. For a session with no member row the three
-- member fields are NULL and `is_admin` is answered truthfully, which is what the
-- route guards need to tell "administrator" from "signed in but not a member".
-- The frontend therefore tests `member_code is null`, not row count.
-- ----------------------------------------------------------------------------
create or replace function public.session_state()
  returns table (member_code text, status text, kyc_status text, is_admin boolean)
  language sql
  stable
  security definer
  set search_path = ''
as $mlm_session_state$
  select m.member_code, m.status, m.kyc_status, public.is_admin()
    from public.members m
   where m.auth_user_id = (select auth.uid())
  union all
  select null::text, null::text, null::text, public.is_admin()
   where (select auth.uid()) is not null
     and not exists (
       select 1 from public.members m2 where m2.auth_user_id = (select auth.uid()))
$mlm_session_state$;


-- ----------------------------------------------------------------------------
-- enforce_lookup_rate_limit() — JV003 (R5.16, Decision 7)
--
-- Thirty Member ID lookups per caller per SLIDING sixty seconds. Requirement
-- 5.16 says "within any 60-second window", and a tumbling window would let a
-- caller take 30 at 59s and 30 more at 61s — sixty inside one real minute. The
-- window is therefore computed from `now()` backwards on every call.
--
-- IDENTIFYING THE CALLER. `auth.uid()` when there is a session. When there is
-- not, `inet_client_addr()` is USELESS here and that is worth knowing: inside a
-- PostgREST-invoked function it returns the connection pooler's address, the same
-- value for every visitor on earth. PostgREST does forward the HTTP headers as a
-- GUC, so the real client address comes from `cf-connecting-ip` (Cloudflare sits
-- in front of the site) falling back to the first hop of `x-forwarded-for`.
--
-- `current_setting('request.headers', true)` is null outside PostgREST — in a
-- migration, a test or psql — and `null::json ->> 'x'` is null, so the chain
-- degrades to the literal `unknown` rather than raising. Every unauthenticated
-- non-PostgREST caller therefore shares one bucket, which is correct for a
-- diagnostic and irrelevant in production.
--
-- ACCOUNTING HAPPENS BEFORE THE RESULT IS COMPUTED, and for misses as well as
-- hits. That ordering is the security-relevant part: a throttled caller learns
-- nothing about whether the code they asked about exists, because the refusal
-- happens before the lookup runs. The row is inserted first and then counted, so
-- the current attempt is included and the 31st call in a window is the first to
-- be refused.
--
-- Rows older than five minutes are deleted on roughly one call in fifty, which
-- keeps the table bounded with no `pg_cron` dependency. A cron job is an optional
-- operational upgrade, not a requirement.
--
-- HONEST LIMIT, restated from Decision 7: this is abuse friction, not a security
-- boundary. An attacker with many addresses can still enumerate. The actual
-- boundary is that the two lookup functions return three fields and never an
-- `id`, no matter who calls them.
-- ----------------------------------------------------------------------------
create or replace function public.enforce_lookup_rate_limit()
  returns void
  language plpgsql
  security definer
  set search_path = ''
as $mlm_enforce_lookup_rate_limit$
declare
  c_limit  constant int := 30;
  c_window constant interval := interval '60 seconds';
  v_caller text;
  v_count  int;
begin
  v_caller := coalesce(
    'uid:' || (select auth.uid())::text,
    'ip:' || split_part(
               coalesce(
                 nullif(btrim(pg_catalog.current_setting('request.headers', true)::json
                                ->> 'cf-connecting-ip'), ''),
                 nullif(btrim(pg_catalog.current_setting('request.headers', true)::json
                                ->> 'x-forwarded-for'), ''),
                 'unknown'),
               ',', 1));

  insert into public.member_lookup_log (caller_key) values (v_caller);

  select count(*)::int
    into v_count
    from public.member_lookup_log l
   where l.caller_key = v_caller
     and l.at > now() - c_window;

  if random() < 0.02 then
    delete from public.member_lookup_log l where l.at < now() - interval '5 minutes';
  end if;

  if v_count > c_limit then
    raise exception 'Member ID lookup rate limit exceeded'
      using errcode = 'JV003',
            detail  = v_count::text || ' lookups in the last 60 seconds, limit is '
                      || c_limit::text,
            hint    = 'Too many lookups just now. Please wait a minute and try again.';
  end if;
end
$mlm_enforce_lookup_rate_limit$;


-- ----------------------------------------------------------------------------
-- validate_sponsor(p_member_code text) -> (member_code, full_name, is_active)
--     (R15.1, R15.2, R15.3, R5.15, R5.16, Property 20)
--
-- The registration form's sponsor pre-check, granted to `anon` because the
-- person using it has no session yet.
--
-- EXACTLY THREE FIELDS, AND NEVER `id`. That is the real privacy boundary (R5.15,
-- and conflict 1 in the design): there is no SELECT grant on `members` that would
-- let a visitor query it directly, so this return type IS the entire public
-- surface of the member directory. Adding a column here is a privacy decision,
-- not a convenience.
--
-- MATCHED WITH `=` ON THE FULL STRING ONLY. No `like`, no prefix, no `any`, no
-- range — R15.2 enumerates the forms that must not work, and the way to guarantee
-- that is to offer only equality. `upper(btrim(...))` normalises what the form
-- sends; it does not widen the match.
--
-- `is_active` REPORTS SPONSOR ELIGIBILITY, not the raw status, and it shares
-- `sponsor_is_eligible` with `register_member` for the reason that helper
-- documents. The practical consequence: the seeded network root, which is
-- permanently `inactive`, validates as an eligible sponsor here — because it is
-- one. Reporting the raw status instead would make the form refuse the only
-- sponsor that exists on a brand-new network.
--
-- Zero rows for an unknown code and zero rows for an ineligible holder are the
-- same observable result, so the form's single message — "not a valid active
-- sponsor" — is accurate for both without distinguishing them (R15.3).
-- ----------------------------------------------------------------------------
create or replace function public.validate_sponsor(p_member_code text)
  returns table (member_code text, full_name text, is_active boolean)
  language plpgsql
  security definer
  set search_path = ''
as $mlm_validate_sponsor$
begin
  perform public.enforce_lookup_rate_limit();

  return query
    select m.member_code, m.full_name, true
      from public.members m
     where m.member_code = upper(btrim(p_member_code))
       and public.sponsor_is_eligible(m.status, m.sponsor_id);
end
$mlm_validate_sponsor$;


-- ----------------------------------------------------------------------------
-- lookup_member(p_member_code text) -> (member_code, full_name, is_active)
--     (R10.2, R5.15, R5.16)
--
-- The transfer recipient confirmation. Same three fields, same rate limit, same
-- exact-match-only rule as `validate_sponsor`, but WITHOUT the eligibility
-- filter: a transfer may name any member who exists, and the sender is shown
-- whether that member is active so they can tell they have the right person.
--
-- A separate function rather than a boolean argument on `validate_sponsor`, so
-- the two call sites are separately traceable in the logs and separately
-- changeable — the sponsor rule and the transfer rule have no reason to move
-- together. Granted to `authenticated` only; nobody without a session transfers
-- anything.
--
-- Here `is_active` is the literal `status = 'active'`, which is what R5.15 asks
-- for and what the confirmation panel displays.
-- ----------------------------------------------------------------------------
create or replace function public.lookup_member(p_member_code text)
  returns table (member_code text, full_name text, is_active boolean)
  language plpgsql
  security definer
  set search_path = ''
as $mlm_lookup_member$
begin
  perform public.assert_member_not_blocked();
  perform public.enforce_lookup_rate_limit();

  return query
    select m.member_code, m.full_name, (m.status = 'active')
      from public.members m
     where m.member_code = upper(btrim(p_member_code));
end
$mlm_lookup_member$;


-- ----------------------------------------------------------------------------
-- auth_access_token_hook(event jsonb) -> jsonb — layer 3 of Decision 8
--
-- Supabase's custom access token hook, configured in the dashboard rather than
-- by this file. GoTrue calls it as `supabase_auth_admin` while minting a token,
-- so raising here makes a TOKEN REFRESH FAIL for a blocked member and the session
-- cannot be renewed. No Edge Function and no service-role key, which is the whole
-- reason this shape was chosen.
--
-- It cannot use `auth.uid()` — there is no request JWT while a token is being
-- minted — so the subject comes from the event payload's `user_id`.
--
-- The residual gap, stated plainly: an access token already issued stays
-- cryptographically valid until it expires, and nothing short of a service-role
-- admin call changes that. It conveys no data, because layer 1 returns zero rows
-- and JV004 for every request it carries.
--
-- Returning the event unchanged on the happy path is the contract: the hook may
-- add claims, and this one adds none.
-- ----------------------------------------------------------------------------
create or replace function public.auth_access_token_hook(event jsonb)
  returns jsonb
  language plpgsql
  stable
  security definer
  set search_path = ''
as $mlm_auth_access_token_hook$
declare
  v_status text;
begin
  select m.status
    into v_status
    from public.members m
   where m.auth_user_id = (event ->> 'user_id')::uuid;

  if v_status = 'blocked' then
    raise exception 'account is blocked; refusing to mint an access token'
      using errcode = 'JV004',
            hint    = 'Your account has been blocked. Please contact Jeevon support.';
  end if;

  return event;
end
$mlm_auth_access_token_hook$;


-- ============================================================================
-- 15.1 / 15.4 — Activation
--
-- The second of the two invariants the architecture turns on: AN E-PIN IS
-- CONSUMED EXACTLY ONCE, INCLUDING UNDER CONCURRENT REQUESTS. Everything about
-- the shape of these three functions follows from that one sentence.
--
-- THE MECHANISM (Decision 1), because it is easy to "improve" this into
-- something broken. The first write of the transaction is a CONDITIONAL
-- SINGLE-STATEMENT UPDATE on `epins`, under the default READ COMMITTED isolation
-- level, and that statement is simultaneously the claim and the serialisation
-- point. When transaction B tries to update a row that A has already updated and
-- not yet committed, B BLOCKS on A's row lock. When A commits, B does not
-- proceed blindly: Postgres re-evaluates B's `WHERE` against the NEW committed
-- version of the row — the EvalPlanQual recheck. The row now reads
-- `status = 'used'`, B's qualifier no longer matches, B updates zero rows, and B
-- raises. Exactly one winner, with no retry loop, no explicit `for update`, no
-- advisory lock and no isolation-level change. If A ROLLS BACK instead, B
-- re-evaluates against the original row, matches, and wins — which is equally
-- correct and is the half that a "check if it is available, then claim it"
-- implementation gets wrong.
--
--   So: NO PRE-EMPTIVE EXISTENCE CHECK BEFORE THE CLAIM. The row is re-read only
--   AFTER the claim has already failed, and then only to choose which error to
--   report. Reading first and claiming second reintroduces exactly the race the
--   conditional UPDATE eliminates.
--
-- THE CLAIM COMES BEFORE ANY PLACEMENT WORK. Placement resolution reads a chain
-- of other members' rows and can take thousands of hops; doing it first would
-- hold the activation open across all of that while the E-PIN was still
-- unclaimed, and would widen the window in which two callers both think they
-- have it. Locking `epins` before `members` is also the lock order every function
-- in this file uses, which is what makes a deadlock between them impossible.
--
-- WHY THERE ARE THREE FUNCTIONS AND NOT TWO. Task 15.4 requires that
-- `admin_activate_member` "shares the exact code path of `activate_member` so
-- Property 2 cannot be bypassed by the admin route". A member-facing function
-- that reads its actor from `current_member_id()` cannot be reused to act on
-- somebody else, so the body is factored into `activate_member_internal`,
-- parameterised by member id, with `execute` revoked from every client role. The
-- two public entry points differ ONLY in how they establish the actor and the
-- E-PIN; the claim, the resolution, the placement write and the retry are one
-- piece of code with one set of error codes. This is an addition to the design's
-- function catalogue, and it is the addition that makes 15.4's own requirement
-- true rather than aspirational.
-- ============================================================================


-- ----------------------------------------------------------------------------
-- activate_member_internal(p_member_id uuid, p_pin_id uuid)
--     -> (member_code, placement_parent_code, leg, activated_at)
--     (R12.2–R12.11, R15.8, R16.8, R16.10, Properties 1, 2, 4, 16, 17)
--
-- INTERNAL. `execute` is revoked from `anon`, `authenticated` and `service_role`
-- in block A3. It takes the acting member as an argument, which is precisely what
-- no member-facing function is allowed to do, and that is why it is not reachable
-- from a client.
--
-- The steps, in the order the design fixes them:
--
--   1. the member row, with JV004 for blocked and JV220 for already active
--   2. THE CONDITIONAL UPDATE on `epins` — the claim and the serialisation point
--   3. on zero rows, re-read to choose JV213 / JV212 / JV210 / JV211
--   4. resolve_placement
--   5. the placement write, retried on a slot collision, then JV311
--
-- ERROR DISCRIMINATION ORDER IN STEP 3 IS A PRIVACY DECISION, not an arbitrary
-- sequence. Ownership is tested BEFORE status, so an E-PIN belonging to somebody
-- else reports JV212 "not in your PIN Wallet" and never reveals whether that
-- E-PIN is unused, used or blocked. Only for an E-PIN the caller genuinely owns
-- does the error describe its state.
--
-- THE RETRY IN STEP 5, and why `members_slot_unique` is doing the real work.
-- `resolve_placement` reads committed state; between the read and the write
-- another activation can take the slot it chose. The index — not any check in
-- this function — is what refuses the second write, because a partial unique
-- index is the only thing in Postgres that can refuse a PREDICATE conflict under
-- READ COMMITTED. The 23505 is caught in a subtransaction, the slot is re-
-- resolved against a fresh snapshot, and the write is attempted again. Five
-- attempts, then JV311. NEITHER CALLER EVER SEES A BARE 23505; one reaching the
-- browser means a guard was bypassed.
--
--   The constraint name is read with GET STACKED DIAGNOSTICS and only
--   `members_slot_unique` is retried. A `members_activated_pin_unique` violation
--   would mean two members pointing at one consumed E-PIN — Property 1 broken —
--   and retrying it would paper over the one failure that must be loud.
--
-- THE STATUS-WRITE FLAG is set immediately before the placement write and not at
-- the top of the function, so the sanctioned window is as narrow as it can be. It
-- is transaction-local (`set_config(..., true)`), so it is gone at COMMIT or
-- ROLLBACK and cannot leak to the next user of a pooled connection.
--
-- `where m.id = p_member_id and m.status = 'inactive'` is the second
-- serialisation point. Zero rows means a concurrent activation of the SAME MEMBER
-- won the race, which is JV220 (R12.6) — the member is already active, just not
-- by this transaction.
--
-- WHAT THE TRIGGERS FINISH OFF, so this function does not have to:
-- `members_require_consumed_pin` re-checks the cross-table invariant against the
-- E-PIN we just claimed, `members_no_placement_cycle` re-checks acyclicity, and
-- `epins_write_history` has already written the `used` row. This function writes
-- NOTHING to `pin_history`.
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
  v_member_code  text;
  v_status       text;
  v_sponsor_id   uuid;
  v_intended_leg text;

  v_rows         int;
  v_pin_status   text;
  v_pin_owner    uuid;
  v_pin_expiry   date;
  v_pin_found    boolean;

  v_parent_id    uuid;
  v_leg          text;
  v_parent_code  text;
  v_activated_at timestamptz;
  v_constraint   text;
  v_placed       boolean := false;
begin
  -- ── 1. the member (R12.10, R12.11) ───────────────────────────────────────
  select m.member_code, m.status, m.sponsor_id, m.intended_leg
    into v_member_code, v_status, v_sponsor_id, v_intended_leg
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
    select r.parent_id, r.leg
      into v_parent_id, v_leg
      from public.resolve_placement(v_sponsor_id, v_intended_leg) r;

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
$mlm_activate_member_internal$;


-- ----------------------------------------------------------------------------
-- activate_member(p_pin_id uuid) — the member-facing entry point (task 15.1)
--
-- Takes the E-PIN and nothing else. THE ACTOR IS NEVER AN ARGUMENT — it is
-- `current_member_id()` — which is the rule applied to every member-facing
-- function in this file and removes a whole class of authorisation bug by
-- construction: there is no parameter to tamper with.
--
-- `assert_member_not_blocked()` first, as R12.11 requires. The internal body
-- re-checks the target's status anyway, and for this entry point the two are the
-- same member; the duplication costs one `stable` function call and keeps the
-- blocked check where the design puts it — the first statement.
-- ----------------------------------------------------------------------------
create or replace function public.activate_member(p_pin_id uuid)
  returns table (member_code text, placement_parent_code text, leg text,
                 activated_at timestamptz)
  language plpgsql
  security definer
  set search_path = ''
as $mlm_activate_member$
declare
  v_me uuid;
begin
  perform public.assert_member_not_blocked();

  v_me := public.current_member_id();

  if v_me is null then
    raise exception 'this session has no member account'
      using errcode = 'JV004',
            hint    = 'This session has no member account.';
  end if;

  return query select * from public.activate_member_internal(v_me, p_pin_id);
end
$mlm_activate_member$;


-- ----------------------------------------------------------------------------
-- admin_activate_member(p_member_id uuid, p_pin_id uuid default null)
--     (R20.6, R20.7)
--
-- Manual activation by an administrator, for the member who paid outside the
-- system. It CONSUMES A REAL E-PIN — there is no "activate without a PIN" path,
-- which is how Property 2 ("no active member without a consumed E-PIN") survives
-- the existence of an admin console at all.
--
-- E-PIN SELECTION, in the order task 15.4 fixes:
--
--   p_pin_id supplied  -> it must be `unused`, and owned either by this member
--                         or by Admin Stock. Anything else is JV221.
--   p_pin_id null      -> the member's OLDEST `unused` E-PIN; failing that, the
--                         oldest `unused` E-PIN in Admin Stock; failing that JV221.
--
-- "Oldest" is `created_at`, then `id` as a tiebreak so the choice is deterministic
-- for two E-PINs generated in the same transaction — every row of one
-- `generate_series` batch shares a `created_at` to the microsecond.
--
-- AN ADMIN STOCK E-PIN IS ALLOCATED TO THE MEMBER FIRST, as its own UPDATE, and
-- that is not bureaucracy: the claim inside `activate_member_internal` requires
-- `owner_member_id = <member>`, and the allocation leaves an `allocated` history
-- row naming the acting administrator before the `used` row that follows it. The
-- trace view (task 12.1) therefore shows where the E-PIN came from, not just that
-- it was consumed.
--
-- `by_user` on both history rows is the ADMINISTRATOR's `auth.uid()`, because
-- `security definer` does not change `auth.uid()` — which is what R20.7's "record
-- the acting administrator" asks for.
-- ----------------------------------------------------------------------------
create or replace function public.admin_activate_member(
    p_member_id uuid,
    p_pin_id    uuid default null)
  returns table (member_code text, placement_parent_code text, leg text,
                 activated_at timestamptz)
  language plpgsql
  security definer
  set search_path = ''
as $mlm_admin_activate_member$
declare
  v_pin_id     uuid;
  v_pin_status text;
  v_pin_owner  uuid;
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

    if v_pin_id is null then
      raise exception 'no unused E-PIN available for member %', p_member_id
        using errcode = 'JV221',
              hint    = 'An unused E-PIN is required. None is available in this '
                        || 'member''s wallet or in Admin Stock.';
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
$mlm_admin_activate_member$;


-- ----------------------------------------------------------------------------
-- admin_set_member_status(p_member_id uuid, p_status text)
--     -> (member_code text, status text)
--     (R20.8, R20.9, R20.10, R4.11)
--
-- The third and last sanctioned writer of `members.status`, alongside
-- `register_member` (which only inserts) and the activation body.
--
-- BLOCKING RETAINS EVERYTHING (R20.8). The only column written is `status`;
-- `placement_parent_id`, `leg` and `activated_pin` are left exactly as they were,
-- which is R1.3's "a blocked member keeps their slot" and is why
-- `members_slot_unique` is not filtered on status. `members_require_consumed_pin`
-- still demands the consumed E-PIN for a blocked row that holds a leg, and it
-- still finds it.
--
-- UNBLOCKING IS NOT A FREE CHOICE OF STATUS (R20.9). The restored status is
-- decided by the row, not by the caller: `leg is not null` means the member holds
-- a slot and therefore was active, so they return to `active`; a member blocked
-- while still a lead returns to `inactive`. Honouring a caller's `'inactive'` for
-- a placed member would be rejected by `members_inactive_shape` anyway — that
-- shape CHECK requires a null placement — so deciding from the row is both
-- correct and the only thing that can succeed.
--
-- `active` WITHOUT A CONSUMED E-PIN IS REFUSED with JV124 (R20.10). The
-- `members_require_consumed_pin` trigger would refuse it one layer down with the
-- same code; pre-empting it here makes the message specific to the admin action
-- instead of describing a trigger the administrator did not know about.
--
-- The status argument is validated against the three legal values with SQLSTATE
-- 22023 `invalid_parameter_value` rather than a `JV` code, because the taxonomy
-- defines no code for "an administrator sent a value that is not a status" and
-- inventing one here would put a code in the system that the design does not
-- document. 22023 maps to HTTP 400, like every `JV` code does.
-- ----------------------------------------------------------------------------
create or replace function public.admin_set_member_status(
    p_member_id uuid,
    p_status    text)
  returns table (member_code text, status text)
  language plpgsql
  security definer
  set search_path = ''
as $mlm_admin_set_member_status$
declare
  v_code    text;
  v_current text;
  v_leg     text;
  v_pin     uuid;
  v_target  text;
begin
  if not public.is_admin() then
    raise exception 'administrator privileges are required'
      using errcode = 'JV002',
            hint    = 'You need administrator privileges to do that.';
  end if;

  if p_status is null or p_status not in ('active', 'inactive', 'blocked') then
    raise exception 'status must be active, inactive or blocked, got %',
                    coalesce(quote_literal(p_status), 'null')
      using errcode = '22023';
  end if;

  select m.member_code, m.status, m.leg, m.activated_pin
    into v_code, v_current, v_leg, v_pin
    from public.members m
   where m.id = p_member_id;

  if not found then
    raise exception 'no member with id %', p_member_id
      using errcode = 'JV230',
            hint    = 'No member holds that Member ID.';
  end if;

  if p_status = 'blocked' then
    v_target := 'blocked';
  elsif v_leg is not null and v_pin is not null then
    -- Holds a slot: the only status it can legally carry is `active`.
    v_target := 'active';
  elsif p_status = 'active' then
    raise exception 'member % cannot be set active without a consumed E-PIN', v_code
      using errcode = 'JV124',
            column  = 'activated_pin',
            hint    = 'A member cannot be activated without a consumed E-PIN.';
  else
    v_target := 'inactive';
  end if;

  if v_target <> v_current then
    perform set_config('jeevon.status_write', 'on', true);
    update public.members m set status = v_target where m.id = p_member_id;
  end if;

  return query select v_code, v_target;
end
$mlm_admin_set_member_status$;


-- ----------------------------------------------------------------------------
-- The two `p_member_code` overloads
--
-- The admin console routes are `/admin/members/:memberCode` and the trace view
-- keys on `member_code`, so the value the UI holds is the nine-character Member
-- ID, not a uuid. The design and the task list both fix the canonical signatures
-- on `p_member_id uuid`, so those stay exactly as written above and these two
-- resolve a code and delegate. Postgres overloading makes the pair unambiguous —
-- `uuid` and `text` cannot be confused — and PostgREST dispatches on the ARGUMENT
-- NAME, so `rpc('admin_set_member_status', { p_member_code, p_status })` and
-- `rpc('admin_set_member_status', { p_member_id, p_status })` each reach exactly
-- one function.
--
-- Neither wrapper re-implements anything: the `is_admin()` gate, the E-PIN
-- selection and the status rules all live in the canonical functions, so there is
-- one place where the rules are and two spellings of the way in. JV230 for an
-- unknown code is raised here, before the gate — which is harmless, because the
-- set of valid Member IDs is not a secret the admin console is protecting.
-- ----------------------------------------------------------------------------
create or replace function public.admin_activate_member(
    p_member_code text,
    p_pin_id      uuid default null)
  returns table (member_code text, placement_parent_code text, leg text,
                 activated_at timestamptz)
  language plpgsql
  security definer
  set search_path = ''
as $mlm_admin_activate_member_by_code$
declare
  v_id uuid;
begin
  select m.id into v_id
    from public.members m
   where m.member_code = upper(btrim(p_member_code));

  if not found then
    raise exception 'no member holds Member ID %', p_member_code
      using errcode = 'JV230',
            hint    = 'No member holds that Member ID.';
  end if;

  return query select * from public.admin_activate_member(v_id, p_pin_id);
end
$mlm_admin_activate_member_by_code$;


create or replace function public.admin_set_member_status(
    p_member_code text,
    p_status      text)
  returns table (member_code text, status text)
  language plpgsql
  security definer
  set search_path = ''
as $mlm_admin_set_member_status_by_code$
declare
  v_id uuid;
begin
  select m.id into v_id
    from public.members m
   where m.member_code = upper(btrim(p_member_code));

  if not found then
    raise exception 'no member holds Member ID %', p_member_code
      using errcode = 'JV230',
            hint    = 'No member holds that Member ID.';
  end if;

  return query select * from public.admin_set_member_status(v_id, p_status);
end
$mlm_admin_set_member_status_by_code$;


-- ============================================================================
-- 8.1 / 9.1 / 10.1 / 11.1 / 12.1 — E-PIN generation, allocation, transfer,
--                                   requests and blocking
--
-- Four of these five move E-PINs between owners, and they all move them THE SAME
-- WAY, because there is only one way that is correct under concurrency:
--
--   ONE `update ... where id = any(selection) and <eligibility>` statement,
--   whose AFFECTED-ROW COUNT MUST EQUAL THE SELECTION SIZE.
--
-- That single idea does three jobs at once. It makes the operation all-or-nothing
-- without a pre-read (if any row is ineligible the count falls short and the
-- function raises, so the transaction rolls back and NOTHING moves). It makes the
-- concurrent case correct by the same mechanism as Decision 1 — a competing
-- transaction's uncommitted row blocks ours, and on its commit our `WHERE` is
-- re-evaluated and no longer matches. And it means the ineligible set is
-- discovered rather than guessed, so JV232's `DETAIL` names the ids that actually
-- failed.
--
-- A READ-THEN-WRITE version of any of these functions would pass its own tests
-- and lose E-PINs in production. There is no `select ... for update` anywhere
-- below and none is needed.
--
-- NONE OF THESE FUNCTIONS WRITES TO `pin_history`. Every history row in the
-- system comes from `epins_write_history`, which is why the audit trail is
-- complete for writes nobody anticipated.
--
-- THE `p_owner_code text` ARGUMENT ORDER, and a forced deviation worth knowing
-- about. The design and the task list both write `admin_allocate_pins(p_pin_ids
-- uuid[] default null, p_batch_id uuid default null, p_owner_code text)`. That
-- signature is not legal SQL: Postgres requires every parameter after the first
-- defaulted one to have a default too. The names and the ORDER are kept exactly
-- as specified — they are what PostgREST dispatches on — and `p_owner_code` is
-- given `default null` with an explicit null check as its first act, so the
-- observable contract ("the destination is required") is unchanged.
-- ============================================================================


-- ----------------------------------------------------------------------------
-- random_pin_code() -> text — ten digits from a cryptographically secure source
--
-- R7.4 wants E-PIN codes that cannot be guessed, which rules out a sequence, a
-- timestamp, and `random()` (a deterministic PRNG whose state an attacker who has
-- seen a few codes can reconstruct).
--
-- `gen_random_uuid()` is drawn from `pg_strong_random`, the same CSPRNG that
-- backs pgcrypto's `gen_random_bytes` — and it is CORE Postgres 13+, which
-- matters here because block A1 installs pgcrypto on a best-effort basis and must
-- keep working on a database whose role cannot create extensions. Sixty of its
-- bits are read as an integer and reduced modulo 10^10; the modulo bias is
-- 2^60 / 10^10 ≈ one part in 10^8 and is irrelevant against a 10^10 space whose
-- real protection is the UNIQUE index, not the arithmetic.
--
-- `volatile` is the load-bearing declaration: inside the `insert ... select from
-- generate_series` below, a `stable` function would be evaluated ONCE and every
-- row in the batch would carry the same code.
-- ----------------------------------------------------------------------------
create or replace function public.random_pin_code()
  returns text
  language sql
  volatile
  set search_path = ''
as $mlm_random_pin_code$
  select lpad(
    ((('x' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 15))::bit(60)::bigint)
      % 10000000000)::text,
    10, '0')
$mlm_random_pin_code$;


-- ----------------------------------------------------------------------------
-- admin_generate_pins(p_count, p_amount, p_package, p_expiry, p_owner_code)
--     -> (batch_id uuid, created int)        (R7.1–R7.11, Properties 12, 16)
--
-- ONE `insert ... select from generate_series`, which is where the all-or-nothing
-- property comes from for free: a single statement either inserts every row or
-- none, so there is no partial batch to clean up and no loop to get wrong.
--
-- `p_owner_code` null generates into ADMIN STOCK (`owner_member_id` null);
-- supplying it generates straight into that member's wallet, which the history
-- trigger records as `generated` followed by `allocated`.
--
-- THE WHOLE-BATCH RETRY. A `pin_code` collision inside one batch, or against an
-- existing row, is astronomically unlikely — and if it happens the right response
-- is to generate a fresh batch rather than to patch up the colliding row, because
-- a batch is the unit an administrator allocates and traces. Three attempts with
-- a NEW `batch_id` each time; the old batch never existed, because the insert
-- that would have created it rolled back with the subtransaction.
--
-- The 1–500 range is checked with SQLSTATE 22023 rather than a `JV` code, for the
-- same reason `admin_set_member_status` does: the taxonomy defines `JV240` for a
-- MEMBER's request count (1–100) and no code for an administrator's batch size,
-- and inventing one would add an undocumented code to the system. 22023 maps to
-- HTTP 400 exactly as the `JV` class does.
-- ----------------------------------------------------------------------------
create or replace function public.admin_generate_pins(
    p_count      int,
    p_amount     numeric default 2999,
    p_package    text    default null,
    p_expiry     date    default null,
    p_owner_code text    default null)
  returns table (batch_id uuid, created int)
  language plpgsql
  security definer
  set search_path = ''
as $mlm_admin_generate_pins$
declare
  v_owner_id uuid;
  v_batch    uuid;
  v_created  int;
begin
  if not public.is_admin() then
    raise exception 'administrator privileges are required'
      using errcode = 'JV002',
            hint    = 'You need administrator privileges to do that.';
  end if;

  if p_count is null or p_count < 1 or p_count > 500 then
    raise exception 'E-PIN batch size must be between 1 and 500, got %',
                    coalesce(p_count::text, 'null')
      using errcode = '22023',
            column  = 'count';
  end if;

  if p_amount is null or p_amount <= 0 then
    raise exception 'E-PIN amount must be greater than zero, got %',
                    coalesce(p_amount::text, 'null')
      using errcode = '22023',
            column  = 'amount';
  end if;

  if p_owner_code is not null then
    select m.id into v_owner_id
      from public.members m
     where m.member_code = upper(btrim(p_owner_code));

    if not found then
      raise exception 'no member holds Member ID %', p_owner_code
        using errcode = 'JV230',
              hint    = 'No member holds that Member ID.';
    end if;
  end if;

  for v_attempt in 1 .. 3 loop
    v_batch := gen_random_uuid();

    begin
      insert into public.epins (
          pin_code, package, amount, status,
          owner_member_id, generated_by, batch_id, expiry_date)
      select public.random_pin_code(), p_package, p_amount, 'unused',
             v_owner_id, (select auth.uid()), v_batch, p_expiry
        from generate_series(1, p_count);

      get diagnostics v_created = row_count;

      return query select v_batch, v_created;
      return;

    exception
      when unique_violation then
        -- A `pin_code` collision. Discard the whole batch and draw again.
        null;
    end;
  end loop;

  raise exception 'could not generate % E-PINs with distinct codes after 3 attempts', p_count
    using errcode = '22023',
          hint    = 'Please try again.';
end
$mlm_admin_generate_pins$;


-- ----------------------------------------------------------------------------
-- admin_allocate_pins(p_pin_ids, p_batch_id, p_owner_code)
--     -> (allocated int, owner_code text, owner_name text)
--     (R8.1–R8.7, Property 13)
--
-- Moves `unused` E-PINs into a member's wallet, either by naming ids or by naming
-- a whole batch. EXACTLY ONE of the two must be supplied: both would make the
-- selection ambiguous, neither would make it empty.
--
-- THE SELECTION IS DEDUPLICATED before it is counted, which the specified
-- row-count equality needs in order to be meaningful. `array_length` of
-- `{a, a, b}` is 3 while the UPDATE can only ever affect 2 rows, so a caller who
-- sent the same id twice would get JV232 about E-PINs that were in fact perfectly
-- eligible. Nulls are dropped for the same reason.
--
-- The eligibility predicate is `status = 'unused'` and nothing else, exactly as
-- task 9.1 specifies — an administrator may allocate out of Admin Stock or
-- re-allocate a member's unused E-PIN, and only a `used`, `blocked` or `expired`
-- E-PIN is immovable. The ineligible ids are computed AFTER the UPDATE, from the
-- same predicate, so what `DETAIL` reports is what actually failed rather than a
-- second guess at it.
--
-- NOTIFYING THE DESTINATION MEMBER (R8.7) is recorded as intent and not
-- implemented: Phase 1 has no mail or SMS transport, and the `allocated`
-- `pin_history` row written by the trigger is the durable record a notifier would
-- read from when one exists. Nothing here blocks on delivery.
-- ----------------------------------------------------------------------------
create or replace function public.admin_allocate_pins(
    p_pin_ids    uuid[] default null,
    p_batch_id   uuid   default null,
    p_owner_code text   default null)
  returns table (allocated int, owner_code text, owner_name text)
  language plpgsql
  security definer
  set search_path = ''
as $mlm_admin_allocate_pins$
declare
  v_owner_id   uuid;
  v_owner_code text;
  v_owner_name text;
  v_selection  uuid[];
  v_expected   int;
  v_moved      int;
  v_bad        text;
begin
  if not public.is_admin() then
    raise exception 'administrator privileges are required'
      using errcode = 'JV002',
            hint    = 'You need administrator privileges to do that.';
  end if;

  if p_owner_code is null or btrim(p_owner_code) = '' then
    raise exception 'a destination Member ID is required'
      using errcode = '22023',
            column  = 'owner_code';
  end if;

  if (p_pin_ids is null) = (p_batch_id is null) then
    raise exception 'supply exactly one of p_pin_ids or p_batch_id'
      using errcode = '22023';
  end if;

  select m.id, m.member_code, m.full_name
    into v_owner_id, v_owner_code, v_owner_name
    from public.members m
   where m.member_code = upper(btrim(p_owner_code));

  if not found then
    raise exception 'no member holds Member ID %', p_owner_code
      using errcode = 'JV230',
            hint    = 'No member holds that Member ID.';
  end if;

  if p_pin_ids is not null then
    select array_agg(distinct x) into v_selection from unnest(p_pin_ids) x where x is not null;
  else
    select array_agg(e.id) into v_selection
      from public.epins e
     where e.batch_id = p_batch_id;
  end if;

  v_expected := coalesce(array_length(v_selection, 1), 0);

  if v_expected = 0 then
    raise exception 'the E-PIN selection is empty'
      using errcode = '22023',
            detail  = case when p_batch_id is not null
                           then 'batch ' || p_batch_id::text || ' holds no E-PINs'
                           else 'p_pin_ids contained no usable ids' end;
  end if;

  update public.epins e
     set owner_member_id = v_owner_id
   where e.id = any (v_selection)
     and e.status = 'unused';

  get diagnostics v_moved = row_count;

  if v_moved <> v_expected then
    select string_agg(x::text, ', ' order by x::text)
      into v_bad
      from unnest(v_selection) x
     where not exists (
       select 1 from public.epins e where e.id = x and e.status = 'unused');

    raise exception 'allocation refused: % of % selected E-PINs are not available',
                    v_expected - v_moved, v_expected
      using errcode = 'JV232',
            detail  = coalesce(v_bad, 'unknown'),
            hint    = 'Some of the selected E-PINs are no longer available. '
                      || 'Nothing was allocated.';
  end if;

  return query select v_moved, v_owner_code, v_owner_name;
end
$mlm_admin_allocate_pins$;


-- ----------------------------------------------------------------------------
-- transfer_pins(p_pin_ids uuid[], p_recipient_code text)
--     -> (transferred int, recipient_code text, recipient_name text)
--     (R10.3–R10.10, Property 13)
--
-- The member-facing sibling of `admin_allocate_pins`, with one extra clause in
-- the eligibility predicate and one extra refusal.
--
-- `and e.owner_member_id = v_me` IS THE AUTHORISATION. It is not a convenience
-- filter: it is the reason this function cannot move anybody else's E-PINs even
-- though it runs `security definer` and therefore outside RLS. The sender is
-- `current_member_id()` and never an argument, so there is nothing to tamper
-- with; the predicate then makes "E-PINs I do not own" and "E-PINs that do not
-- exist" the same unreported case, both of which simply fail to be counted and
-- land in JV232's `DETAIL`.
--
-- JV231 refuses a self-transfer (R10.8). It would otherwise succeed as a no-op
-- UPDATE — `owner_member_id` set to its current value, affected-row count equal
-- to the selection, no history row because nothing changed — and report a
-- transfer that did not happen.
-- ----------------------------------------------------------------------------
create or replace function public.transfer_pins(
    p_pin_ids         uuid[],
    p_recipient_code  text)
  returns table (transferred int, recipient_code text, recipient_name text)
  language plpgsql
  security definer
  set search_path = ''
as $mlm_transfer_pins$
declare
  v_me          uuid;
  v_to_id       uuid;
  v_to_code     text;
  v_to_name     text;
  v_selection   uuid[];
  v_expected    int;
  v_moved       int;
  v_bad         text;
begin
  perform public.assert_member_not_blocked();

  v_me := public.current_member_id();

  if v_me is null then
    raise exception 'this session has no member account'
      using errcode = 'JV004',
            hint    = 'This session has no member account.';
  end if;

  select m.id, m.member_code, m.full_name
    into v_to_id, v_to_code, v_to_name
    from public.members m
   where m.member_code = upper(btrim(coalesce(p_recipient_code, '')));

  if not found then
    raise exception 'no member holds Member ID %', p_recipient_code
      using errcode = 'JV230',
            column  = 'recipient_code',
            hint    = 'No member holds that Member ID.';
  end if;

  if v_to_id = v_me then
    raise exception 'cannot transfer E-PINs to yourself'
      using errcode = 'JV231',
            column  = 'recipient_code',
            hint    = 'You cannot transfer E-PINs to yourself.';
  end if;

  select array_agg(distinct x) into v_selection from unnest(p_pin_ids) x where x is not null;
  v_expected := coalesce(array_length(v_selection, 1), 0);

  if v_expected = 0 then
    raise exception 'no E-PINs were selected'
      using errcode = '22023',
            column  = 'pin_ids';
  end if;

  update public.epins e
     set owner_member_id = v_to_id
   where e.id = any (v_selection)
     and e.owner_member_id = v_me
     and e.status = 'unused';

  get diagnostics v_moved = row_count;

  if v_moved <> v_expected then
    select string_agg(x::text, ', ' order by x::text)
      into v_bad
      from unnest(v_selection) x
     where not exists (
       select 1 from public.epins e
        where e.id = x and e.owner_member_id = v_me and e.status = 'unused');

    raise exception 'transfer refused: % of % selected E-PINs are not available',
                    v_expected - v_moved, v_expected
      using errcode = 'JV232',
            detail  = coalesce(v_bad, 'unknown'),
            hint    = 'Some of the selected E-PINs are no longer available to transfer. '
                      || 'Nothing was transferred.';
  end if;

  return query select v_moved, v_to_code, v_to_name;
end
$mlm_transfer_pins$;


-- ----------------------------------------------------------------------------
-- create_pin_request(p_count int) (R11.1–R11.3, Property 28)
--
-- R5.9's policy would already allow a member to INSERT this row directly. It is
-- an RPC so that the 1–100 check and the already-pending message are server-side
-- and identical for every client, present and future.
--
-- JV241 COMES FROM THE INDEX, NOT FROM A READ. `pin_requests_one_pending_per_member`
-- is a partial unique index on `(member_id) where status = 'pending'`, so two
-- concurrent requests from one member cannot both succeed — the loser takes a
-- 23505 which is translated here. A `if exists (select ... pending)` pre-check
-- would let both pass under concurrency, which is exactly what task 11.2 tests
-- for.
--
-- THE RETURN SHAPE RENAMES ONE COLUMN. The table's column is `count`; the
-- function returns it as `requested_count`, because `count` as a plpgsql OUT
-- parameter shadows the aggregate of the same name inside the function body —
-- a trap that is better avoided than documented. The column itself is untouched.
-- ----------------------------------------------------------------------------
create or replace function public.create_pin_request(p_count int)
  returns table (id uuid, member_id uuid, requested_count int, status text,
                 created_at timestamptz)
  language plpgsql
  security definer
  set search_path = ''
as $mlm_create_pin_request$
declare
  v_me  uuid;
  v_row public.pin_requests;
begin
  perform public.assert_member_not_blocked();

  v_me := public.current_member_id();

  if v_me is null then
    raise exception 'this session has no member account'
      using errcode = 'JV004',
            hint    = 'This session has no member account.';
  end if;

  if p_count is null or p_count < 1 or p_count > 100 then
    raise exception 'E-PIN request count must be between 1 and 100, got %',
                    coalesce(p_count::text, 'null')
      using errcode = 'JV240',
            column  = 'count',
            hint    = 'Please request between 1 and 100 E-PINs.';
  end if;

  begin
    insert into public.pin_requests (member_id, count, status)
    values (v_me, p_count, 'pending')
    returning * into v_row;
  exception
    when unique_violation then
      raise exception 'a PIN request is already pending for this member'
        using errcode = 'JV241',
              hint    = 'You already have a PIN request pending.';
  end;

  return query select v_row.id, v_row.member_id, v_row.count, v_row.status, v_row.created_at;
end
$mlm_create_pin_request$;


-- ----------------------------------------------------------------------------
-- admin_handle_pin_request(p_request_id uuid, p_decision text)
--     -> (status text, created int)        (R11.6–R11.9)
--
-- Approve is GENERATE + ALLOCATE + MARK, in one transaction, and the ordering
-- below is the reason a double approval cannot double-generate:
--
--   THE `... where id = $1 and status = 'pending'` UPDATE COMES FIRST. It is the
--   serialisation point, by the same mechanism as Decision 1 — a second approval
--   blocks on the row, then re-evaluates its `WHERE` against the committed row,
--   finds `status = 'approved'`, affects zero rows and raises JV242. Generating
--   first and marking afterwards would let two administrators each generate a
--   batch before either marked the request.
--
-- The E-PINs are generated by `admin_generate_pins` with the member's own Member
-- ID as `p_owner_code`, so they land in that member's wallet directly and the
-- history trigger writes `generated` then `allocated` for each. Reusing the
-- generator rather than inlining an insert is what keeps the batch id, the code
-- generation and the 1–500 ceiling in one place.
--
-- Reject marks the row and creates no E-PIN, returning `created = 0`.
-- ----------------------------------------------------------------------------
create or replace function public.admin_handle_pin_request(
    p_request_id uuid,
    p_decision   text)
  returns table (status text, created int)
  language plpgsql
  security definer
  set search_path = ''
as $mlm_admin_handle_pin_request$
declare
  v_decision  text;
  v_target    text;
  v_member_id uuid;
  v_count     int;
  v_code      text;
  v_created   int := 0;
begin
  if not public.is_admin() then
    raise exception 'administrator privileges are required'
      using errcode = 'JV002',
            hint    = 'You need administrator privileges to do that.';
  end if;

  v_decision := lower(btrim(coalesce(p_decision, '')));

  if v_decision not in ('approve', 'reject') then
    raise exception 'decision must be approve or reject, got %',
                    coalesce(quote_literal(p_decision), 'null')
      using errcode = '22023';
  end if;

  v_target := case v_decision when 'approve' then 'approved' else 'rejected' end;

  update public.pin_requests r
     set status     = v_target,
         handled_at = now(),
         handled_by = (select auth.uid())
   where r.id = p_request_id
     and r.status = 'pending'
  returning r.member_id, r.count into v_member_id, v_count;

  if not found then
    raise exception 'PIN request % is no longer pending', p_request_id
      using errcode = 'JV242',
            hint    = 'That request has already been handled.';
  end if;

  if v_decision = 'approve' then
    select m.member_code into v_code from public.members m where m.id = v_member_id;

    select g.created into v_created
      from public.admin_generate_pins(p_count => v_count, p_owner_code => v_code) g;
  end if;

  return query select v_target, v_created;
end
$mlm_admin_handle_pin_request$;


-- ----------------------------------------------------------------------------
-- admin_block_pin(p_pin_id uuid) -> (pin_code text, status text)
--     (R13.4, R13.5)
--
-- `JV250` when the E-PIN is not `unused`, which is the whole rule: a `used`
-- E-PIN has already bought somebody a placement and withdrawing it would break
-- the bijection Property 8 counts, and `blocked` or `expired` is already
-- withdrawn. `epins_status_transition_guard` would refuse the move anyway with
-- JV121 — the `and e.status = 'unused'` predicate here is what turns that into
-- the specific, actionable JV250 instead.
--
-- The history row comes from the trigger, with `by_user` set to the acting
-- administrator's `auth.uid()`.
-- ----------------------------------------------------------------------------
create or replace function public.admin_block_pin(p_pin_id uuid)
  returns table (pin_code text, status text)
  language plpgsql
  security definer
  set search_path = ''
as $mlm_admin_block_pin$
declare
  v_code   text;
  v_status text;
begin
  if not public.is_admin() then
    raise exception 'administrator privileges are required'
      using errcode = 'JV002',
            hint    = 'You need administrator privileges to do that.';
  end if;

  update public.epins e
     set status = 'blocked'
   where e.id = p_pin_id
     and e.status = 'unused'
  returning e.pin_code into v_code;

  if not found then
    select e.pin_code, e.status into v_code, v_status
      from public.epins e
     where e.id = p_pin_id;

    if not found then
      raise exception 'no E-PIN with id %', p_pin_id
        using errcode = 'JV213',
              hint    = 'We could not find that E-PIN.';
    end if;

    raise exception 'E-PIN % is % and only an unused E-PIN can be blocked', v_code, v_status
      using errcode = 'JV250',
            hint    = 'Only an unused E-PIN can be blocked.';
  end if;

  return query select v_code, 'blocked'::text;
end
$mlm_admin_block_pin$;


-- ----------------------------------------------------------------------------
-- admin_pin_trace(p_pin_id uuid) -> json — the server side of the trace view
--     (R13.6, R13.7)
--
-- One round trip for the whole of one E-PIN's story: the E-PIN itself, every
-- `pin_history` row in chronological order, and — when the E-PIN has been
-- consumed — the activating member's Member ID, name, placement parent and leg.
--
-- `json` rather than a `table(...)`, matching `admin_member_detail` in the
-- design's catalogue, because the three parts have three different shapes and a
-- flattened join would repeat the E-PIN and the consumer on every history row.
--
-- THE ORDERING IS `created_at` THEN A LIFECYCLE RANK, which is not belt and
-- braces. Several history rows legitimately share a `created_at` to the
-- microsecond — `generated` and `allocated` from one `admin_generate_pins` into a
-- wallet, for instance, both stamped by the same `now()` inside one transaction —
-- so `created_at` alone leaves their order to the planner. The rank puts them in
-- the order the events actually happened.
--
-- Admin-gated like every `admin_*` function. Members see their own E-PINs'
-- history through block A3's `pin_history` SELECT policy instead, which is
-- narrower: it admits a row only when the member is its `from_member` or
-- `to_member`, or currently owns the E-PIN.
-- ----------------------------------------------------------------------------
create or replace function public.admin_pin_trace(p_pin_id uuid)
  returns json
  language plpgsql
  stable
  security definer
  set search_path = ''
as $mlm_admin_pin_trace$
declare
  v_result json;
begin
  if not public.is_admin() then
    raise exception 'administrator privileges are required'
      using errcode = 'JV002',
            hint    = 'You need administrator privileges to do that.';
  end if;

  -- Existence is checked here rather than by inspecting the assembled json. The
  -- `json` type has no equality operator, so `v_result -> 'pin' = 'null'::json`
  -- does not even parse; `json_typeof` would work but a plain row test says what
  -- it means and costs one primary-key lookup.
  if not exists (select 1 from public.epins e where e.id = p_pin_id) then
    raise exception 'no E-PIN with id %', p_pin_id
      using errcode = 'JV213',
            hint    = 'We could not find that E-PIN.';
  end if;

  select json_build_object(
    'pin', (select json_build_object(
                     'id', e.id, 'pin_code', e.pin_code, 'package', e.package,
                     'amount', e.amount, 'status', e.status, 'batch_id', e.batch_id,
                     'expiry_date', e.expiry_date, 'created_at', e.created_at,
                     'used_at', e.used_at,
                     'owner_code', (select o.member_code from public.members o
                                     where o.id = e.owner_member_id))
              from public.epins e where e.id = p_pin_id),

    'history', coalesce((select json_agg(row_to_json(h) order by h.created_at, h.rank)
                           from (select ph.action, ph.created_at, ph.note,
                                        fm.member_code as from_code,
                                        tm.member_code as to_code,
                                        ph.by_user,
                                        case ph.action
                                          when 'generated'   then 1
                                          when 'allocated'   then 2
                                          when 'transferred' then 3
                                          when 'blocked'     then 4
                                          when 'expired'     then 5
                                          when 'used'        then 6
                                        end as rank
                                   from public.pin_history ph
                                   left join public.members fm on fm.id = ph.from_member
                                   left join public.members tm on tm.id = ph.to_member
                                  where ph.pin_id = p_pin_id) h),
                        '[]'::json),

    'consumer', (select json_build_object(
                          'member_code', m.member_code,
                          'full_name', m.full_name,
                          'leg', m.leg,
                          'status', m.status,
                          'activated_at', m.activated_at,
                          'placement_parent_code',
                            (select p.member_code from public.members p
                              where p.id = m.placement_parent_id))
                   from public.epins e
                   join public.members m on m.id = e.used_by
                  where e.id = p_pin_id)
  )
  into v_result;

  return v_result;
end
$mlm_admin_pin_trace$;


-- ============================================================================
-- 20.1 — Downline access
--
-- The one place where a member reads OTHER MEMBERS' rows, which makes it a
-- security boundary rather than a convenience. Block A3 gives `members` a SELECT
-- policy for the caller's OWN ROW ONLY, so a direct query for a downline row
-- returns nothing (R5.14); these two `security definer` functions are the only
-- way that data is reachable, and the confinement check below is therefore the
-- entire access control for it.
-- ============================================================================


-- ----------------------------------------------------------------------------
-- is_in_subtree(p_node uuid, p_ancestor uuid) -> boolean — INTERNAL
--
-- "Is `p_node` either `p_ancestor` itself or somewhere beneath it in the
-- placement tree?" The confinement test both downline functions share (R17.4,
-- R17.5, Property 21).
--
-- It walks UPWARD from the node, not downward from the ancestor, and that choice
-- is about cost: upward is one index lookup per level on the primary key and
-- terminates at a root, while downward enumerates a whole subtree to answer a
-- yes/no question.
--
-- BOUNDED, AND EXHAUSTION MEANS FALSE. If `members_no_placement_cycle` has been
-- disabled and a cycle exists above the node, the walk would otherwise spin
-- forever inside a query a member can issue at will. Running out of hops is
-- reported as "not in the subtree", which fails CLOSED — the safe direction for
-- an authorisation check.
-- ----------------------------------------------------------------------------
create or replace function public.is_in_subtree(p_node uuid, p_ancestor uuid)
  returns boolean
  language plpgsql
  stable
  security definer
  set search_path = ''
as $mlm_is_in_subtree$
declare
  c_max_hops constant int := 10000;
  v_cursor uuid := p_node;
begin
  if p_node is null or p_ancestor is null then
    return false;
  end if;

  for i in 1 .. c_max_hops loop
    if v_cursor is null then
      return false;                       -- reached a root without meeting the ancestor
    end if;

    if v_cursor = p_ancestor then
      return true;
    end if;

    select m.placement_parent_id into v_cursor from public.members m where m.id = v_cursor;

    if not found then
      return false;
    end if;
  end loop;

  return false;                            -- a pre-existing cycle. Fail closed.
end
$mlm_is_in_subtree$;


-- ----------------------------------------------------------------------------
-- get_downline(p_root uuid default null, p_max_depth int default 20)
--     -> (member_id, member_code, full_name, placement_parent_id, leg, status, depth)
--     (R17.1–R17.9, R5.14, R18.1, R18.2, Property 21)
--
-- THE FOUR WAYS THIS RETURNS ZERO ROWS, each a requirement rather than an edge
-- case, and all four returning ZERO ROWS AND NO ERROR so none of them is
-- distinguishable from "this subtree is empty":
--
--   no session                                    R17.7
--   the caller is not `active`                    R17.6 — an inactive member has
--                                                 no tree, and the locked state
--                                                 in the UI issues no query at all
--   `p_root` is outside the caller's own subtree   R17.4
--   the subtree genuinely has no active members    the ordinary case
--
-- `is_admin()` SKIPS ALL THREE CHECKS (R17.5), which is what lets the admin tree
-- view take any root. An administrator has no `members` row, so without the skip
-- the status check alone would deny them.
--
-- A RECURSIVE CTE HERE, UNLIKE `resolve_placement`. The shapes are genuinely
-- different: spillover is a single chain where the bound is the whole point of
-- the exercise, while this is a breadth expansion whose natural expression is a
-- CTE and whose result IS the set. Both bounds are still explicit —
-- `depth < p_max_depth` and the `CYCLE` clause.
--
-- THE `CYCLE` CLAUSE IS NOT DECORATION (R17.8). `members_no_placement_cycle`
-- makes a cycle unreachable through any normal write, but task 20.3 deliberately
-- disables that trigger and creates one, and the requirement is that the READERS
-- TERMINATE rather than hang. `cycle d.member_id set is_cycle using cycle_path`
-- makes Postgres stop expanding a branch the moment it revisits a node; the
-- repeat row is marked and filtered out, so a corrupted chain yields a truncated
-- answer instead of an unresponsive database.
--
-- THE BASE CASE DOES NOT FILTER ON `active`, WHILE THE RECURSIVE STEP DOES, and
-- this is a deliberate reading of "active members only; root at depth 0". The
-- recursive step is where "active only" earns its keep: the walk follows active
-- children and stops at anybody else. The base row is the node that was ASKED
-- about, and whether the caller may see it has already been decided above. The
-- reason it matters is the seeded network root, which is permanently `inactive`
-- by construction — filtering the base case would make `get_downline(root)`
-- return nothing at all, so the admin tree view of the whole network would be
-- empty on every database. A member's own root is active whenever the status
-- check passed, so for the member-facing case the two readings coincide.
--
-- Note the consequence of the recursive step's filter, which matches
-- `resolve_placement` treating a blocked member as a non-occupant: a BLOCKED
-- member and everything beneath them drop out of the tree view until they are
-- unblocked. Their slot is still occupied; it is simply not shown.
-- ----------------------------------------------------------------------------
create or replace function public.get_downline(
    p_root      uuid default null,
    p_max_depth int  default 20)
  returns table (member_id uuid, member_code text, full_name text,
                 placement_parent_id uuid, leg text, status text, depth int)
  language plpgsql
  stable
  security definer
  set search_path = ''
as $mlm_get_downline$
declare
  v_me    uuid := public.current_member_id();
  v_admin boolean := public.is_admin();
  v_root  uuid := coalesce(p_root, public.current_member_id());
  v_depth int := least(greatest(coalesce(p_max_depth, 20), 0), 1000);
begin
  if v_root is null then
    return;                                                           -- R17.7
  end if;

  if not v_admin then
    if v_me is null then
      return;                                                         -- R17.7
    end if;

    if coalesce(public.current_member_status(), '') <> 'active' then
      return;                                                         -- R17.6
    end if;

    if not public.is_in_subtree(v_root, v_me) then
      return;                                                         -- R17.4
    end if;
  end if;

  return query
    with recursive d (member_id, member_code, full_name,
                      placement_parent_id, leg, status, depth) as (
      select m.id, m.member_code, m.full_name,
             m.placement_parent_id, m.leg, m.status, 0
        from public.members m
       where m.id = v_root
      union all
      select c.id, c.member_code, c.full_name,
             c.placement_parent_id, c.leg, c.status, d.depth + 1
        from public.members c
        join d on c.placement_parent_id = d.member_id
       where c.status = 'active'
         and d.depth < v_depth
    )
    cycle member_id set is_cycle using cycle_path
    select d.member_id, d.member_code, d.full_name,
           d.placement_parent_id, d.leg, d.status, d.depth
      from d
     where not d.is_cycle
     order by d.depth, d.leg nulls first, d.member_code;
end
$mlm_get_downline$;


-- ----------------------------------------------------------------------------
-- get_leg_counts(p_root uuid default null) -> (left_count int, right_count int)
--     (R17.10, R19.11, R18.8, Property 22)
--
-- Two integers, under the identical confinement rule as `get_downline`. Separate
-- from it so the dashboard summary and the admin stats can read the pair without
-- transferring a subtree — which for a mature network is the difference between
-- two numbers and tens of thousands of rows.
--
-- The CTE starts at the root's CHILDREN, each carrying the leg it sits in as
-- `top_leg`, and every descendant inherits it. So the counts are "active members
-- in my left leg" and "in my right leg", with the root itself in neither — which
-- is what the dashboard labels them.
--
-- The depth bound is an internal constant rather than an argument, because the
-- signature the design fixes takes only `p_root` and a COUNT that silently
-- stopped at depth 20 would be wrong rather than partial. One thousand levels is
-- far beyond any real network and the `CYCLE` clause handles the corrupt case.
-- ----------------------------------------------------------------------------
create or replace function public.get_leg_counts(p_root uuid default null)
  returns table (left_count int, right_count int)
  language plpgsql
  stable
  security definer
  set search_path = ''
as $mlm_get_leg_counts$
declare
  c_max_depth constant int := 1000;
  v_me    uuid := public.current_member_id();
  v_admin boolean := public.is_admin();
  v_root  uuid := coalesce(p_root, public.current_member_id());
begin
  if v_root is null then
    return query select 0, 0;
    return;
  end if;

  if not v_admin then
    if v_me is null
       or coalesce(public.current_member_status(), '') <> 'active'
       or not public.is_in_subtree(v_root, v_me) then
      return query select 0, 0;
      return;
    end if;
  end if;

  return query
    with recursive t (node_id, top_leg, depth) as (
      select m.id, m.leg, 1
        from public.members m
       where m.placement_parent_id = v_root
         and m.status = 'active'
      union all
      select c.id, t.top_leg, t.depth + 1
        from public.members c
        join t on c.placement_parent_id = t.node_id
       where c.status = 'active'
         and t.depth < c_max_depth
    )
    cycle node_id set is_cycle using cycle_path
    select count(*) filter (where t.top_leg = 'left')::int,
           count(*) filter (where t.top_leg = 'right')::int
      from t
     where not t.is_cycle;
end
$mlm_get_leg_counts$;


-- ============================================================================
-- 3.6 — The idempotent seeds
--
-- Two rows, both guarded so a second application of this file changes nothing:
-- the permanently-`inactive` NETWORK ROOT, and the ADMINISTRATOR.
--
-- NOTHING CAN REGISTER UNTIL THE ROOT EXISTS, which is why this is a migration
-- seed and not an operational step. `register_member` requires a sponsor, every
-- sponsor must be an eligible member, and the first joiner has nobody to name
-- unless one member already exists with no sponsor of their own.
--
-- WHY THE ROOT IS `inactive` AND MUST STAY THAT WAY. It is forced, not chosen.
-- `members_active_shape` requires an `active` row to carry a non-null
-- `placement_parent_id`, and `members_not_own_parent` forbids that parent being
-- itself — so "an active member with no parent" is UNREACHABLE and the tree
-- cannot be rooted by an active member. Block A1 records this as a known and
-- accepted consequence of keeping Requirement 1 strict; this seed is the other
-- half of that answer. The root therefore never activates, never consumes an
-- E-PIN, holds no slot, and appears in no leg count.
--
-- `register_member` and `validate_sponsor` both exempt it through
-- `sponsor_is_eligible`, which identifies it as "null `sponsor_id` and
-- `inactive`" — a shape no other row in the table can have, because every other
-- row got its `sponsor_id` from `register_member`.
-- ============================================================================

do $mlm_seed_root$
declare
  -- A FIXED uuid, derived from a fixed string, so re-running this file converges
  -- on the same identity instead of creating a second root. `md5(...)::uuid` is
  -- deterministic, needs no extension and needs no value stored anywhere else.
  c_root_uid constant uuid := md5('jeevon.network.root')::uuid;
  c_root_email constant text := 'root@jeevon.invalid';
  v_uid uuid;
begin
  -- The auth user first: `members.auth_user_id` is NOT NULL and references it.
  -- Matched on EITHER id or email, so a row created by an earlier run under a
  -- different scheme is adopted rather than collided with.
  select u.id into v_uid
    from auth.users u
   where u.id = c_root_uid or u.email = c_root_email
   limit 1;

  if v_uid is null then
    -- `raw_user_meta_data` deliberately carries NO `sponsor_code`, so
    -- `on_auth_user_created` skips this row and does not try to register the
    -- root as a member of itself.
    insert into auth.users (id, email, raw_user_meta_data)
    values (c_root_uid, c_root_email,
            '{"jeevon_role": "network_root"}'::jsonb);
    v_uid := c_root_uid;
  end if;

  -- The member row. JEE100001 is the first code the `max() + 1` allocator would
  -- ever issue, so the root occupies it and real members start at JEE100002.
  if not exists (select 1 from public.members m where m.member_code = 'JEE100001') then
    insert into public.members (
        member_code, auth_user_id, full_name, mobile, email, status)
    values ('JEE100001', v_uid, 'Jeevon Network Root', '0000000000', c_root_email, 'inactive');

    raise notice 'seeded the network root JEE100001 (auth user %)', v_uid;
  end if;
end
$mlm_seed_root$;


do $mlm_seed_admin$
declare
  -- The same deterministic-identity trick as the root, for the same reason.
  c_owner_uid constant uuid := md5('jeevon.owner')::uuid;
  c_owner_email constant text := 'owner@jeevon.invalid';
  v_uid uuid;
begin
  -- ── (a) the seeded administrator identity ────────────────────────────────
  --
  -- WHY THIS EXISTS AT ALL, since the design's seed is only the `admin_users`
  -- insert in (b). On a brand-new database (b) inserts NOTHING, because no
  -- `auth.users` row has the owner's address yet — so `is_admin()` is false for
  -- everybody, every `admin_*` function raises JV002, and there is no way to
  -- generate the first E-PIN. Seeding a standing identity makes the admin
  -- surface exercisable from the moment the migration lands.
  --
  -- IT CANNOT BE LOGGED IN TO. No `encrypted_password` is written and none can
  -- be guessed, so the only way to act as it is to hold the project's JWT secret
  -- — and anyone holding that can already mint a `service_role` token, so this
  -- adds no attack surface. It is an identity for server-side use, not an
  -- account.
  --
  -- TO MAKE A REAL PERSON AN ADMINISTRATOR: have them sign up normally, then
  --
  --   insert into public.admin_users (auth_user_id)
  --   select id from auth.users where email = '<their address>'
  --   on conflict do nothing;
  --
  -- or add their address to the list in (b) and re-apply this file.
  select u.id into v_uid
    from auth.users u
   where u.id = c_owner_uid or u.email = c_owner_email
   limit 1;

  if v_uid is null then
    insert into auth.users (id, email, raw_user_meta_data)
    values (c_owner_uid, c_owner_email, '{"jeevon_role": "owner"}'::jsonb);
    v_uid := c_owner_uid;
  end if;

  insert into public.admin_users (auth_user_id)
  values (v_uid)
  on conflict (auth_user_id) do nothing;

  -- ── (b) the design's email-based seed (R4.5) ─────────────────────────────
  --
  -- Promotes any already-registered login whose address is in the list. A no-op
  -- when none exists, and `on conflict do nothing` makes repeated execution
  -- leave exactly one row per administrator.
  insert into public.admin_users (auth_user_id)
  select u.id
    from auth.users u
   where u.email in ('owner@jeevon.example', 'admin@jeevon.example')
  on conflict (auth_user_id) do nothing;
end
$mlm_seed_admin$;


-- ############################################################################
-- #                                                                          #
-- #  BLOCK A3 — RLS: grants and row-level security policies   (task 4.x)     #
-- #                                                                          #
-- #    4.1  enable RLS on all seven tables and create every policy            #
-- #    4.2  table, column and execute grants                                  #
-- #                                                                          #
-- ############################################################################

-- ============================================================================
-- THE FOUR MECHANISMS, IN THE ORDER POSTGRES EVALUATES THEM
--
--   1. table and column GRANTs   — may this role touch this operation at all?
--   2. row-level policies USING  — which existing rows may it see or change?
--   3. policies WITH CHECK       — is the proposed new row allowed?
--   4. triggers                  — is the change itself legal?
--
-- Getting that ORDER right is what resolves Decision 5, so it is worth stating
-- before any of it: A PRIVILEGE FAILURE HAPPENS BEFORE ANY ROW IS EXAMINED, and
-- therefore cannot leak anything about rows. That single fact is why a member
-- naming `status` in an UPDATE gets a byte-identical 42501 whether the target is
-- their own row, another member's row, or a uuid matching nothing — which is the
-- apparent conflict between R5.4 (name the forbidden column) and R5.18 (never
-- reveal whether a row exists) dissolving, because the two govern disjoint
-- situations.
--
-- TWO CONVENTIONS APPLIED TO EVERY POLICY BELOW.
--
--   `(select auth.uid())` and never a bare `auth.uid()`. Wrapping it in a
--   scalar subquery makes Postgres evaluate it as an InitPlan ONCE PER
--   STATEMENT instead of once per row. On a `members` scan that is the
--   difference between one GUC parse and one per row.
--
--   `not public.is_blocked()` in every member-facing policy. This is R5.17 and
--   layer 1 of Decision 8: because the helper reads LIVE TABLE STATE rather than
--   a JWT claim, a session established BEFORE a block starts returning zero rows
--   the moment the block commits — with no latency, and without waiting for a
--   token refresh. It is deliberately absent from `admin_users`, where the
--   subject has no `members` row at all.
--
-- WHY ANON HOLDS `select` ON SIX TABLES AND IT IS NOT A LEAK. R5.13 requires an
-- anonymous request to get ZERO ROWS WITHOUT AN ERROR from each of them, and an
-- absent SELECT privilege raises 42501 instead — the wrong observable, and one
-- that confirms the table exists. So `anon` gets the privilege and matches NO
-- POLICY (every policy below is `to authenticated`), which under RLS means zero
-- rows and no error. The privilege layer says "you may ask"; the policy layer
-- says "the answer is nothing".
--
-- WHY `authenticated` HOLDS `update`/`delete` ON `epins`,
-- `wallet_transactions` AND `pin_requests`. Same mechanism, opposite direction.
-- R5.6, R5.9 and R5.10 require a member-issued UPDATE or DELETE on those tables
-- to MODIFY ZERO ROWS rather than raise, and "zero rows" is only observable if
-- the role holds the privilege and matches no policy. R5.7 by contrast requires
-- `pin_history` writes to be REJECTED, so `pin_history` gets no write privilege
-- at all, and the `pin_history_append_only` trigger backs that up for the roles
-- privileges do not reach.
--
--   THE LOAD-BEARING INVARIANT THAT FOLLOWS: those three tables are safe
--   precisely and only because THEY HAVE NO UPDATE OR DELETE POLICY. Adding one
--   — for any reason, however narrow — hands members a direct write path to
--   E-PIN ownership. Every write in this system goes through a `security
--   definer` function, and that must stay true.
-- ============================================================================


-- ----------------------------------------------------------------------------
-- 4.1 — Enable row-level security on all seven tables
--
-- RLS with no matching policy denies everything, which is R5.1's "deny anything
-- not matched by an explicit policy" obtained by default rather than by a
-- catch-all rule. `enable row level security` is idempotent.
--
-- The table OWNER (`postgres`) and any role with `rolbypassrls` (`service_role`
-- on Supabase) are NOT subject to these policies — `force row level security` is
-- deliberately not set. That is what lets the `security definer` functions in
-- block A2 read across members, and it is why the db test suite, which connects
-- as `postgres`, tests CONSTRAINTS AND TRIGGERS while the isolation suite tests
-- POLICIES over real anon-key sessions. The two halves check different layers and
-- neither can substitute for the other.
-- ----------------------------------------------------------------------------
alter table public.members             enable row level security;
alter table public.epins               enable row level security;
alter table public.pin_history         enable row level security;
alter table public.pin_requests        enable row level security;
alter table public.wallet_transactions enable row level security;
alter table public.admin_users         enable row level security;
alter table public.member_lookup_log   enable row level security;


-- ----------------------------------------------------------------------------
-- members (R5.2, R5.3, R5.4, R5.11, R5.17)
--
-- SELECT is two separate policies rather than one disjunction, because Postgres
-- ORs permissive policies anyway and two named policies make the admin path
-- greppable and separately droppable.
--
-- UPDATE carries the same expression in USING and WITH CHECK. USING decides which
-- rows may be updated; WITH CHECK decides what the row may look like afterwards.
-- Omitting WITH CHECK would let a member update their own row into a shape that
-- no longer matched the policy — here, repointing `auth_user_id` at somebody else
-- — and the column GRANT plus `members_immutable_columns` would both stop that,
-- but a policy that depends on two other mechanisms for its own meaning is a
-- policy waiting to be wrong.
--
-- NO INSERT POLICY: only `register_member` writes rows, from inside the
-- `auth.users` trigger. NO DELETE POLICY: members are blocked, never deleted,
-- and `auth.users` is referenced ON DELETE RESTRICT so a placed member's login
-- cannot be removed either (R4.3).
-- ----------------------------------------------------------------------------
drop policy if exists members_select_own on public.members;
create policy members_select_own
  on public.members
  for select
  to authenticated
  using (auth_user_id = (select auth.uid()) and not public.is_blocked());

drop policy if exists members_select_admin on public.members;
create policy members_select_admin
  on public.members
  for select
  to authenticated
  using (public.is_admin());

drop policy if exists members_update_own on public.members;
create policy members_update_own
  on public.members
  for update
  to authenticated
  using (auth_user_id = (select auth.uid()) and not public.is_blocked())
  with check (auth_user_id = (select auth.uid()) and not public.is_blocked());


-- ----------------------------------------------------------------------------
-- epins (R5.5, R5.6, R5.11)
--
-- SELECT own or admin. NO INSERT, UPDATE or DELETE POLICY FOR ANYONE, including
-- administrators (R5.11) — they read everything and write nothing directly,
-- because every write goes through a `security definer` function.
--
-- `public.current_member_id()` instead of a subquery against `members`: one
-- `stable` call per statement, and it keeps this policy from being the place
-- somebody accidentally writes a recursive read of another table's policy.
-- ----------------------------------------------------------------------------
drop policy if exists epins_select_own on public.epins;
create policy epins_select_own
  on public.epins
  for select
  to authenticated
  using (owner_member_id = public.current_member_id() and not public.is_blocked());

drop policy if exists epins_select_admin on public.epins;
create policy epins_select_admin
  on public.epins
  for select
  to authenticated
  using (public.is_admin());


-- ----------------------------------------------------------------------------
-- pin_history (R5.7, R1.12)
--
-- Three ways a member may see a history row, which between them cover their own
-- E-PINs' whole story without exposing anybody else's:
--
--   they are the `from_member`  — an E-PIN that left their wallet
--   they are the `to_member`    — one that arrived, or that they consumed
--   they currently OWN the E-PIN — including its `generated` row, written before
--                                  they owned it and so carrying neither of them
--
-- The third is why the subquery exists. The `generated` row for an E-PIN created
-- into Admin Stock has `from_member` and `to_member` both null, and a member who
-- later receives that E-PIN should still see where it came from.
--
-- The subquery reads `epins` from inside a policy on `pin_history`, which is
-- safe: different table, and `epins`'s own policies do not reference
-- `pin_history`, so there is no cycle of the kind that raises 42P17.
--
-- NO WRITE POLICY, and unlike `epins` NO WRITE PRIVILEGE EITHER, because R5.7
-- requires member INSERT, UPDATE and DELETE to be REJECTED rather than to affect
-- zero rows. `pin_history_append_only` is the second layer, for `postgres` and
-- for any future definer function.
-- ----------------------------------------------------------------------------
drop policy if exists pin_history_select_own on public.pin_history;
create policy pin_history_select_own
  on public.pin_history
  for select
  to authenticated
  using (
    not public.is_blocked()
    and (
      from_member = public.current_member_id()
      or to_member = public.current_member_id()
      or pin_id in (
        select e.id from public.epins e
         where e.owner_member_id = public.current_member_id())
    ));

drop policy if exists pin_history_select_admin on public.pin_history;
create policy pin_history_select_admin
  on public.pin_history
  for select
  to authenticated
  using (public.is_admin());


-- ----------------------------------------------------------------------------
-- pin_requests (R5.8, R5.9)
--
-- The one table a member may INSERT into directly. The WITH CHECK is the whole
-- of R5.9: the new row must be theirs and must be `pending`, so a member cannot
-- file a request on somebody else's behalf and cannot self-approve by inserting
-- a row that is already `approved`.
--
-- `create_pin_request` exists anyway, so that the 1–100 range and the
-- already-pending message are server-side and identical for every client; this
-- policy is what makes the direct path safe for the clients that take it.
--
-- NO UPDATE OR DELETE POLICY: approval and rejection go through
-- `admin_handle_pin_request`, and a member-issued UPDATE therefore affects zero
-- rows, as R5.9 requires.
-- ----------------------------------------------------------------------------
drop policy if exists pin_requests_select_own on public.pin_requests;
create policy pin_requests_select_own
  on public.pin_requests
  for select
  to authenticated
  using (member_id = public.current_member_id() and not public.is_blocked());

drop policy if exists pin_requests_select_admin on public.pin_requests;
create policy pin_requests_select_admin
  on public.pin_requests
  for select
  to authenticated
  using (public.is_admin());

drop policy if exists pin_requests_insert_own on public.pin_requests;
create policy pin_requests_insert_own
  on public.pin_requests
  for insert
  to authenticated
  with check (
    member_id = public.current_member_id()
    and status = 'pending'
    and not public.is_blocked());


-- ----------------------------------------------------------------------------
-- wallet_transactions (R5.10, R5.11)
--
-- SELECT own or admin, and no write policy for anyone — not members, not
-- administrators. Phase 1 writes no rows at all and there is no function with
-- write access either, so the table is readable and otherwise inert. It exists so
-- the dashboard's wallet placeholder reads a real relation and so Phase 2
-- commission logic has somewhere to write.
-- ----------------------------------------------------------------------------
drop policy if exists wallet_transactions_select_own on public.wallet_transactions;
create policy wallet_transactions_select_own
  on public.wallet_transactions
  for select
  to authenticated
  using (member_id = public.current_member_id() and not public.is_blocked());

drop policy if exists wallet_transactions_select_admin on public.wallet_transactions;
create policy wallet_transactions_select_admin
  on public.wallet_transactions
  for select
  to authenticated
  using (public.is_admin());


-- ----------------------------------------------------------------------------
-- admin_users (R5.12)
--
-- One policy: `is_admin()`. A non-administrator reads zero rows WITHOUT an error
-- and cannot write, and `is_admin()` still returns false for them — which it can
-- do precisely because it is `security definer` and does not consult this policy.
--
-- `not public.is_blocked()` is deliberately absent. The subject of this table is
-- an administrator, who by construction has no `members` row, so `is_blocked()`
-- is false for them anyway; adding it would be a check that can only ever be a
-- no-op, and a no-op check invites the reader to wonder what it is for.
-- ----------------------------------------------------------------------------
drop policy if exists admin_users_select_admin on public.admin_users;
create policy admin_users_select_admin
  on public.admin_users
  for select
  to authenticated
  using (public.is_admin());


-- ----------------------------------------------------------------------------
-- member_lookup_log — RLS enabled, NO POLICIES AT ALL
--
-- Not an omission. The table is the rate-limit ledger (Decision 7): it is written
-- only from inside `enforce_lookup_rate_limit`, which is `security definer` and
-- therefore not subject to policies, and NO ROLE MAY READ IT. Its `caller_key`
-- column holds member uuids and client IP addresses, so a readable ledger would
-- be a worse privacy leak than the lookups it is there to limit.
--
-- Block A3 also gives it no table grants, so an anon or member query raises
-- rather than returning zero rows. That asymmetry with the other six tables is
-- intentional: R5.13 enumerates six tables and this is not one of them.
-- ----------------------------------------------------------------------------
-- (no policies — see above)


-- ============================================================================
-- 4.2 — Table, column and execute grants
-- ============================================================================

-- PostgREST reaches `public` through these two roles. Idempotent, and already
-- true on a real Supabase instance; stated here so `jeevon_test` and production
-- end up describing the same thing.
grant usage on schema public to anon, authenticated, service_role;


-- ----------------------------------------------------------------------------
-- Table privileges
--
-- Read the matrix as "what the privilege layer permits", remembering that the
-- policy layer above then decides which rows:
--
--   table                 anon      authenticated              service_role
--   members               select    select, update(19 cols)     all
--   epins                 select    select, update, delete      all
--   pin_history           select    select                      all
--   pin_requests          select    select, insert, update, delete  all
--   wallet_transactions   select    select, update, delete      all
--   admin_users           select    select                      all
--   member_lookup_log     —         —                           all
--
-- `anon` has SELECT so R5.13's "zero rows without raising an error" is what an
-- anonymous request observes, and nothing else, so every anonymous write is an
-- error. `authenticated` holds UPDATE and DELETE exactly where a requirement
-- says "modify zero rows" and nowhere else. No role is granted INSERT on
-- `epins`, `pin_history` or `wallet_transactions`, where a requirement says
-- "reject with an error".
--
-- `service_role` is granted explicitly rather than left to Supabase's default
-- privileges, for the reason the 3.1 block documents at length: those defaults
-- exist on production and not on `jeevon_test`, so relying on them makes the ACL
-- a property of the instance instead of a property of this file. It bypasses RLS
-- anyway; the grants only make that visible. The Phase 1 RUNTIME holds no
-- service-role credential — this is for the test suite's cleanup and for a human
-- operator in Studio.
--
-- Every `revoke` precedes its `grant` so the result is identical whether or not
-- the privilege was already held, and both are idempotent.
-- ----------------------------------------------------------------------------
revoke all on public.members             from anon, authenticated;
revoke all on public.epins               from anon, authenticated;
revoke all on public.pin_history         from anon, authenticated;
revoke all on public.pin_requests        from anon, authenticated;
revoke all on public.wallet_transactions from anon, authenticated;
revoke all on public.admin_users         from anon, authenticated;
revoke all on public.member_lookup_log   from anon, authenticated, public;

grant select on public.members             to anon, authenticated;
grant select on public.epins               to anon, authenticated;
grant select on public.pin_history         to anon, authenticated;
grant select on public.pin_requests        to anon, authenticated;
grant select on public.wallet_transactions to anon, authenticated;
grant select on public.admin_users         to anon, authenticated;

-- "Modify zero rows" needs the privilege plus the absent policy. See the long
-- note at the top of this block.
grant update, delete         on public.epins               to authenticated;
grant update, delete         on public.wallet_transactions to authenticated;
grant insert, update, delete on public.pin_requests        to authenticated;

grant select, insert, update, delete on public.members             to service_role;
grant select, insert, update, delete on public.epins               to service_role;
grant select, insert, update, delete on public.pin_history         to service_role;
grant select, insert, update, delete on public.pin_requests        to service_role;
grant select, insert, update, delete on public.wallet_transactions to service_role;
grant select, insert, update, delete on public.admin_users         to service_role;
grant select, insert, update, delete on public.member_lookup_log   to service_role;


-- ----------------------------------------------------------------------------
-- Column privileges on members — design Decision 5, R5.3 and R5.4
--
-- THE NINETEEN member-editable columns of R5.3, and nothing else. The
-- `revoke all` above has already removed UPDATE entirely, so this grant IS the
-- whitelist: anything not named here is unwritable by a member, including the
-- eleven columns R5.4 enumerates and any column added to this table in future —
-- which fails CLOSED, the right default.
--
-- WHY THIS AND NOT A TRIGGER, OR A POLICY. Because the privilege check is
-- evaluated against THE STATEMENT'S TARGET COLUMN LIST and not against any row,
-- it happens before RLS, and its outcome is therefore identical whether the
-- target row is the caller's own, another member's, or a uuid that matches
-- nothing. That is what makes R5.4 ("name the forbidden column") and R5.18
-- ("never reveal whether a row exists") both true at once, and it is the single
-- observation Decision 5 turns on. A trigger would fire per row and so could only
-- reject rows it could see.
--
-- `members_immutable_columns` in block A2 independently re-rejects
-- `sponsor_id`, `placement_parent_id`, `leg`, `status`, `activated_pin`,
-- `member_code`, `auth_user_id` and `email` with a column-naming JV11x error. The
-- two layers cover different callers: column grants cover member sessions,
-- the trigger covers everything grants do not apply to — `postgres`,
-- `service_role`, and a future `security definer` function that forgets to
-- restrict itself.
--
-- SELECT is granted on all columns, not a subset: row visibility already confines
-- reads to the caller's own row, so there is nothing to hide column-wise.
-- ----------------------------------------------------------------------------
grant update (
    full_name, father_name, mother_name, gender, dob, marital_status, mobile,
    address, city, state, pincode, pan, occupation, bank_name, bank_account,
    bank_ifsc, nominee_name, nominee_relation, nominee_dob)
  on public.members to authenticated;


-- ----------------------------------------------------------------------------
-- Execute privileges — the design's four categories
--
-- The pattern is the one the 3.1 block establishes and explains: REVOKE FROM
-- EVERY ROLE BY NAME, then grant the intended list. `revoke ... from public`
-- alone is not sufficient on a real Supabase instance, because `pg_default_acl`
-- carries `alter default privileges in schema public grant execute on functions
-- to anon, authenticated, service_role` — per-role grants written into `proacl`
-- at CREATE time, which revoking the `PUBLIC` pseudo-role does not touch. Applied
-- without the named revokes, every function in this file would come out granted
-- to `anon` on production and correctly restricted on `jeevon_test`, and the two
-- databases would disagree about who may call `register_member`.
--
--   PUBLIC      anon, authenticated   — called with or without a session
--   MEMBER      authenticated         — meaningless without one
--   ADMIN       authenticated         — gated INTERNALLY by is_admin(), because
--                                       an administrator is an ordinary
--                                       authenticated session plus a row in
--                                       `admin_users`. There is no admin ROLE to
--                                       grant to, which is why every admin_*
--                                       function's first statement is the gate.
--   INTERNAL    nobody                — reachable only from inside another
--                                       `security definer` function, which runs
--                                       as the owner and so needs no grant
--
-- THE INTERNAL LIST IS THE SECURITY-RELEVANT ONE, so here is why each member of
-- it is there:
--
--   register_member            takes the auth user id as an argument (R16.11). A
--                              client that could call it could register a member
--                              row against somebody else's login.
--   activate_member_internal   takes the acting member as an argument. A client
--                              that could call it could spend another member's
--                              E-PIN, or activate another member.
--   enforce_lookup_rate_limit  writes the ledger. A client that could call it
--                              could fill another caller's window, or its own,
--                              to no purpose.
--   assert_member_not_blocked  harmless to call, but it is a guard rather than a
--                              feature and the design lists it as internal.
--   is_in_subtree              answers a question about the tree's SHAPE for
--                              arbitrary pairs of members, which is exactly the
--                              confinement `get_downline` enforces. Granting it
--                              would hand out the oracle the guard exists to
--                              deny.
--   sponsor_is_eligible        a pure predicate over two column values; useful
--                              only to something that already has the row.
--   random_pin_code            a client that could call it could enumerate E-PIN
--                              codes from the same generator, cheaply, offline.
--   on_auth_user_created       a trigger function; not callable from SQL anyway.
--
-- `auth_access_token_hook` is the one function granted to `supabase_auth_admin`
-- and to nothing else: GoTrue calls it while minting a token, and no client ever
-- should.
--
-- `resolve_placement` IS granted to `authenticated`, which deserves a word since
-- it is the placement algorithm. It writes nothing, and what it reveals is which
-- slot a given sponsor's leg would offer — information that sponsor's own tree
-- view already shows them. The design grants it for the vacant-slot preview and
-- for the test harness.
-- ----------------------------------------------------------------------------

-- PUBLIC
revoke execute on function public.validate_sponsor(text)
  from public, anon, authenticated, service_role, supabase_auth_admin;
grant  execute on function public.validate_sponsor(text) to anon, authenticated;

-- MEMBER
revoke execute on function public.session_state()
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.lookup_member(text)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.resolve_placement(uuid, text)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.activate_member(uuid)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.transfer_pins(uuid[], text)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.create_pin_request(int)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.get_downline(uuid, int)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.get_leg_counts(uuid)
  from public, anon, authenticated, service_role, supabase_auth_admin;

grant execute on function public.session_state()                  to authenticated;
grant execute on function public.lookup_member(text)              to authenticated;
grant execute on function public.resolve_placement(uuid, text)    to authenticated;
grant execute on function public.activate_member(uuid)            to authenticated;
grant execute on function public.transfer_pins(uuid[], text)      to authenticated;
grant execute on function public.create_pin_request(int)          to authenticated;
grant execute on function public.get_downline(uuid, int)          to authenticated;
grant execute on function public.get_leg_counts(uuid)             to authenticated;

-- ADMIN — granted to `authenticated`, gated internally by is_admin()
revoke execute on function public.admin_generate_pins(int, numeric, text, date, text)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.admin_allocate_pins(uuid[], uuid, text)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.admin_block_pin(uuid)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.admin_pin_trace(uuid)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.admin_handle_pin_request(uuid, text)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.admin_activate_member(uuid, uuid)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.admin_activate_member(text, uuid)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.admin_set_member_status(uuid, text)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.admin_set_member_status(text, text)
  from public, anon, authenticated, service_role, supabase_auth_admin;

grant execute on function public.admin_generate_pins(int, numeric, text, date, text) to authenticated;
grant execute on function public.admin_allocate_pins(uuid[], uuid, text)             to authenticated;
grant execute on function public.admin_block_pin(uuid)                               to authenticated;
grant execute on function public.admin_pin_trace(uuid)                               to authenticated;
grant execute on function public.admin_handle_pin_request(uuid, text)                to authenticated;
grant execute on function public.admin_activate_member(uuid, uuid)                   to authenticated;
grant execute on function public.admin_activate_member(text, uuid)                   to authenticated;
grant execute on function public.admin_set_member_status(uuid, text)                 to authenticated;
grant execute on function public.admin_set_member_status(text, text)                 to authenticated;

-- INTERNAL — reachable only from inside another security-definer function
revoke execute on function public.register_member(uuid, text, jsonb)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.activate_member_internal(uuid, uuid)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.enforce_lookup_rate_limit()
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.assert_member_not_blocked()
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.is_in_subtree(uuid, uuid)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.sponsor_is_eligible(text, uuid)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.random_pin_code()
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.on_auth_user_created()
  from public, anon, authenticated, service_role, supabase_auth_admin;

-- The access-token hook: GoTrue only.
revoke execute on function public.auth_access_token_hook(jsonb)
  from public, anon, authenticated, service_role, supabase_auth_admin;
grant  execute on function public.auth_access_token_hook(jsonb) to supabase_auth_admin;

-- ---------------------------------------------------------------- END BLOCK A3


-- ############################################################################
-- #                                                                          #
-- #  BLOCK A4 — KYC: storage bucket and object policies                       #
-- #                                                                          #
-- #  PLACEHOLDER — filled by task 5. Append below this banner.                #
-- #                                                                          #
-- #    The private `kyc` bucket with server-side size and MIME limits, the    #
-- #    storage.objects policies keyed on the caller's own path prefix, and     #
-- #    the kyc_object_submitted trigger (design Decision 10).                  #
-- #                                                                          #
-- ############################################################################
