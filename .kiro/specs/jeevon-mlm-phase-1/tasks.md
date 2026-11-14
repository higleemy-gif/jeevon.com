# Implementation Plan: Jeevon MLM Phase 1

## Overview

Phase 1 is built and reviewed in **five sequential groups**, in this order:

| Group | Scope | Requirements |
| --- | --- | --- |
| **A** | Supabase foundation — schema, invariants, auth and roles, RLS, KYC storage | 1, 3, 4, 5, 6 |
| **B** | E-PIN module, server side — generation, allocation, transfer, requests, blocking | 7, 8, 10, 11, 13 |
| **C** | Placement resolution, activation, the end-to-end dummy-data gate, routing shell, registration | 12, 14, 15, 16, 2 |
| **D** | Genealogy tree — downline data and the tree visual | 17, 18 |
| **E** | Dashboards — member dashboard, admin console, wallet placeholder | 9, 19, 20, 21 |

**Review-pause convention.** The last task of every group is a **⛔ REVIEW CHECKPOINT**. Work stops
there. The checkpoint task names exactly what is demonstrated and how, and nothing from the next group
starts until the user has seen it and said go.

### Why some requirements sit outside their requirements-document group

Three placements differ from the requirements document's own grouping, and each is forced by a
dependency rather than chosen:

- **`activate_member` (R12) is in Group C, not B.** Activation calls `resolve_placement`, which is
  C2. The design's *Build sequencing for Group A* section already records this ("`activate_member`
  and `resolve_placement` are Group C").
- **The PIN Wallet screen (R9) and the admin E-PIN screens (R7.12, R8.6, R11.5, R13.1–13.8) are in
  Group E.** R19.9 and R20.11 delegate those views to the dashboards, and the user's sequencing
  constraint forbids any dashboard UI before the end-to-end verification passes. Group B therefore
  ships the server side of the E-PIN module only, fully tested through RPC calls.
- **Requirement 2 (routing and the application shell) is in Group C, after the verification gate.**
  Group A stays pure database work, so the first review is about data integrity rather than React.
  The shell is built at the first point where a UI actually needs it.

### The verification gate

Task 16 is a hard gate. `scripts/verify-phase-1.mjs` must run **register → allocate → activate →
confirm placement** against dummy data, with zero SKIPs and zero failures, before any task numbered
17 or higher begins. No dashboard task is sequenced before it (R16.12).

### Settled rulings built into this plan

1. **Requirement 1 is strict.** `active` requires non-null `placement_parent_id`, `leg`,
   `activated_pin` and `activated_at`; no member is its own placement parent. Tasks 2.1 and 3.2
   implement this as CHECK constraints plus triggers, and it is never relaxed.
2. **The seeded root member is permanently `inactive`** (task 3.6), and `register_member`'s sponsor
   check exempts exactly that one row (task 3.4), so the first real distributor can register.
3. **The transaction-local status-write flag is enforced in the database** (task 3.2).
   `members_immutable_columns` rejects any `status` write not accompanied by
   `set_config('jeevon.status_write', 'on', true)`, which only `register_member`, `activate_member`
   and `admin_set_member_status` set. R16.10 stays structurally true.
4. **Node engine floor.** `vitest` 5.1.0 requires `node ^22.12.0 || ^24.0.0 || >=26.0.0`, so task 1.1
   raises `engines.node` to `>=22.12.0`. The machine runs 22.20.0 and `.nvmrc` stays at `22`, so
   nothing about the Cloudflare build changes.

---

## Tasks

## Group A — Supabase Foundation

- [x] 0. Prerequisite already completed — do not redo
  - `src/lib/supabase.js` has been edited: `persistSession: true` and `autoRefreshToken: true`.
  - Without this a member is signed out on every page load and the access token is never renewed.
  - _Requirements: 2.7, 4.1_

- [x] 1. Set up the test harness and database fixtures
  - [x] 1.1 Add the pinned test dependencies and test scripts
    - Add to `devDependencies` in `package.json`, exact versions, no ranges: `vitest` 5.1.0,
      `@vitest/coverage-v8` 5.1.0, `jsdom` 29.1.1, `@testing-library/react` 16.3.3,
      `@testing-library/dom` 10.4.2, `@testing-library/user-event` 14.6.8,
      `@testing-library/jest-dom` 7.0.1, `fast-check` 4.10.2, `pg` 8.23.1, `@faker-js/faker` 10.6.0
    - Raise `engines.node` to `>=22.12.0`; leave `.nvmrc` at `22`
    - Add scripts: `test` → `vitest --run`, `test:unit` → `vitest --run --project unit --project dom`,
      `test:db` → `vitest --run --project db`. No script may start a watcher — `--run` everywhere
    - Create `vitest.config.js` defining the three projects (`unit` node, `dom` jsdom, `db` node with
      `fileParallelism: false`) and reusing the existing `vite.config.js` resolution
    - _Requirements: 1.15, 3.10_
  - [x] 1.2 Write the database test fixtures
    - `tests/fixtures/db.js` — a `pg` pool helper that **refuses to connect unless the host is
      `127.0.0.1` or `localhost`**, so the destructive fixtures can never target a deployed database
    - `tests/fixtures/reset.js` — the dependency-ordered truncate of `members`, `epins`,
      `pin_history`, `pin_requests`, `wallet_transactions`, `member_lookup_log`, `auth.users`;
      `public.products` and `public.orders` must be absent from that list
    - `tests/fixtures/sessions.js` — builders for two independent anon-key clients with distinct
      `storageKey` values, plus a service-role connection used only by the reset fixture
    - _Requirements: 1.15, 3.12, 5.2_
  - [x]* 1.3 Capture the landing-page baseline snapshot
    - `tests/dom/landing-page.test.jsx` renders `App` and snapshots the full output, asserting the
      `#products`, `#about`, `#order` and `#contact` anchors and the product-card → order-form
      selection callback
    - This is the baseline that task 17.5 later re-asserts after the `Field` extraction
    - _Requirements: 2.2_

- [ ] 2. Migration block A1 — schema, constraints and indexes
  - [x] 2.1 Write the schema block of `supabase/migrations/20261101000000_mlm_phase_1.sql`
    - Create `members`, `epins`, `pin_history`, `pin_requests`, `wallet_transactions`, `admin_users`
      and `member_lookup_log` with guarded DDL (`create table if not exists`), every column, type,
      nullability, default and CHECK from the design's Data Models section
    - Use `leg` and `intended_leg`, not `position` / `intended_position` (design Decision 9); the
      spelling must be identical in every constraint, index, trigger and function
    - Table CHECKs: `members_active_shape`, `members_inactive_shape`, `members_not_own_sponsor`,
      `members_not_own_parent`, `epins_used_shape`, `epins_unused_shape`
    - Add `members.activated_pin → epins(id)` by guarded `ALTER TABLE` after both tables exist
    - Create every index, including the partial unique `members_slot_unique` on
      (`placement_parent_id`, `leg`) filtered only on both being non-null and **not** on status,
      `members_activated_pin_unique`, and `pin_requests_one_pending_per_member`
    - The file must not reference `products` or `orders` anywhere
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.11, 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 3.8, 3.9, 3.11, 3.13, 3.14, 3.15_
  - [ ]* 2.2 Write property tests for the row-shape and uniqueness constraints
    - **Property 3: Row shape matches status** — arbitrary (status, four-nullable-columns) combos,
      oracle is a three-line predicate
    - **Property 4: One member per slot** — including rows with status `blocked` counting as occupants
    - **Property 12: E-PIN codes are unique and well-formed**
    - **Validates: Requirements 1.1, 1.2, 1.3, 1.4, 3.2, 3.6, 7.4, 7.5, 16.4**

- [ ] 3. Migration block A2 — helpers, invariant triggers, registration and seeds
  - [x] 3.1 Add the five security-definer helpers
    - `is_admin()`, `current_member_id()`, `current_member_status()`, `is_blocked()`,
      `kyc_object_count(uuid)` — all `stable security definer set search_path = ''`, every object
      schema-qualified, `execute` revoked from `public` and granted explicitly
    - These read `members` outside RLS, which is what keeps the policies in task 4.1 free of the
      42P17 self-recursion (design Decision 6)
    - _Requirements: 4.4, 5.12, 5.17_
  - [ ] 3.2 Add the `members` invariant triggers
    - `members_immutable_columns` (BEFORE UPDATE): freezes `sponsor_id`, `member_code`,
      `auth_user_id`, `email`; freezes `placement_parent_id` and `leg` once activated while
      permitting a rewrite of the identical committed value; **rejects any `status` change unless the
      transaction-local `jeevon.status_write` flag is set** (settled ruling 3). Each rejection raises
      a distinct `JV11x` code naming the column
    - `members_require_consumed_pin` (BEFORE INSERT/UPDATE): a row that is `active`, or `blocked`
      with a non-null `leg`, must reference an E-PIN whose status is `used` and whose `used_by` is
      this member — `JV124`
    - `members_no_placement_cycle` (BEFORE INSERT/UPDATE): bounded upward walk, `JV123`
    - _Requirements: 1.6, 1.7, 1.10, 1.13, 1.14, 1.15, 16.10, 20.6_
  - [x] 3.3 Add the `epins` and `pin_history` triggers
    - `epins_immutable_columns` — `pin_code` and `batch_id` frozen, `JV120`
    - `epins_status_transition_guard` — only `unused → used|blocked|expired` plus no-op rewrites;
      `used_by` and `used_at` frozen once non-null; `JV121`
    - `epins_write_history` (AFTER INSERT/UPDATE) — exactly one `pin_history` row per lifecycle
      event, action derived from the diff, `by_user = auth.uid()`. History is written by trigger and
      never by an RPC
    - `pin_history_append_only` — raises `JV122` on UPDATE and DELETE for every non-service role
    - _Requirements: 1.8, 1.9, 1.12, 7.8, 8.2, 10.4, 12.3, 13.4, 13.6_
  - [ ] 3.4 Add `register_member` and the `auth.users` trigger
    - `register_member(p_auth_user_id uuid, p_email text, p_payload jsonb)` — `security definer`,
      `execute` **revoked from `anon` and `authenticated`**: re-validate the sponsor is `active`
      (`JV100`), **exempting the single seeded root row whose `sponsor_id` is null** (settled
      ruling 2); validate `intended_leg` (`JV101`); take
      `pg_advisory_xact_lock(hashtext('jeevon.member_code'))` then `max(...)+1` for a gapless
      `JEE`+6-digit code; normalise fields; insert with `status = 'inactive'` and **no reference
      whatsoever** to `placement_parent_id`, `leg`, `activated_pin` or `activated_at`; retry the
      insert up to 5 times on `unique_violation` then `JV104`
    - `on_auth_user_created()` — AFTER INSERT ON `auth.users`, calls `register_member` inside GoTrue's
      own transaction so a failure aborts the auth-user insert and no orphan can exist; skips
      metadata carrying no `sponsor_code`
    - _Requirements: 4.2, 4.3, 4.10, 16.1, 16.2, 16.4, 16.5, 16.6, 16.9, 16.11_
  - [ ] 3.5 Add the session, rate-limit and token-hook functions
    - `session_state()` returning `member_code`, `status`, `kyc_status`, `is_admin` — must **not**
      call `assert_member_not_blocked()`, because reporting `blocked` is its purpose
    - `assert_member_not_blocked()` raising `JV004`
    - `enforce_lookup_rate_limit()` — sliding 60-second window over `member_lookup_log`, caller keyed
      on `auth.uid()` when present else the `cf-connecting-ip` / `x-forwarded-for` header from
      `request.headers`; accounts before computing any result, for misses as well as hits; `JV003`
    - `validate_sponsor(p_member_code text)` returning exactly `member_code`, `full_name`,
      `is_active` — **never `id`** — matched with `=` on the full string only
    - `auth_access_token_hook(event jsonb)` raising for a `blocked` member, granted to
      `supabase_auth_admin`
    - _Requirements: 2.9, 4.11, 5.15, 5.16, 14.5, 14.6, 15.1, 15.2, 15.3_
  - [ ] 3.6 Add the idempotent seeds
    - The administrator seed into `admin_users`, written so repeated execution leaves exactly one row
    - **The permanently-`inactive` network root**: one `members` row with null `sponsor_id`, null
      placement, null `activated_pin`, status `inactive`, guarded so a re-run is a no-op. Nothing can
      register until it exists
    - _Requirements: 4.5, 16.2, 20.13_
  - [ ]* 3.7 Write property tests for the invariant triggers
    - **Property 2: No active member without a consumed E-PIN** — all four write paths, including the
      service role and a `register_member` payload carrying `status: 'active'`
    - **Property 5: The placement graph is acyclic and every walk terminates**
    - **Property 6: Sponsor is immutable**
    - **Property 7: Placement is immutable once activated** — including that rewriting the identical
      committed value is permitted
    - **Property 15: E-PIN status transitions are monotonic** — all sixteen ordered pairs plus no-ops
    - **Property 17: Registration never places, and activation is the only activator** — fuzz the
      payload with placement, `status`, `member_code` and `auth_user_id` keys
    - **Validates: Requirements 1.1, 1.6, 1.7, 1.9, 1.10, 1.13, 1.15, 16.9, 16.10**
  - [ ] 3.8 Write the concurrent-registration test (mandatory)
    - Two `pg` connections calling `register_member` concurrently: two distinct codes, both matching
      `^JEE[0-9]{6}$`, and **consecutive** — consecutiveness is what distinguishes the advisory lock
      from an unlocked `max()+1`
    - Then the gapless case: a success, a registration that fails after the lock is taken (invalid
      sponsor), a success — the two committed codes must be consecutive
    - **Property 11: Member codes are unique, well-formed and gapless**
    - **Validates: Requirements 3.2, 16.2, 16.3, 16.5**

- [ ] 4. Migration block A3 — row-level security
  - [ ] 4.1 Enable RLS and create every policy
    - `enable row level security` on all seven new tables; no policy means no access
    - `members`: SELECT own row and SELECT for admin; UPDATE own row; no INSERT or DELETE policy
    - `epins`: SELECT own or admin; **no** INSERT, UPDATE or DELETE policy for anyone
    - `pin_history`: SELECT where `from_member`/`to_member` is the caller or the PIN is currently
      theirs, or admin; no write policy
    - `pin_requests`: SELECT own or admin; INSERT with check `member_id = current_member_id() and
      status = 'pending'`; no UPDATE or DELETE
    - `wallet_transactions`: SELECT own or admin only — no write policy for anyone, including admins
    - `admin_users`: SELECT `is_admin()` only
    - `member_lookup_log`: no policies at all
    - Every member-facing policy carries `not public.is_blocked()`, and every `auth.uid()` is written
      `(select auth.uid())` so it evaluates once per statement
    - _Requirements: 5.1, 5.2, 5.5, 5.6, 5.7, 5.8, 5.9, 5.10, 5.11, 5.12, 5.13, 5.17, 5.18_
  - [ ] 4.2 Add the table, column and execute grants
    - `revoke update on public.members from authenticated`, then `grant update` on exactly the
      nineteen member-editable columns — the privilege layer is checked **before** row policies,
      which is what makes a forbidden-column rejection identical for the caller's own row, another
      member's row and a non-existent row (design Decision 5)
    - `execute` grants per the design's four categories: public (`anon`, `authenticated`), member
      (`authenticated`), admin (`authenticated`, gated internally by `is_admin()`), internal
      (revoked from both — `register_member`, `enforce_lookup_rate_limit`)
    - _Requirements: 5.3, 5.4, 16.11_
  - [ ] 4.3 Write the RLS isolation tests (mandatory — this is the security boundary)
    - `tests/db/rls.test.js` with **two real member sessions on the anon key**; the service role
      appears nowhere in the file, and a test asserts `SUPABASE_SERVICE_ROLE_KEY` is not passed into
      any client under test
    - A reads one row from `members`; the same select filtered on B's `id`, B's `member_code` and B's
      `email` returns `[]` with `error === null`; `epins`, `pin_history`, `pin_requests` and
      `wallet_transactions` return only A's rows; a third client with no session returns `[]` from all
      six tables and an error from every INSERT
    - A's UPDATE of B's row naming only editable columns reports zero rows and no error; naming
      `status` returns `42501` byte-identically for A's own row, B's row and a random UUID
    - After an admin blocks A, A's **existing** client with the same JWT returns `[]` from all five
      member-facing tables and `JV004` from every member RPC
    - **Property 18: Data isolation**, **Property 19: Excluded operations are indistinguishable from
      absent data**, **Property 20: A Member ID lookup exposes exactly three fields on an exact match
      only** — including hostile lookup inputs (prefix, `JEE1000%`, `_EE100001`, `JEE.*`, an
      injection string, a comma list, a range, non-ASCII)
    - **Validates: Requirements 5.2, 5.4, 5.5, 5.7, 5.8, 5.12, 5.13, 5.15, 5.16, 5.17, 5.18**

- [ ] 5. Migration block A4 — KYC storage
  - [ ] 5.1 Create the `kyc` bucket, policies and the submitted trigger
    - Bucket `kyc`, private, with `file_size_limit = 5242880` and
      `allowed_mime_types = {image/jpeg,image/png,application/pdf}` set **on the bucket**, upserted so
      a re-run is a no-op
    - Path convention `{auth_user_id}/{uuid}.{ext}`, with the first segment compared against
      `(select auth.uid())::text` inside the policy and never read from a client value
    - Policies on `storage.objects` qualified with `bucket_id = 'kyc'`: INSERT (own prefix,
      `kyc_status in ('pending','submitted')`, `kyc_object_count(uid) < 10`), SELECT (own prefix or
      `is_admin()`), DELETE (own prefix and `kyc_status <> 'verified'`), and **no UPDATE policy**
    - `kyc_object_submitted` AFTER INSERT trigger flipping `pending` → `submitted`, created as
      `postgres`
    - `admin_verify_kyc(p_member_id uuid)` and `log_kyc_access(p_path text)`
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.9, 6.10, 6.11_
  - [ ]* 5.2 Write the storage isolation tests
    - Raw `fetch` against the Storage API so the browser-side checks are genuinely bypassed: upload
      into another member's prefix, a path containing `..`, a leading separator, a 6 MB file, an
      `.exe`, and an eleventh file each fail; a legitimate upload succeeds and flips `kyc_status`; an
      admin 300-second signed URL serves the object and then stops
    - **Validates: Requirements 6.2, 6.3, 6.4, 6.5, 6.9**

- [ ] 6. Build the staged verification script and prove the migration is idempotent
  - [ ] 6.1 Write `scripts/verify-phase-1.mjs` steps 0–3
    - Export `runPhase1Verification()`; add the `verify:phase1` script
    - Step 0 refuses unless the target host is local. Step 1 applies the migration twice and diffs
      the catalogue. Step 2 seeds the administrator and the root. Step 3 registers three members
      through `supabase.auth.signUp` with the **anon key** — the real GoTrue path — and asserts
      consecutive Member IDs, status `inactive` and null placement
    - Steps 4–8 must report **SKIPPED with the reason named** until tasks 8, 9 and 15 land, never
      pass vacuously. Print a numbered trace and exit non-zero on any failure
    - _Requirements: 16.12, 4.2, 16.4_
  - [ ] 6.2 Write the migration idempotency test
    - `tests/db/migration-idempotency.test.js`: apply, insert markers, snapshot
      `information_schema.columns` / `pg_constraint` / `pg_indexes` / `pg_trigger` / `pg_policies` /
      `pg_proc` hashes, apply again, assert the snapshots and the marker rows are identical
    - Snapshot `products` and `orders` separately — columns, constraints, indexes, policies and row
      counts — before and after, and assert identical
    - Run the administrator seed twice and assert `admin_users` holds exactly one row
    - **Property 30: The migration is idempotent and leaves the storefront untouched**
    - **Validates: Requirements 3.10, 3.12, 4.5**
  - [ ]* 6.3 Wrap the script in a test
    - `tests/db/e2e-phase-1.test.js` imports `runPhase1Verification()` and asserts the returned report
      contains no failures, so the demonstration and the regression test cannot diverge
    - _Requirements: 16.12_

- [ ] 7. ⛔ GROUP A REVIEW CHECKPOINT — STOP HERE
  - **Do not start Group B until the user has seen this and approved it.** Ensure all tests pass, ask
    the user if questions arise.
  - Demonstrated in a terminal session, with SQL output for each item:
    1. **Idempotency** — `supabase db reset`, the Phase 1 file applied twice, an empty catalogue diff,
       and `products` / `orders` identical before and after (task 6.2)
    2. **The invariants rejecting bad writes**, each printed with its error code — an `active` row
       with no placement, a second row into an occupied slot, two rows on one `activated_pin`, a
       `sponsor_id` update (`JV11x`), a `status` update without the flag (`JV11x`), `used → unused`
       (`JV121`), a `pin_history` update (`JV122`), a cycle (`JV123`) — and the same
       `active`-with-no-PIN attempt re-run **as the service role**, still rejected
    3. **A member cannot read another member's rows** — two real sessions on the anon key, plus the
       Decision 5 pair: zero rows and no error for an editable-column update of another member's row,
       and an identical `42501` whether the target is the caller's own row, another member's row or
       a row that does not exist (task 4.3)
    4. **Roles** — `is_admin()` true for the owner, false for both members and false with no session;
       `admin_users` returns zero rows to a member without raising
    5. **Blocking kills data access immediately** — A's existing session, same JWT, returns zero rows
       from all five member-facing tables and `JV004` from every member RPC
    6. **KYC storage with the browser bypassed** — the six rejections and the signed-URL expiry
    7. **`npm run verify:phase1` steps 0–3 green**, steps 4–8 printed as SKIPPED with reasons
  - Not demonstrable yet, and why: E-PIN generation and allocation (Group B), activation and
    placement (Group C), transfer and requests (Group B), every route and screen (Groups C–E)
  - _Requirements: 1.1–1.16, 3.1–3.15, 4.1–4.12, 5.1–5.18, 6.1–6.11_

---

## Group B — E-PIN Module (server side)

All Group B functions are appended to the same `supabase/migrations/20261101000000_mlm_phase_1.sql`,
because R3.1 requires one migration file and its DDL is guarded for re-runs. Every one begins
`if not public.is_admin() then raise ... errcode 'JV002'` or `assert_member_not_blocked()`, and none
takes the acting member as an argument.

- [ ] 8. Implement bulk E-PIN generation
  - [ ] 8.1 Write `admin_generate_pins`
    - `(p_count int, p_amount numeric default 2999, p_package text default null, p_expiry date
      default null, p_owner_code text default null)` returning `(batch_id uuid, created int)`
    - One `insert ... select from generate_series`, so all-or-nothing is free; 10-digit `pin_code`
      from a cryptographically secure source; count 1–500 else a range error; `JV230` when
      `p_owner_code` matches no member; whole-batch retry on a `pin_code` collision
    - History rows come from the `epins_write_history` trigger, not from this function
    - _Requirements: 7.1, 7.2, 7.3, 7.4, 7.5, 7.6, 7.7, 7.8, 7.9, 7.10, 7.11_
  - [ ]* 8.2 Write property tests for generation
    - **Property 12: E-PIN codes are unique and well-formed** — 500 in one batch, then across batches
    - **Property 16: Register, activate, generate and approve are all-or-nothing** — inject a failure
      mid-batch and assert no `epins` row was created
    - **Validates: Requirements 7.4, 7.5, 7.9**

- [ ] 9. Implement E-PIN allocation
  - [ ] 9.1 Write `admin_allocate_pins`
    - `(p_pin_ids uuid[] default null, p_batch_id uuid default null, p_owner_code text)` returning
      `(allocated int, owner_code text, owner_name text)`; exactly one of ids / batch must be supplied
    - A single `update ... where id = any($1) and status = 'unused'` whose affected-row count must
      equal the selection size, so nothing moves unless everything is eligible; `JV232` carries the
      ineligible ids in `DETAIL`; `JV230` for an unknown destination
    - Record the intent to notify the destination member; leave delivery unimplemented
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 8.5, 8.6, 8.7_
  - [ ]* 9.2 Write the allocation conservation property test
    - **Property 13: Only unused E-PINs move, and a move conserves everything except ownership** —
      snapshot every column and the row count before, assert `owner_member_id` is the only difference
    - **Validates: Requirements 8.3, 8.4**

- [ ] 10. Implement member-to-member transfer
  - [ ] 10.1 Write `transfer_pins` and `lookup_member`
    - `transfer_pins(p_pin_ids uuid[], p_recipient_code text)` returning
      `(transferred int, recipient_code text, recipient_name text)`; `JV230` unknown recipient,
      `JV231` self-transfer, `JV232` any PIN not owned-and-`unused` with the ineligible ids in
      `DETAIL`; the same affected-row-count equality as 9.1
    - `lookup_member(p_member_code text)` — same three-field return shape and same rate limiting as
      `validate_sponsor`, without the `active` filter, for the recipient confirmation
    - _Requirements: 10.1, 10.2, 10.3, 10.4, 10.5, 10.6, 10.7, 10.8, 10.10, 5.15, 5.16_
  - [ ]* 10.2 Write the transfer conservation property test
    - **Property 13: Only unused E-PINs move, and a move conserves everything except ownership** —
      including the failure path: no selected row changes and the reported ineligible set equals the
      actually ineligible set
    - **Validates: Requirements 10.4, 10.5, 10.6**
  - [ ] 10.3 Write the concurrent-transfer test (mandatory)
    - Two hand-interleaved `pg` connections transferring the same E-PIN: exactly one succeeds, the
      other fails, the PIN has exactly one owner, and exactly one `transferred` history row exists
    - _Requirements: 10.9_

- [ ] 11. Implement PIN requests and their handling
  - [ ] 11.1 Write `create_pin_request` and `admin_handle_pin_request`
    - `create_pin_request(p_count int)` — `JV240` outside 1–100; `unique_violation` on
      `pin_requests_one_pending_per_member` surfaces as `JV241`
    - `admin_handle_pin_request(p_request_id uuid, p_decision text)` — approve generates, allocates,
      marks `approved` and sets `handled_at` in one transaction; reject sets `rejected` and
      `handled_at` creating no E-PIN; the `... where status = 'pending'` predicate makes a double
      approval impossible and raises `JV242`
    - _Requirements: 11.1, 11.2, 11.3, 11.6, 11.7, 11.8, 11.9_
  - [ ] 11.2 Write the concurrent-request test (mandatory)
    - Two concurrent `create_pin_request` calls from one member leave exactly one `pending` row and
      the loser gets `JV241`; an admin action on a non-`pending` request changes nothing
    - **Property 28: At most one pending PIN request per member**
    - **Validates: Requirements 11.3, 11.9**

- [ ] 12. Implement administrative E-PIN blocking and the trace data path
  - [ ] 12.1 Write `admin_block_pin` and the trace query
    - `admin_block_pin(p_pin_id uuid)` — `JV250` when the PIN is not `unused`; the history row comes
      from the trigger with `by_user` set to the acting administrator
    - The server side of the trace view: `pin_history` for one PIN in chronological order, and the
      activating member's `member_code`, name, placement parent and leg when the PIN is consumed
    - _Requirements: 13.4, 13.5, 13.6, 13.7_
  - [ ]* 12.2 Write the history completeness property test
    - **Property 14: E-PIN history is complete and append-only** — every status and owner change has
      exactly one matching row; UPDATE and DELETE attempted as `anon`, `authenticated` and `postgres`
      all raise `JV122`
    - **Validates: Requirements 1.12, 7.8, 8.2, 10.4, 12.3, 13.4, 13.6**

- [ ] 13. ⛔ GROUP B REVIEW CHECKPOINT — STOP HERE
  - **Do not start Group C until the user has seen this and approved it.** Ensure all tests pass, ask
    the user if questions arise.
  - Demonstrated by RPC calls from a terminal, no UI involved:
    1. `admin_generate_pins(500)` — the batch id, 500 rows all `unused` with distinct 10-digit codes,
       and 500 `generated` history rows
    2. Generation into Admin Stock versus straight into a member's wallet, and the 1–500 range refusal
    3. `admin_allocate_pins` of a whole batch and of individual ids; then one deliberately `used` id
       in the selection, showing **nothing** moved and the ineligible ids reported
    4. `transfer_pins` between two members, then the three refusals — not owned, not `unused`, self
    5. The concurrency proofs: two transfers of one PIN (task 10.3) and two concurrent requests
       (task 11.2), each with its interleaving printed
    6. `create_pin_request` → `admin_handle_pin_request` approve, showing generate + allocate + mark
       in one transaction, and a second approval refused with `JV242`
    7. `admin_block_pin` on an `unused` PIN, and the refusal on a `used` one
    8. A full `pin_history` trace for one PIN in chronological order, and `JV122` on an attempted edit
  - Still SKIPPED in `verify:phase1`: activation and placement, which are Group C
  - _Requirements: 7.1–7.11, 8.1–8.7, 10.1–10.10, 11.1–11.9, 13.4–13.7_

---

## Group C — Placement, Activation, the Verification Gate, then the Shell

- [ ] 14. Implement placement resolution
  - [ ] 14.1 Write `resolve_placement`
    - `(p_sponsor_id uuid, p_leg text)` returning `(parent_id uuid, leg text)`; an **iterative**
      bounded loop, not a recursive CTE: from the sponsor, step into the occupant of the chosen leg
      until that leg is vacant, counting only `active` members as occupants
    - `JV300` for a leg outside {`left`,`right`}, `JV301` for a null sponsor, `JV310` beyond the
      10,000-hop diagnostic ceiling
    - _Requirements: 15.4, 15.5, 15.6, 15.7, 15.9, 15.10_
  - [ ] 14.2 Write the model-based spillover test (mandatory — the highest-value test in the suite)
    - `tests/model/spillover.js` — an independent reference `Map`-based `resolve(sponsor, leg)` that
      shares no code with the SQL
    - `fc.commands` driving `Register`, `Activate`, `Block`, `Unblock` against both, asserting the
      chosen slot equals the model's prediction after every `Activate`, and the whole parent/leg
      relation node-for-node at the end of each run; `numRuns: 100`, `maxCommands: 25`
    - `Block` / `Unblock` are in the command set because a `blocked` member occupies a slot but is not
      counted as an occupant when deciding vacancy
    - **Property 9: Spillover matches the reference model**, **Property 8: Placed members and used
      E-PINs are equinumerous** asserted after every command
    - **Validates: Requirements 1.3, 1.5, 15.4, 15.5, 15.6, 15.9, 20.8**
  - [ ]* 14.3 Write the determinism and depth tests
    - **Property 10: Spillover is deterministic** — a generated tree of up to 40 nodes compared
      against the model for every (node, leg) pair, twice
    - A timed assertion that depth 50 resolves within 2 seconds
    - **Validates: Requirements 15.7, 15.11**

- [ ] 15. Implement activation
  - [ ] 15.1 Write `activate_member`
    - `(p_pin_id uuid)` returning `(member_code, placement_parent_code, leg, activated_at)`, in this
      exact order: `assert_member_not_blocked()` → `JV004`; `JV220` if already `active`; **the
      conditional single-statement `UPDATE` on `epins`** as the first write and the serialisation
      point, with a re-read on zero rows to choose between `JV210` / `JV211` / `JV212` / `JV213`;
      `resolve_placement`; the `UPDATE members ... where id = me and status = 'inactive'` under the
      transaction-local status-write flag; re-resolve and retry up to 5 times on `members_slot_unique`
      then `JV311`
    - Locks `epins` before `members`, as every function in the system does
    - _Requirements: 12.2, 12.3, 12.4, 12.7, 12.8, 12.9, 12.10, 12.11, 15.8, 16.8, 16.10_
  - [ ] 15.2 Write the same-PIN concurrency test (mandatory — must-be-correct invariant)
    - Two `pg` connections, hand-interleaved, no sleeps: T1 holds the `epins` row lock uncommitted,
      T2 blocks, T1 commits, T2's `WHERE` is re-evaluated and matches nothing
    - Assert: `epins.status = 'used'` with `used_by` set once; exactly one `members` row references
      that `activated_pin`; T2 got `JV210` or `JV220`; exactly one `used` history row
    - Then **repeat with T1 rolling back** and assert T2 now wins — the half an implementation breaks
      by adding a pre-emptive existence check
    - **Property 1: An E-PIN is consumed exactly once**
    - **Validates: Requirements 1.4, 1.5, 12.5, 12.6**
  - [ ] 15.3 Write the same-slot concurrency test (mandatory — must-be-correct invariant)
    - Two members sharing a sponsor and an intended leg, each owning their own E-PIN; T1 writes its
      placement uncommitted, T2 resolves the same slot, blocks on the unique index, T1 commits, T2
      takes `23505` and re-resolves **inside** the RPC so neither caller ever sees a `23505`
    - Assert both end `active`, slots distinct, both inside the sponsor's chosen leg, the second under
      the first (depth-first extreme leg), exactly two E-PINs `used`; a variant drives the retry to
      exhaustion and asserts `JV311`
    - **Property 4: One member per slot**
    - **Validates: Requirements 1.3, 15.8, 15.5**
  - [ ] 15.4 Write `admin_activate_member` and `admin_set_member_status`
    - `admin_activate_member(p_member_id uuid, p_pin_id uuid default null)` — shares the exact code
      path of `activate_member` so Property 2 cannot be bypassed by the admin route; with a null
      `p_pin_id` it takes the member's oldest `unused` PIN, else the oldest in Admin Stock, allocating
      it first; `JV221` when none exists; records the acting administrator in the history row
    - `admin_set_member_status(p_member_id uuid, p_status text)` — sets the status-write flag;
      `blocked` retains placement and `activated_pin`; unblocking chooses `active` or `inactive` on
      `leg is not null`; refuses `active` without a consumed PIN
    - _Requirements: 20.6, 20.7, 20.8, 20.9, 20.10, 4.11_
  - [ ]* 15.5 Write the atomicity and audit property tests
    - **Property 16: Register, activate, generate and approve are all-or-nothing** — inject a failure
      at each step and assert zero residue, including no `pin_history` row for a failed activation
    - **Property 8: Placed members and used E-PINs are equinumerous** as a standing audit query
    - **Property 27: Block then unblock restores the prior status** with placement unchanged throughout
    - **Validates: Requirements 1.14, 12.4, 16.5, 20.8, 20.9, 20.10**

- [ ] 16. 🚦 THE VERIFICATION GATE — end-to-end dummy data, before any UI
  - [ ] 16.1 Complete `scripts/verify-phase-1.mjs` steps 4–8
    - Step 4: `admin_generate_pins(3)` then `admin_allocate_pins` one PIN into each member's wallet,
      printing the batch id and the resulting history rows
    - Step 5: `activate_member` as each member in turn, printing `member_code`, the placement parent's
      `member_code` and the leg
    - Step 6: assert the resulting shape — for an all-left run, member 2 under member 1's left leg and
      member 3 under member 2's — and that `get_downline`-equivalent depths are 0, 1, 2
    - Step 7: assert the invariants by query — used-PIN count equals placed-member count, no duplicate
      slot, no cycle, one history row per lifecycle event
    - Step 8: assert four rejections with their codes — a second activation of the consumed PIN, a
      `sponsor_id` update, a member-session `status` update, a `pin_history` update
    - Use `@faker-js/faker` for the dummy profile data only; every property input still comes from a
      `fast-check` arbitrary
    - _Requirements: 16.12, 12.2, 12.3, 15.4, 15.5_
  - [ ] 16.2 Prove the gate is green
    - `npm run verify:phase1` reports **no SKIPPED steps and no failures**, and
      `tests/db/e2e-phase-1.test.js` (task 6.3) passes against the same function
    - **No task numbered 17 or higher may begin until this passes.**
    - _Requirements: 16.12_

- [ ] 17. Build the application shell, routing and the shared form primitives
  - [x] 17.1 Write the shared library modules
    - `src/lib/errors.js` — `messageFor(error)` over a frozen map keyed on `error.code` (and
      `error.hint` for the two faces of `JV210`), never inspecting `error.message`; covers every `JV`
      code plus `42501`, `23505`, `23503`, `PGRST301` and the GoTrue cases
    - `src/lib/validate.js` — the registration field rules, one function over the whole form returning
      `{ field: message }`, mirroring `OrderForm`'s existing `validate(values)` shape
    - `src/lib/referral.js` — build and parse the `?ref=` link
    - _Requirements: 2.5, 14.9, 14.10, 14.11, 14.12, 14.13, 14.14, 19.7_
  - [ ] 17.2 Write the auth and session context
    - `src/components/AuthProvider.jsx` and `src/hooks/useAuth.js`, `src/hooks/useSessionState.js`
    - `member` and `isAdmin` come from one `rpc('session_state')` call, held in React state only and
      **never** in `localStorage`; re-read on `SIGNED_IN` / `TOKEN_REFRESHED` / `SIGNED_OUT`, on a
      30-second interval while a guarded route is mounted, on focus and `visibilitychange`, and via
      `refresh()` after any mutation that can change status
    - `phase` is `'restoring' | 'ready'`, with `restore()` raced against a 3-second timer; on timeout
      or error the provider commits to "no established session" for this page load
    - `onAuthStateChange` handlers set state only and never `await` a Supabase call, or supabase-js
      deadlocks
    - `signOut(reason)` uses `scope: 'local'`, tears down the poll and navigates to `/login` with the
      reason in location state; one `onJvError` helper routes any `JV004` from anywhere into it
    - _Requirements: 2.7, 2.9, 4.1, 4.6, 4.11, 5.17_
  - [ ] 17.3 Write the route table and the guards
    - `src/routes.jsx` with the four `React.lazy` boundaries (`auth`, `dashboard`, `admin`, `tree`)
      and one `<Suspense fallback={<SessionLoading/>}>`; `/` is **not** lazy and has no Suspense
      boundary of its own
    - `src/main.jsx` edited to wrap an unmodified `App.jsx` in `BrowserRouter` + `AuthProvider` +
      `Routes`; **no `basename`**, and **no scroll-reset effect keyed on `location.hash` or
      `location.key`** — only on `location.pathname`
    - `RequireAuth.jsx` — restoring → `SessionLoading`; no session → `<Navigate to="/login"
      state={{ from: pathname + search }} replace/>`; `blocked` → `signOut('blocked')` then the same
      navigate; session with no member row → `NotAMemberAccount`; otherwise `<Outlet/>`. It tests
      `status === 'blocked'`, **never** `status !== 'active'`, so an `inactive` member gets in
    - `RequireAdmin.jsx` nested inside `RequireAuth`, rendering a privilege panel in place with the
      session kept and **no data query issued**; admin data hooks live in the page components, below
      the guard, never in `AdminLayout`
    - `SessionLoading.jsx` and `NotFound.jsx` for the SPA-fallback catch-all
    - Install `react-router` 8.5.1 (declarative mode) at that exact version
    - _Requirements: 2.1, 2.3, 2.4, 2.6, 2.7, 2.8, 2.9_
  - [ ] 17.4 Extract the shared form primitives from `OrderForm.jsx`
    - Move, verbatim, to `src/components/form/`: `Field.jsx`, `controls.js` (`CONTROL_CLASSES`),
      `StatusRegion.jsx` (the `aria-live` success / `role="alert"` error pair), `focusFirstError.js`
      (field order now a parameter)
    - `OrderForm.jsx` gains two imports and loses two declarations; its rendered output must be
      identical. Leave `OrderForm`'s own `validate()` and `PHONE_SHAPE` exactly where they are
    - _Requirements: 2.2, 2.6, 14.17_
  - [ ] 17.5 Re-assert the landing-page regression guard
    - The task 1.3 snapshot must still match after 17.3 and 17.4: same rendered content, the four
      hash anchors still resolving by scroll within the mounted page with no reload and no unmount,
      and the WhatsApp order flow (`buildOrderMessage`, `buildWhatsAppUrl`, the optional `orders`
      insert, the same-tab redirect, the manual fallback link) unchanged
    - Assert `Header.jsx` still uses plain `<a href="#...">` anchors and was not converted to `<Link>`
    - _Requirements: 2.2_
  - [ ] 17.6 Write the bundle budget check
    - `scripts/check-bundle-budget.mjs` reads the built `dist/assets/index-*.js`, gzips it with
      `zlib.gzipSync` and fails non-zero above **108 kB gzipped** (the 83.16 kB baseline plus the
      25 kB router allowance). No new dependency; wire it into the build script
    - If it breaches, the documented contingency is to defer the router mount for `/` rather than to
      raise the ceiling
    - _Requirements: 2.1, 2.6_
  - [ ]* 17.7 Write the guard property tests
    - **Property 25: Route guards admit exactly the declared access class** — the cross product of
      every declared path against six session kinds (none, restoring, `inactive`, `active`,
      `blocked`, administrator); the `blocked` cases also assert `signOut` was called
    - **Property 26: The retained post-login path is replayed exactly once**
    - **Validates: Requirements 2.1, 2.3, 2.4, 2.7, 2.8, 2.9**

- [ ] 18. Build the public auth pages
  - [ ] 18.1 Write `src/components/auth/RegisterPage.jsx`
    - All 22 fields of R14.1, with exactly Sponsor ID, intended leg, name, mobile, email and password
      required; intended leg as Left/Right with no preselection; no E-PIN field and an explicit
      statement that registration is free
    - Sponsor validation on blur via `rpc('validate_sponsor')`, showing the name or the invalid
      message and keeping submit disabled; `?ref=JEE######` pre-fills the editable field
    - Submits through `supabase.auth.signUp({ email, password, options: { data: payload } })` — the
      payload omits the password and carries no placement, `status` or `member_code` keys
    - Built from the task 17.4 primitives with `OrderForm`'s five-step submit handler: validate whole
      form, `setErrors`, `focusFirstError`, disabled `aria-busy` submit, `aria-live` outcome panel
    - On success displays the Member ID, sponsor ID and name, chosen leg, and the pending-activation
      statement; on failure retains every entered value except the password
    - _Requirements: 14.1–14.8, 14.15, 14.16, 14.17, 2.5, 16.6, 16.7_
  - [ ] 18.2 Write `LoginPage.jsx` and `ForgotPasswordPage.jsx`
    - Login reads `location.state?.from` and navigates there once on success, else `/dashboard`;
      identical error text for unknown email and wrong password; the blocked-account message when
      arriving with that reason
    - `ForgotPasswordPage` is a single route with two steps: request by email (identical confirmation
      whether or not the address is registered), then, when `detectSessionInUrl` surfaces
      `PASSWORD_RECOVERY`, the set-new-password step on the same route — so `/reset-password` is never
      added to the route set
    - _Requirements: 2.1, 2.3, 2.9, 4.6, 4.7, 4.8_
  - [ ]* 18.3 Write the validator-agreement property test
    - **Property 24: The form validator agrees with the database constraints** — for each constrained
      field, generate a value, run `validate()` in-process and evaluate the matching CHECK in
      Postgres, and fail on disagreement in either direction
    - **Validates: Requirements 3.2, 3.3, 14.9, 14.10, 14.11, 14.12, 14.13, 14.14**

- [ ] 19. ⛔ GROUP C REVIEW CHECKPOINT — STOP HERE
  - **Do not start Group D until the user has seen this and approved it.** Ensure all tests pass, ask
    the user if questions arise.
  - Demonstrated:
    1. **`npm run verify:phase1` fully green** — register, allocate, activate, placement confirmed,
       no SKIPs. This is the user's stated must-pass-before-UI milestone
    2. The two must-be-correct concurrency proofs printed with their interleavings: same PIN twice
       (task 15.2, both the commit and the rollback variant) and same slot race (task 15.3)
    3. The model-based spillover run (task 14.2), with a deliberately seeded counterexample shown
       shrinking to a short command list
    4. In a browser: `/` unchanged with all four hash anchors scrolling within the mounted page and
       the WhatsApp flow intact; `/register` under a referral link producing a real Member ID;
       `/login` honouring the retained path; `/dashboard` reached by an `inactive` member; `/admin`
       refused in place for a non-admin with no data query issued; a reload showing the neutral
       loading state and never flashing `/login`
    5. `node scripts/check-bundle-budget.mjs` passing, with the actual gzipped size printed against
       the 108 kB ceiling
  - _Requirements: 2.1–2.9, 12.2–12.11, 14.1–14.17, 15.4–15.11, 16.1–16.12, 20.6–20.10_

---

## Group D — Genealogy Tree

- [ ] 20. Implement downline data access
  - [ ] 20.1 Write `get_downline` and `get_leg_counts`
    - `get_downline(p_root uuid default null, p_max_depth int default 20)` returning member id, code,
      name, `placement_parent_id`, leg, status and depth; a recursive CTE with a depth bound **and a
      `cycle` clause**, so a corrupted parent chain terminates instead of looping
    - `active` members only; root at depth 0; zero rows for an `inactive` caller, for no session, and
      for a root that is neither the caller nor a descendant of the caller — unless `is_admin()`
    - `get_leg_counts(p_root uuid default null)` returning two integers under the same ancestry check
    - _Requirements: 17.1–17.10, 5.14, 18.1, 18.2_
  - [ ] 20.2 Write the downline confinement property test (mandatory — security boundary)
    - **Property 21: Downline queries are confined** — arbitrary trees; exactly the `active` subtree
      with correct depths, zero rows for an outside root, zero rows for an `inactive` caller, zero
      rows with no session, and any root for an administrator
    - **Validates: Requirements 5.14, 17.1, 17.2, 17.3, 17.4, 17.5, 17.6**
  - [ ]* 20.3 Write the termination and performance tests
    - With `members_no_placement_cycle` temporarily disabled as the owner, insert a deliberate cycle
      and assert `get_downline` returns rows rather than hanging and `resolve_placement` raises `JV310`
    - A timed assertion that a 1,000-member subtree returns within 3 seconds
    - **Property 5: The placement graph is acyclic and every walk terminates**
    - **Validates: Requirements 17.8, 17.9**

- [ ] 21. Build the tree visual
  - [ ] 21.1 Write the tree canvas components
    - Install `react-d3-tree` 3.6.7 at that exact version, imported lazily so it lands in the shared
      `tree` chunk and is downloaded only when a tree tab is opened
    - `src/components/tree/TreeCanvas.jsx`, `TreeNode.jsx`, `NodeDetailPanel.jsx`: node content in
      `<foreignObject>` using the existing Tailwind `@theme` tokens — `active` nodes in `sage-600`,
      vacant slots as `muted` text on `ivory` with a dashed `sand` border; `zoomable` with
      `scaleExtent`, `collapsible` with `initialDepth`, `onNodeClick` opening the detail panel with
      Member ID, name, join date, sponsor Member ID and status
    - No new colour, font or shadow, and no CSS-in-JS runtime
    - _Requirements: 18.3, 18.4, 18.5, 18.6, 18.7, 2.6_
  - [ ] 21.2 Write `src/components/member/MemberTree.jsx`
    - `active` → the tree rooted at the member with the left/right leg counts from `get_leg_counts`;
      `inactive` → the locked state stating the tree unlocks after E-PIN activation, rendering **no**
      downline data and issuing no downline query; a load failure → an error state with a retry control
    - `reveal` is deliberately not used inside `/dashboard`
    - _Requirements: 18.1, 18.2, 18.8, 18.10, 19.11, 19.12_
  - [ ]* 21.3 Write the vacancy rendering property test
    - **Property 29: Rendered vacant slots equal computed vacancies** — including a root with no
      active downline rendering exactly two vacant slots
    - **Validates: Requirements 18.4, 18.11**
  - [ ]* 21.4 Write `src/components/admin/AdminTree.jsx` — OPTIONAL
    - Any Member ID as the root plus a search control; reuses `TreeCanvas` unchanged. Not needed for
      the core register → activate → tree flow
    - _Requirements: 18.9, 20.12_

- [ ] 22. ⛔ GROUP D REVIEW CHECKPOINT — STOP HERE
  - **Do not start Group E until the user has seen this and approved it.** Ensure all tests pass, ask
    the user if questions arise.
  - Demonstrated:
    1. `get_downline` from the verification script's three-member chain returning depths 0, 1, 2, and
       returning zero rows for another member's root, for an `inactive` caller and with no session
    2. The confinement property run (task 20.2) and the cycle-termination case
    3. In a browser as an `active` member: the tree rendered with green active nodes, vacant slots
       labelled, zoom, pan, collapse/expand, the node detail panel, and the leg counts
    4. As an `inactive` member: the locked state with **no network request for downline data**
    5. A forced failure showing the error state and the retry control
  - _Requirements: 17.1–17.10, 18.1–18.11_

---

## Group E — Dashboards and the Wallet Placeholder

- [ ] 23. Build the member dashboard
  - [ ] 23.1 Write `DashboardLayout.jsx` and `Overview.jsx`
    - The persistent nav, the error boundary, and the 30-second `session_state` poll mounted here
    - `inactive` → the pending-activation banner naming E-PIN activation as the next step;
      `active` → the active banner with the activation date; the Member ID shown in both cases,
      labelled pending while `inactive`; the sponsor's Member ID and full name
    - The referral link with a copy control and a copied confirmation
    - _Requirements: 19.1, 19.2, 19.3, 19.4, 19.7, 19.8_
  - [ ] 23.2 Write `PinWallet.jsx` and `ActivatePin.jsx`
    - Unused count and summed value; the list newest-first with code, amount, package, status and
      expiry; codes masked by default and revealed per E-PIN on request
    - Activate and Transfer offered only on `unused` E-PINs; Activate omitted entirely while the
      member is `active`; the empty state explaining how to obtain E-PINs with the Request action
    - Activation calls `rpc('activate_member')` and on success shows the placement parent's Member ID
      and leg, flips the banner to active and unlocks the tree; every `JV2xx` surfaces through
      `messageFor`
    - _Requirements: 9.1–9.9, 12.1, 12.12, 19.9_
  - [ ] 23.3 Write `TransferPins.jsx` and `PinRequests.jsx`
    - Multi-select of own `unused` E-PINs plus a recipient Member ID, with the recipient's full name
      confirmed on blur via `rpc('lookup_member')` before submission is possible; on success the
      transferred E-PINs leave the list and the count and recipient are shown
    - The request form (1–100) and the member's own request list with count, status and date
    - _Requirements: 10.1, 10.2, 10.10, 11.1, 11.4, 9.8_
  - [ ] 23.4 Write `Profile.jsx`
    - Displays every profile field and permits editing exactly the nineteen member-editable columns; a
      `42501` renders as "That field cannot be changed from your account" rather than as a crash
    - _Requirements: 19.5, 5.3, 5.4_
  - [ ]* 23.5 Write `KycUpload.jsx` — OPTIONAL
    - Client-side format, 5 MB and 10-file checks before transmitting, stating all three limits; the
      member's `kyc_status`; accepted from an `inactive` member as well as an `active` one. KYC never
      gates activation, so this is not on the core path
    - _Requirements: 6.6, 6.7, 6.8, 19.6_
  - [ ] 23.6 Write `DirectReferrals.jsx`
    - Each direct referral's Member ID, full name, join date and status; shown only while `active`,
      omitted with the leg counts while `inactive`
    - _Requirements: 19.11, 19.12, 19.13_
  - [ ]* 23.7 Write the displayed-aggregate property test
    - **Property 22: Displayed aggregates equal computed aggregates** — unused count and value, used
      count, blocked-and-expired count, leg counts, member counts, per-day and per-week joinings, each
      compared against an independent reducer over generated rows
    - **Validates: Requirements 9.1, 13.3, 17.10, 18.8, 20.13**

- [ ] 24. Build the wallet placeholder
  - [ ] 24.1 Write `WalletPlaceholder.jsx`
    - A balance that is the plain sum of the member's `wallet_transactions` amounts and nothing else;
      ₹0 when there are no rows; the date / type / amount / note table with an empty-state message; a
      visibly disabled Withdraw control labelled coming soon; a statement that earnings and payouts
      arrive in a later phase
    - No commission, BV or payout logic of any kind — Phase 1 writes no rows to this table
    - _Requirements: 21.1–21.7, 19.10_
  - [ ]* 24.2 Write the wallet balance property test
    - **Property 23: The wallet balance is a pure sum** — arbitrary transaction sets, the empty case,
      and that no other input reaches the calculation
    - **Validates: Requirements 21.1, 21.2, 21.7**

- [ ] 25. Build the admin console
  - [ ] 25.1 Write `AdminLayout.jsx`, `MemberList.jsx` and `MemberDetail.jsx`
    - Data hooks live in these page components, below `RequireAdmin`, never in the layout
    - The member list with Member ID, name, mobile, email, sponsor Member ID, status and registration
      date, filterable by each of those and by date range, combinable
    - `admin_member_detail(p_member_code)` driving the detail view: profile, KYC status, sponsor,
      placement parent and leg, subtree, and the activating E-PIN's code, batch, amount, package and
      consumption timestamp when `active`
    - _Requirements: 20.1, 20.2, 20.4, 20.5_
  - [ ] 25.2 Write `GeneratePins.jsx`, `AllocatePins.jsx` and `RequestQueue.jsx`
    - Generation form with count, amount defaulting to 2999, package, optional expiry defaulting to
      empty and optional owner Member ID, rejecting counts outside 1–500 with the range stated; on
      success the resulting batch is displayed
    - Allocation by individual E-PINs or whole batch with a destination Member ID, showing the count
      allocated and the destination Member ID and name, and reporting the ineligible set on refusal
    - The pending request queue with Member ID, name, count and date, and approve / reject actions
    - _Requirements: 7.1, 7.2, 7.11, 7.12, 8.1, 8.6, 11.5, 11.6, 11.8, 20.11_
  - [ ] 25.3 Write the member state controls
    - Manual activation calling `admin_activate_member`, surfacing `JV221` as the E-PIN-required
      message; block and unblock calling `admin_set_member_status`, with the restored status shown
    - _Requirements: 20.6, 20.7, 20.8, 20.9, 20.10_
  - [ ]* 25.4 Write `PinList.jsx` and `PinTrace.jsx` — OPTIONAL
    - The full E-PIN list with its filters, the block action, and the chronological trace naming the
      acting user or members per event plus the activating member's placement
    - _Requirements: 13.1, 13.2, 13.4, 13.5, 13.6, 13.7_
  - [ ]* 25.5 Write `AdminStats.jsx` and `admin_stats` — OPTIONAL
    - Total and per-status member counts, joinings per day and per week, root leg totals, and
      `unused` / `used` / `blocked` E-PIN counts. Must contain no commission, bonus, payout or
      withdrawal figure, because no such column exists
    - _Requirements: 20.13, 20.14, 13.3_
  - [ ]* 25.6 Write `KycReview.jsx` — OPTIONAL
    - Lists submitted documents, calls `log_kyc_access` immediately before minting a 300-second signed
      URL, and verifies through `admin_verify_kyc`
    - _Requirements: 6.5, 6.10, 20.4_
  - [ ]* 25.7 Write the CSV exports — OPTIONAL
    - Batch export (code, amount, package, status, expiry), the filtered E-PIN list, and the filtered
      member list
    - _Requirements: 7.12, 13.8, 20.3_
  - [ ]* 25.8 Write the block/unblock property test
    - **Property 27: Block then unblock restores the prior status** with `placement_parent_id`, `leg`
      and `activated_pin` asserted unchanged at all three points
    - **Validates: Requirements 20.8, 20.9, 20.10**

- [ ] 26. Final checkpoint — whole suite and the preserved storefront
  - Ensure all tests pass, ask the user if questions arise.
  - `npm run test` green across all three projects; `npm run verify:phase1` green with no SKIPs;
    `node scripts/check-bundle-budget.mjs` under 108 kB gzipped
  - 100% branch coverage held on `src/lib/validate.js`, `src/lib/errors.js` and the two guard
    components
  - The landing-page snapshot, the four hash anchors and the WhatsApp order flow unchanged; the
    `products` and `orders` tables identical to their pre-migration state
  - _Requirements: 2.2, 3.12, 3.10_

- [ ] 27. ⛔ GROUP E REVIEW CHECKPOINT — STOP HERE
  - **This is the final review.** Ensure all tests pass, ask the user if questions arise.
  - Demonstrated end to end in a browser, as a real member and as the administrator:
    1. Register under a referral link → Member ID issued, pending activation, no tree position
    2. As administrator: generate a batch, allocate one E-PIN into that member's wallet
    3. As the member: PIN Wallet showing the E-PIN with its code masked, activate it, the banner flip
       to active, and the placement parent and leg displayed
    4. The tree unlocked with the new member in place, vacant slots, and correct leg counts
    5. Transfer an E-PIN to a second member, and a PIN request approved from the admin queue
    6. The Wallet placeholder: ₹0, the empty-state table, and the disabled Withdraw control
    7. Block the member, then watch the live session lose all data access and be returned to `/login`
       with the blocked message; unblock and watch the prior status return with the placement intact
  - _Requirements: 9.1–9.9, 19.1–19.13, 20.1–20.14, 21.1–21.7_

---

## Notes

- Sub-tasks marked `*` are optional and may be skipped for a faster core path. The core flow is
  **register → allocate → activate → placement → tree**. The invariant triggers (3.2, 3.3), the RLS
  policies and grants (4.1, 4.2), the two atomic RPCs (3.4, 15.1) and every concurrency test (3.8,
  10.3, 11.2, 15.2, 15.3) and security-boundary test (4.3, 14.2, 20.2) are **never** optional.
- Group review checkpoints (7, 13, 19, 22, 27) are hard stops. Work does not continue past one
  without the user's approval.
- Task 16 is a gate: no task numbered 17 or higher begins until `verify:phase1` is green with no
  SKIPs, which is the user's "test the full flow with dummy data before UI polish" constraint.
- All Phase 1 database objects live in the single file
  `supabase/migrations/20261101000000_mlm_phase_1.sql` (R3.1), with guarded, re-runnable DDL (R3.10).
  Groups B–E append function blocks to that same file, which is why most migration tasks are
  serialised in the dependency graph below.
- Phase 2 is out of scope throughout: no commission, no BV or points, no payout or withdrawal
  processing, and no writes to `wallet_transactions`.
- `src/lib/supabase.js` is already edited (task 0). Do not re-apply it.

---

## Task Dependency Graph

```mermaid
flowchart TD
  subgraph GA["Group A — Supabase foundation"]
    T1["1. Test harness<br/>+ db fixtures"]
    T2["2. A1 schema<br/>constraints, indexes"]
    T3["3. A2 helpers, triggers<br/>register_member, seeds"]
    T4["4. A3 RLS<br/>policies + grants"]
    T5["5. A4 KYC storage"]
    T6["6. verify script 0-3<br/>+ idempotency"]
    CA(["7. ⛔ REVIEW A"])
    T1 --> T2 --> T3 --> T4 --> T5 --> T6 --> CA
  end

  subgraph GB["Group B — E-PIN module, server side"]
    T8["8. admin_generate_pins"]
    T9["9. admin_allocate_pins"]
    T10["10. transfer_pins<br/>+ concurrency"]
    T11["11. pin requests<br/>+ concurrency"]
    T12["12. block + trace data"]
    CB(["13. ⛔ REVIEW B"])
    T8 --> T9 --> T10 --> T11 --> T12 --> CB
  end

  subgraph GC["Group C — placement, activation, gate, shell"]
    T14["14. resolve_placement<br/>+ model-based test"]
    T15["15. activate_member<br/>+ 2 concurrency tests"]
    T16{{"16. 🚦 VERIFICATION GATE<br/>register → allocate →<br/>activate → placement"}}
    T17["17. router, AuthProvider,<br/>guards, form primitives,<br/>bundle budget"]
    T18["18. register / login /<br/>forgot-password"]
    CC(["19. ⛔ REVIEW C"])
    T14 --> T15 --> T16 --> T17 --> T18 --> CC
  end

  subgraph GD["Group D — genealogy tree"]
    T20["20. get_downline<br/>+ get_leg_counts"]
    T21["21. TreeCanvas<br/>+ MemberTree"]
    CD(["22. ⛔ REVIEW D"])
    T20 --> T21 --> CD
  end

  subgraph GE["Group E — dashboards"]
    T23["23. Member dashboard<br/>+ PIN Wallet UI"]
    T24["24. Wallet placeholder"]
    T25["25. Admin console"]
    T26["26. Final checkpoint<br/>suite + storefront intact"]
    CE(["27. ⛔ REVIEW E"])
    T23 --> T26
    T24 --> T26
    T25 --> T26
    T26 --> CE
  end

  CA ==> T8
  CB ==> T14
  CC ==> T20
  CD ==> T23
  CD ==> T24
  CD ==> T25

  T16 -. "no UI task may start<br/>before this is green" .-> T17
  T16 -. "gate" .-> T23
  T16 -. "gate" .-> T25
  T3 -. "register_member<br/>exercised by" .-> T6
  T8 -. "allocate step" .-> T16
  T15 -. "activate step" .-> T16
  T17 -. "router + guards<br/>required by" .-> T21
  T17 -. "router + guards<br/>required by" .-> T23

  classDef gate fill:#fde68a,stroke:#b45309,stroke-width:2px,color:#1f2937
  classDef review fill:#dcfce7,stroke:#15803d,stroke-width:2px,color:#1f2937
  class T16 gate
  class CA,CB,CC,CD,CE review
```

### Execution waves

Most migration tasks are serialised because they all edit the one Phase 1 migration file; the
parallelism that exists is among test files, which are independent.

```json
{
  "waves": [
    { "id": 0,  "tasks": ["1.1"] },
    { "id": 1,  "tasks": ["1.2", "1.3"] },
    { "id": 2,  "tasks": ["2.1"] },
    { "id": 3,  "tasks": ["2.2"] },
    { "id": 4,  "tasks": ["3.1"] },
    { "id": 5,  "tasks": ["3.2"] },
    { "id": 6,  "tasks": ["3.3"] },
    { "id": 7,  "tasks": ["3.4"] },
    { "id": 8,  "tasks": ["3.5"] },
    { "id": 9,  "tasks": ["3.6"] },
    { "id": 10, "tasks": ["3.7", "3.8"] },
    { "id": 11, "tasks": ["4.1"] },
    { "id": 12, "tasks": ["4.2"] },
    { "id": 13, "tasks": ["4.3"] },
    { "id": 14, "tasks": ["5.1"] },
    { "id": 15, "tasks": ["5.2"] },
    { "id": 16, "tasks": ["6.1"] },
    { "id": 17, "tasks": ["6.2", "6.3"] },
    { "id": 18, "tasks": ["8.1"] },
    { "id": 19, "tasks": ["9.1"] },
    { "id": 20, "tasks": ["10.1"] },
    { "id": 21, "tasks": ["11.1"] },
    { "id": 22, "tasks": ["12.1"] },
    { "id": 23, "tasks": ["8.2", "9.2", "10.2", "10.3", "11.2", "12.2"] },
    { "id": 24, "tasks": ["14.1"] },
    { "id": 25, "tasks": ["15.1"] },
    { "id": 26, "tasks": ["15.4"] },
    { "id": 27, "tasks": ["14.2", "14.3", "15.2", "15.3", "15.5"] },
    { "id": 28, "tasks": ["16.1"] },
    { "id": 29, "tasks": ["16.2"] },
    { "id": 30, "tasks": ["17.1"] },
    { "id": 31, "tasks": ["17.2"] },
    { "id": 32, "tasks": ["17.4"] },
    { "id": 33, "tasks": ["17.3"] },
    { "id": 34, "tasks": ["17.5", "17.6", "17.7"] },
    { "id": 35, "tasks": ["18.1", "18.2"] },
    { "id": 36, "tasks": ["18.3"] },
    { "id": 37, "tasks": ["20.1"] },
    { "id": 38, "tasks": ["20.2", "20.3"] },
    { "id": 39, "tasks": ["21.1"] },
    { "id": 40, "tasks": ["21.2", "21.4"] },
    { "id": 41, "tasks": ["21.3"] },
    { "id": 42, "tasks": ["23.1", "24.1", "25.1"] },
    { "id": 43, "tasks": ["23.2", "23.4", "25.2"] },
    { "id": 44, "tasks": ["23.3", "23.6", "25.3"] },
    { "id": 45, "tasks": ["23.5", "25.4", "25.5", "25.6", "25.7"] },
    { "id": 46, "tasks": ["23.7", "24.2", "25.8"] }
  ]
}
```
