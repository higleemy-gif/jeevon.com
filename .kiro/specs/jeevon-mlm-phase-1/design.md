# Design Document

## Overview

Phase 1 turns the existing Jeevon marketing single-page app into a two-audience application: the
unchanged public storefront, plus a member network with registration, E-PIN activation, a binary
placement tree, a member dashboard and an admin console. It takes joinings only — no commission, no
BV, no payout.

### What shapes this design

Four facts about the existing deployment constrain almost every decision below.

**There is no application server.** The site is a static Vite bundle served by a Cloudflare Worker in
assets-only mode (`wrangler.jsonc` has an `assets` block and no server entry point). The only
credential the browser can hold is the Supabase anon key. Therefore every privileged operation has to
be a `SECURITY DEFINER` Postgres function reachable through PostgREST with the anon key, and every
invariant has to be enforced inside Postgres. This design introduces **no Edge Function and no
service-role credential anywhere in the Phase 1 runtime**; the one remaining service-role use is a
human operator running a seed statement in Supabase Studio (see [Decision 12](#decision-12-where-privileged-logic-runs)).

**Supabase is currently local-only.** `.env.example` points at `http://127.0.0.1:54321`. Nothing in
Phase 1 works on the deployed site until a publicly reachable HTTPS Supabase exists. The required
production changes are listed in [Deployment changes](#deployment-changes-required-before-phase-1-can-run-in-production)
and are a precondition for Group A sign-off, not an afterthought.

**The marketing page must not change.** `src/App.jsx` renders one scrolling page with hash anchors
and a product-card → order-form selection callback. Requirement 2.2 freezes its rendered content and
behaviour. This design mounts a router *above* it and leaves the page itself byte-identical.

**The design system already exists.** `src/index.css` holds every colour, font, shadow and the
`container-page` / `reveal` utilities in a Tailwind v4 `@theme` block. `src/components/OrderForm.jsx`
already establishes the form pattern (a `Field` wrapper, a shared `CONTROL_CLASSES` string, a
`validate(values)` map, `focusFirstError`, an `aria-live` status region, disabled/busy submit). Every
new page reuses both. No new palette, no new font, no new form idiom, no CSS-in-JS runtime.

### The two invariants that drive the architecture

1. **Placement happens at activation, never at registration.** Registration writes a lead;
   activation writes a tree position. Enforced by CHECK constraints on row shape, by making
   `register_member` structurally incapable of writing placement columns, and by an immutability
   trigger.
2. **An E-PIN is consumed exactly once, including under concurrent requests.** Enforced by a
   single-statement conditional `UPDATE` that doubles as the serialisation point, backed by two unique
   indexes and a status-transition trigger.

Everything else is ordinary CRUD with careful row-level security.

---

## Decision log

Each item below is one of the open questions carried forward from the requirements' *Design
Considerations*, or a conflict found while refining them. Rationale and trade-off, then the decision.

### Decision 1: Single-use PIN concurrency

**Chosen: a conditional single-statement `UPDATE`, taken as the first write of the activation
transaction, under the default READ COMMITTED isolation level.**

```sql
update public.epins
   set status = 'used', used_by = p_member_id, used_at = now()
 where id = p_pin_id
   and status = 'unused'
   and owner_member_id = p_member_id
   and (expiry_date is null or expiry_date >= current_date);
if not found then
  -- re-read the row to decide which specific error to raise
  raise exception using errcode = 'JV210', message = '...';
end if;
```

Why this is correct for two simultaneous requests. Under READ COMMITTED, when transaction B tries to
update a row that transaction A has already updated and not yet committed, B blocks on A's row lock.
When A commits, B does not proceed blindly: Postgres re-evaluates B's `WHERE` clause against the
*new* committed version of the row (the EvalPlanQual recheck). The row now has `status = 'used'`, so
B's qualifier no longer matches, B updates zero rows, `FOUND` is false, and B raises. Exactly one
winner, no retry loop, no explicit lock, no isolation-level change. If A rolls back instead, B
re-evaluates against the original row, matches, and wins — which is also correct.

**Rejected alternatives.**

- `SELECT ... FOR UPDATE` then check then update. Identical correctness (the lock acquisition does
  the same re-check), but three statements instead of one, a wider window to get wrong, and no extra
  guarantee. The one thing it buys — reading the row's state to produce a precise error message — we
  get anyway by re-reading *after* a failed update, when nothing is at stake.
- Relying only on the unique index on `members.activated_pin`. It does stop two members recording the
  same PIN, but it does not stop `epins.status` from being written twice, it surfaces as a bare
  SQLSTATE 23505 that the UI cannot distinguish from other unique violations, and it leaves the
  "which one won" question to the index rather than to our own statement. Kept as a **backstop**, not
  as the mechanism.

**Supporting guards** (defence in depth, each independently sufficient to prevent the bad state):
partial unique index `members_activated_pin_unique`; trigger
`epins_status_transition_guard` permitting only `unused → {used, blocked, expired}` and freezing
`used_by` / `used_at` once non-null; trigger `members_require_consumed_pin` re-checking that the
referenced PIN really is `used` by this member.

**Lock ordering.** Every function that touches both tables locks `epins` before `members`. Stated
once here and followed everywhere, so no two transactions can deadlock by approaching the pair from
opposite ends.

### Decision 2: Auth user and member row atomicity

**Chosen: a trigger on `auth.users` that runs `public.register_member(...)` inside GoTrue's own insert
transaction. No compensating delete, because no orphan can exist.**

Supabase Auth user creation is not a Postgres transaction *we* control, but it *is* a Postgres
transaction. GoTrue inserts into `auth.users`; an `AFTER INSERT` trigger on that table runs in the
same transaction. If the trigger raises, the insert aborts and **no auth user is created**. That makes
Requirement 4.2's all-or-nothing unit a single real transaction, and makes Requirement 4.10's
orphan-deletion obligation vacuous: there is never an orphan to delete.

Flow:

1. The browser calls `rpc('validate_sponsor', ...)` to pre-validate the sponsor and show its name
   (Requirement 14.5). This is a convenience, not the authority.
2. The browser calls `supabase.auth.signUp({ email, password, options: { data: payload } })` with the
   anon key. `payload` is the registration form, minus the password.
3. `on_auth_user_created` (AFTER INSERT ON `auth.users`, `SECURITY DEFINER`, owner `postgres`) reads
   `new.raw_user_meta_data`, calls `public.register_member(new.id, new.email, payload)`, which
   re-validates the sponsor, allocates the Member ID, normalises the fields and inserts the `members`
   row with `status = 'inactive'`.
4. Any failure — invalid sponsor, bad PAN format, Member ID allocation failure — raises, and GoTrue's
   insert rolls back with it.

**Where the privileged credential lives: nowhere.** `signUp` is an anon-key operation by design.
`register_member` is `SECURITY DEFINER` owned by `postgres`, and `EXECUTE` is **revoked from `anon`
and `authenticated`** — it is callable only by the trigger owner and by the operator in SQL tests.
A client therefore cannot create a `members` row without going through GoTrue, and cannot forge
`status`, `sponsor_id`, `placement_parent_id` or `member_code`, because `register_member` ignores
those keys in the payload entirely.

**Trade-offs accepted.**

- *Error-message fidelity.* GoTrue wraps a database exception from this trigger as a generic
  "Database error saving new user" 500 rather than passing our message through. Mitigation: the two
  failures a real user can actually hit are pre-checked client-side before `signUp` — invalid sponsor
  (via `validate_sponsor`) and duplicate email (GoTrue itself returns a proper 422 before the insert).
  Field-format failures are already blocked by the form's `validate()`. Anything that still reaches
  the trigger is a bug or a tampered client, and a generic error is the right outcome for both. The
  UI maps the GoTrue 500 to "We could not complete your registration. Please check your details and
  try again." and logs the raw error.
- *Client-supplied metadata.* The payload is client-controlled. Every field in it is the registrant's
  own profile data, every field is CHECK-constrained in the table, and the three fields that carry
  authority (`sponsor_id`, `status`, placement) are derived server-side, not read from the payload.
- *Rejected: a compensating delete inside the RPC.* Deleting an auth user needs the GoTrue admin API
  and a service-role key. A static site cannot hold one, so this option forces an Edge Function into
  the critical path of the single most important flow in the system, to solve a problem the trigger
  approach does not have. Rejected.
- *Rejected: members row first, auth user second.* Leaves a window in which a member row exists with
  no login, and no way to clean it up without a server. Strictly worse.

### Decision 3: Member ID generation

**Chosen: a transaction-scoped advisory lock plus `max()` over committed rows, with a bounded
insert-retry as a backstop.**

```sql
perform pg_advisory_xact_lock(hashtext('jeevon.member_code'));
select coalesce(max(substring(member_code from 4)::int), 100000) + 1
  into v_next from public.members;
-- v_code := 'JEE' || lpad(v_next::text, 6, '0')
```

Requirement 16.5 says a failed registration must not consume a Member ID that a later registration
cannot reuse. That is a **gapless** requirement, and it is the reason a sequence loses here: `nextval`
is deliberately non-transactional, so a rolled-back registration burns its number permanently. The
requirement and the mechanism genuinely conflict, so rather than hide it:

| Mechanism | Unique under concurrency | Gapless on rollback | Throughput | Verdict |
| --- | --- | --- | --- | --- |
| `create sequence` + `nextval` | yes | **no** — gaps are by design | very high | violates R16.5 |
| Advisory xact lock + `max()+1` | yes | yes | one registration at a time, lock held for the ~1 ms of the insert | **chosen** |
| Unlocked `max()+1` + retry on 23505 | yes | yes | high, but retries churn under contention | backstop only |

The advisory lock serialises registrations. At Jeevon's realistic volume (tens to hundreds of
joinings a day) the lock is uncontended; even at 100 registrations/second it would hold. `max()` is an
index-only scan on `members_member_code_key`, so it does not get slower as the network grows. The
insert is still wrapped in an exception handler that retries up to 5 times on `unique_violation`, so
a direct SQL insert that bypasses the lock cannot produce a duplicate.

**Two consequences recorded deliberately.**

- *Capacity ceiling.* `JEE` + exactly 6 digits starting at `JEE100001` gives 899,999 member codes.
  Not a Phase 1 concern; noted so it is a known number rather than a surprise.
- *If volume ever outgrows the lock*, the switch is to a sequence, and that switch means accepting
  gaps — i.e. renegotiating R16.5. Flagged here so the trade-off is visible at that point.

### Decision 4: Spillover traversal

**Chosen: an iterative loop in plpgsql, not a recursive CTE.**

Depth-first extreme-leg placement (R15.5) is a walk, not a search: from the sponsor, repeatedly step
into the occupant of the chosen leg until that leg is vacant. Each step is a single index lookup on
`members_slot_unique (placement_parent_id, leg)`.

```sql
v_node := p_sponsor_id;
for i in 1..c_max_hops loop
  select id into v_child from public.members
   where placement_parent_id = v_node and leg = p_leg and status = 'active';
  if not found then return (v_node, p_leg); end if;
  v_node := v_child;
end loop;
raise exception using errcode = 'JV310';  -- placement_depth_exceeded
```

A recursive CTE would express the same walk but hides the bound, returns a set we then have to reduce
to its last row, and is harder to reason about when the tree is being mutated concurrently. The loop
makes the bound and the exit condition explicit.

**Termination guarantee.** Three facts combine: the partial unique index means each (node, leg) pair
has **at most one** active child, so the walk never branches; the `members_no_placement_cycle` trigger
means the walk can never revisit a node; and the loop counter caps it absolutely. The walk therefore
visits a strictly descending chain of distinct nodes and stops at the first vacancy or at
`c_max_hops`.

**The unbounded-depth risk is real and is named.** Depth-first extreme-leg placement under one sponsor
and one leg builds a *linear chain*, so leg depth grows with the number of joiners — after 5,000
left-leg joinings under one sponsor, the 5,001st resolution walks 5,000 hops. Each hop is a
single-row index lookup (microseconds), so R15.11's "depth 50 within 2 seconds" has four orders of
magnitude of headroom, and even a 10,000-hop walk completes in the low hundreds of milliseconds.
`c_max_hops` is set to **10,000**, which is a diagnostic ceiling rather than a business limit: hitting
it means either a tree deeper than any real Jeevon network or a bug, and `JV310` says so rather than
letting a request hang. If a leg ever approaches that depth, the fix is a stored depth column or a
closure table, which is additive and does not reshape anything — noted under
[Phase 2 readiness](#phase-2-readiness), not built now.

### Decision 5: The R5.4 / R5.18 conflict

R5.18 says a policy-excluded read returns zero rows without error. R5.4 says an update naming a
forbidden column errors and names the column. For `UPDATE members SET status='active' WHERE id = <some
other member>` the two criteria point in opposite directions, and whichever wins must not reveal
whether that other row exists.

**Chosen: column eligibility is enforced by column-level `GRANT`s, which Postgres checks *before* row
policies. The error therefore does not depend on rows at all.**

The prompt's guess was row visibility first, then column eligibility. Postgres does it the other way
round, and that is the better answer: `GRANT` decides whether the role may touch the operation and
column at all, and only if that passes does RLS decide which rows
([PostgreSQL docs, 5.10](https://www.postgresql.org/docs/19/ddl-rowsecurity.html);
[Supabase column-level privileges](https://github.com/supabase/supabase/blob/master/apps/docs/content/guides/database/postgres/column-level-security.mdx)).
Because the privilege check is evaluated against the statement's target column list and not against
any row, the outcome is identical whether the target row is the caller's own, another member's, or a
UUID that matches nothing.

```sql
revoke update on public.members from authenticated;
grant  update (full_name, father_name, mother_name, gender, dob, marital_status, mobile,
               address, city, state, pincode, pan, occupation, bank_name, bank_account,
               bank_ifsc, nominee_name, nominee_relation, nominee_dob)
  on public.members to authenticated;
```

Resulting observable behaviour:

| Statement from a member session | Outcome |
| --- | --- |
| UPDATE own row, allowed columns only | succeeds |
| UPDATE own row, includes a forbidden column | SQLSTATE **42501**, whole statement rejected, zero rows changed |
| UPDATE another member's existing row, includes a forbidden column | SQLSTATE **42501**, identical error |
| UPDATE a non-existent row, includes a forbidden column | SQLSTATE **42501**, identical error |
| UPDATE another member's row, allowed columns only | **0 rows affected, no error** (R5.18) |
| UPDATE a non-existent row, allowed columns only | 0 rows affected, no error — identical to the line above |

The last two lines are what matters: with no forbidden column named, a member cannot tell another
member's row apart from a row that does not exist. With a forbidden column named, the rejection
happens before rows are considered, so it leaks nothing either. The conflict dissolves because the two
criteria turn out to govern disjoint situations — R5.4 is about the column list, R5.18 is about rows.

Two supporting points. Postgres's own message text for a column privilege denial is its own (and for
some statement shapes names the relation rather than the column), so the UI maps **SQLSTATE 42501 on
`members`** to "That field cannot be changed from your account" rather than parsing message text. And
`members_immutable_columns` (a BEFORE UPDATE trigger) independently re-rejects changes to
`sponsor_id`, `placement_parent_id`, `leg`, `status`, `activated_pin`, `member_code` and `email` with
a column-naming `JV1xx` error, covering write paths where column grants do not apply, such as a future
`SECURITY DEFINER` function that forgets to restrict itself.

### Decision 6: The R5.17 recursion risk

Denying all reads for a `blocked` member requires knowing the caller's `members.status`, but a policy
*on* `members` that subqueries `members` re-enters its own policy and Postgres aborts with SQLSTATE
42P17, "infinite recursion detected in policy".

**Chosen: three `SECURITY DEFINER` helpers, siblings of `is_admin()`, that read `members` outside RLS.**

```sql
create or replace function public.current_member_id() returns uuid
  language sql stable security definer set search_path = '' as $$
  select m.id from public.members m where m.auth_user_id = (select auth.uid())
$$;

create or replace function public.current_member_status() returns text
  language sql stable security definer set search_path = '' as $$
  select m.status from public.members m where m.auth_user_id = (select auth.uid())
$$;

create or replace function public.is_blocked() returns boolean
  language sql stable security definer set search_path = '' as $$
  select coalesce(public.current_member_status() = 'blocked', false)
$$;
```

A `SECURITY DEFINER` function owned by the table owner does not apply the caller's policies to its own
queries, so there is no recursion. All three are `STABLE`, so Postgres evaluates each once per
statement rather than once per row; all three set an empty `search_path` and schema-qualify everything,
so a caller cannot shadow `public` with a temp table; `EXECUTE` is revoked from `public` and granted to
`anon, authenticated`. `current_member_id()` also removes the `auth_user_id → id` subquery from every
other table's policies, which is why `epins`, `pin_history`, `pin_requests` and
`wallet_transactions` policies are one-liners.

Every policy in the system is then `using (not public.is_blocked() and <ownership test>)`, which
satisfies R5.17 for sessions established before the block as well, because the check reads live table
state and not a JWT claim.

### Decision 7: Member ID lookup rate limiting

**Chosen: a sliding-window counter table written inside the lookup RPC, with the caller identified
from `request.headers` when there is no session.**

Rejected first: a Cloudflare rule **cannot** see these requests. The browser calls Supabase directly;
the only traffic through Cloudflare is the static bundle. Rejected second: an Edge Function would work
but adds a deploy artifact and a second runtime for one counter.

Inside a PostgREST-invoked function, `inet_client_addr()` returns the connection pooler's address, not
the visitor's — so it is useless here. PostgREST does forward the HTTP headers as a GUC, which gives
the real client address:

```sql
v_caller := coalesce(
  'uid:' || (select auth.uid())::text,
  'ip:'  || split_part(
              coalesce(current_setting('request.headers', true)::json ->> 'cf-connecting-ip',
                       current_setting('request.headers', true)::json ->> 'x-forwarded-for',
                       'unknown'), ',', 1));
```

`member_lookup_log(caller_key text, at timestamptz)` gets one row per lookup; the window test is
`count(*) where caller_key = v_caller and at > now() - interval '60 seconds'`, which is a true sliding
window and so matches R5.16's "within any 60-second window" exactly — a tumbling window would allow 60
lookups across a boundary. Rows older than 5 minutes are deleted opportunistically (`when random() <
0.02`), so no `pg_cron` dependency is introduced; a cron job is an optional operational upgrade.

Accounting happens **before** the lookup result is computed and happens for misses as well as hits, so
a rejected caller learns nothing. The table is a seventh table beyond the six Requirement 3.1
enumerates; it is additive, carries no member data, and exists solely because R5.16 cannot be
satisfied in RLS. Recorded here as a deliberate addition.

Honest limit: this is abuse friction, not a security boundary. An attacker with many IPs can still
enumerate. The actual boundary is that the function returns only `member_code`, `full_name` and an
`is_active` flag no matter who calls it (R5.15).

### Decision 8: Live session revocation on block

R4.11 bounds revocation at 60 seconds. Revoking refresh tokens does not expire an access token that
has already been issued, and we have no service-role key to call the GoTrue admin API with. Three
layers, which together meet the bound without one:

1. **Data access dies immediately (0 s).** Every RLS policy includes `not public.is_blocked()` and
   every RPC starts with `assert_member_not_blocked()`. A blocked member's live session, holding a
   perfectly valid JWT, reads zero rows from every table and gets `JV004 account_blocked` from every
   function. This is the layer that actually protects the data, and it has no latency at all.
2. **The session is killed at the UI (≤ 30 s).** The dashboard shell calls `rpc('session_state')`
   every 30 seconds and on window focus, and any `JV004` from any call triggers the same handler:
   `supabase.auth.signOut({ scope: 'local' })`, then redirect to `/login` with the blocked message
   (R2.9).
3. **Refresh is refused.** A Supabase **custom access token hook** — a Postgres function,
   `public.auth_access_token_hook(event jsonb)`, configured in the dashboard — raises for a member
   whose status is `blocked`, so the next token refresh fails and the session cannot be renewed. No
   Edge Function, no service-role key.

The residual gap is stated plainly: an already-issued access token stays cryptographically valid until
it expires, and nothing short of a service-role admin call changes that. It conveys no data, which is
why the 60-second bound is met in substance. If the owner wants cryptographic expiry too, the knob is
the project's JWT expiry — lowering it from 3600 s to 60 s achieves it at the cost of a token refresh
every minute for every signed-in member. Not recommended by default.

### Decision 9: The `position` reserved word

**Chosen: rename `position` → `leg` and `intended_position` → `intended_leg`.**

R3.14's wording ("WHERE the placement leg column retains the name `position` …") anticipates the
rename, and `leg` is already the requirements' own business vocabulary — the glossary defines *Leg*,
*Slot* is a (parent, leg) pair, and the spillover rule is described in terms of legs throughout. The
cost of keeping `position` is a standing discipline requirement to double-quote one identifier in
every DDL statement, constraint, index, trigger and function for the lifetime of the project, where a
single omission is a parse-time surprise in a context like `position(x in y)`. The cost of renaming is
one translation table, written once:

| Requirements / original SQL | This design, and the shipped schema |
| --- | --- |
| `members.position` | `members.leg` |
| `members.intended_position` | `members.intended_leg` |
| `resolve_placement(...) → position` | `resolve_placement(...) → leg` |

Every acceptance criterion that names `position` or `intended_position` applies verbatim to `leg` and
`intended_leg`. The identifier `leg` is used consistently in this document, in the DDL, in RPC
arguments (`p_leg`), in RPC return shapes and in the JSON the frontend consumes, so there is exactly
one spelling per concept everywhere below.

### Decision 10: KYC storage

**Bucket.** One private bucket, `kyc`, created with server-side limits set *on the bucket* so they
hold regardless of what the browser does (R6.2):

```sql
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('kyc', 'kyc', false, 5242880, array['image/jpeg','image/png','application/pdf'])
on conflict (id) do update
  set public = false, file_size_limit = 5242880,
      allowed_mime_types = array['image/jpeg','image/png','application/pdf'];
```

**Path convention.** `{auth_user_id}/{uuid}.{ext}`. The first segment is read from the session inside
the policy — `(storage.foldername(name))[1] = (select auth.uid())::text` — never from a client-supplied
value, which is what makes path traversal a non-issue: a name containing `..`, a leading `/` or an
encoded separator either fails that equality or lands inside the member's own prefix. No normalisation
logic to get wrong.

**The 10-file cap** is the one limit that cannot live in bucket config, and a policy on
`storage.objects` that counts `storage.objects` would recurse exactly as in Decision 6. So it uses a
`SECURITY DEFINER` counter: `public.kyc_object_count(p_uid uuid) returns int`, called from the INSERT
policy's `WITH CHECK`.

**Policies** (all on `storage.objects`, all qualified with `bucket_id = 'kyc'`):

| Operation | Policy |
| --- | --- |
| INSERT | own prefix, caller's `kyc_status in ('pending','submitted')`, `kyc_object_count(uid) < 10` |
| SELECT | own prefix, or `public.is_admin()` |
| DELETE | own prefix and `kyc_status <> 'verified'` |
| UPDATE | none — no policy, so no overwrites; a replacement is delete + insert |

Format and size are enforced twice: by the bucket config (authoritative, server-side) and by the
upload component (so the user gets a message before a 5 MB upload fails). `kyc_status <> 'verified'`
in the INSERT and DELETE policies is what implements R6.3's lock after verification.

**R6.9 (`pending` → `submitted` on first successful write)** is an `AFTER INSERT` trigger on
`storage.objects` filtered to `bucket_id = 'kyc'`, so the transition cannot be skipped by a client that
uploads and then closes the tab. Caveat recorded: `storage.objects` is owned by
`supabase_storage_admin`, so the trigger must be created as `postgres` in the migration; if a hosted
project refuses that, the fallback is an `rpc('mark_kyc_submitted')` call after upload, which is
client-dependent and therefore second choice.

**Admin review** uses `createSignedUrl(path, 300)` — 300 seconds exactly (R6.5). Signing requires the
admin SELECT policy above; nothing else grants it.

**Two questions left open for the owner**, both raised by Requirement 6 and both deliberately not
decided here because they are policy, not engineering:

- *Retention.* Proposal to confirm: keep objects 24 months after `verified`, and 90 days after a member
  leaves the network, then delete. Needs the owner's sign-off before it is implemented; Phase 1 ships
  no deletion job.
- *Access logging.* Phase 1 ships `rpc('log_kyc_access', p_path)`, which the admin console calls
  immediately before minting a signed URL, writing `(admin_uid, path, now())`. This is honest about its
  own weakness: it is client-initiated, so it records what the console did, not what a service-role
  holder could do out of band. Tamper-proof logging requires minting the URL server-side, which means
  an Edge Function holding the service-role key — deferred, and the only Edge Function this design
  would ever recommend.

### Decision 11: Router and tree library

**Router: `react-router` 8.5.1, declarative mode, with lazy route modules.**

Bundle cost is the deciding factor, because the landing page serves people who will never sign in.
`wouter` 3.13.0 (~2.5 kB gz) was the serious alternative and would cover what we need — six routes,
two nested areas, and guards that are just components. React Router wins on two grounds that matter
more than ~15 kB: nested layout routes with `<Outlet/>` map exactly onto the dashboard and admin shells
(each has a persistent nav, a session poll and an error boundary), and it is what any future
contributor already knows. Declarative mode (`<BrowserRouter><Routes>`) is chosen over
`createBrowserRouter` deliberately: we have no loaders, actions or fetchers — data comes from Supabase
client hooks — so the data-router's machinery would be dead weight in the initial chunk.

Mitigation of the remaining cost is structural: **everything except the landing page is lazy.**
`/register`, `/login`, `/forgot-password`, `/dashboard/*` and `/admin/*` are `React.lazy` modules, so a
marketing visitor downloads the router core and the landing page and nothing else. `react-d3-tree` is
lazy *within* the dashboard chunk, so even a signed-in member downloads it only when they open the tree
tab. A build-time budget check lands with the routing task: **the initial chunk must not grow by more
than 25 kB gzipped**. If it does, the documented contingency is to defer the router mount — render the
landing page directly from `main.jsx` when `location.pathname === '/'` and lazy-import the whole router
shell otherwise — which costs marketing visitors zero router bytes at the price of a full page load on
the first navigation away from `/`. Not done pre-emptively; it is the fallback if the budget fails.

**Tree: `react-d3-tree` 3.6.7.**

| Requirement | `react-d3-tree` 3.6.7 | `react-organizational-chart` 2.2.1 |
| --- | --- | --- |
| Zoom and pan (R18.7) | built in (`d3-zoom`), with `zoomable`, `scaleExtent` | none — would be hand-rolled |
| Vacant slot nodes (R18.4) | `renderCustomNodeElement` renders arbitrary SVG per node | nodes are arbitrary JSX, so also fine |
| Click → detail panel (R18.5) | `onNodeClick` with the node datum | `onClick` on our own node JSX |
| Collapse / expand (R18.6) | built in (`collapsible`, `initialDepth`) | hand-rolled |
| Styling | SVG + our Tailwind token classes | pulls `@emotion/css`, a CSS-in-JS runtime |
| Weight | 124 kB unpacked; deps are `d3-zoom`, `d3-shape`, `d3-hierarchy`, `d3-selection` | 494 kB unpacked plus `@emotion/css` |

`react-organizational-chart` loses on the two requirements it has no answer for (zoom/pan, collapse)
and on dragging a second styling runtime into a project whose entire design system is a Tailwind
`@theme` block. `react-d3-tree` 3.6.7 declares `react: 16.x || 17.x || 18.x || 19.x`, so React 19.3.1
is supported. Its one real cost is that nodes are SVG, so node content is `<foreignObject>` + our own
markup — which is fine, and is also what gives us full control over the vacant-slot node.

### Decision 12: Where privileged logic runs

**The boundary: everything is a `SECURITY DEFINER` Postgres function called with the anon key. There
is no Edge Function and no service-role credential in the Phase 1 runtime.**

Three categories, and the rule that assigns a function to one:

| Category | Grant | Rule |
| --- | --- | --- |
| Public | `anon, authenticated` | Needed before sign-in. Returns only data R5.15 permits, and is rate-limited. |
| Member | `authenticated` | Derives the acting member from `current_member_id()` and never takes a member id as an argument. |
| Admin | `authenticated`, gated internally | First statement is `if not public.is_admin() then raise JV002`. The grant is to `authenticated` because PostgREST has no other role to call with; the gate, not the grant, is the control. |
| Internal | none (revoked from both) | `register_member`. Reachable only from the `auth.users` trigger and from SQL tests. |

Why no service role is needed for anything: PIN generation, allocation, blocking, request approval,
manual activation, member blocking and KYC verification are all *ordinary table writes* that only need
to bypass RLS, which is precisely what `SECURITY DEFINER` does. The two operations that genuinely need
GoTrue admin privileges — deleting an auth user and revoking a session — are designed out by
Decision 2 and Decision 8 respectively.

The one service-role use left is a human action, not runtime code: seeding the first row in
`admin_users` (R4.5), run once by the owner in the Supabase Studio SQL editor. That is safe because the
credential never leaves Supabase's own authenticated dashboard session and is never present in the
bundle, in `.env`, in CI or in Cloudflare.

Every function, with signature, security context and the invariants it owns, is catalogued in
[Server-side functions](#server-side-functions).

### Conflicts found in the requirements, and how they are resolved

| # | Conflict | Resolution |
| --- | --- | --- |
| 1 | **R15.1 / R15.3 vs R5.15.** R15 says `validate_sponsor` returns the sponsor's *id* and name; R5.15 says a Member ID lookup exposes only `member_code`, `full_name` and an active flag and "no other column, including `id`". | R5.15 wins at the API boundary. `validate_sponsor` returns `(member_code, full_name, is_active)` and never the UUID. The browser does not need it: `register_member` re-resolves the sponsor from `member_code` server-side, which is also the only trustworthy place to do it. R15.1's "id" is satisfied internally. |
| 2 | **R16.5 vs any sequence.** Gapless Member IDs and a Postgres sequence are mutually exclusive. | Advisory lock + `max()+1` (Decision 3). The conflict is with the *sequence*, not with the requirement, so the requirement stands and the mechanism changes. |
| 3 | **R5.4 vs R5.18.** Error-on-forbidden-column vs silence-on-invisible-row. | They govern disjoint situations once column `GRANT`s do the column check (Decision 5). Behaviour table included there. |
| 4 | **R4.2 / R4.10.** All-or-nothing auth+member creation, plus deleting the orphaned auth user on failure. | The trigger design (Decision 2) makes orphans impossible, so R4.2 is satisfied strictly and R4.10 is satisfied vacuously. Recorded because "we did not implement the delete" should be a visible decision, not an omission. |
| 5 | **R2.1 "exactly these routes" vs the password-reset landing page.** A reset email must land somewhere that can set a new password, and `/reset-password` is not in the permitted list. | The recovery link points at `/forgot-password`. With `detectSessionInUrl: true` the page sees the recovery token, Supabase emits `PASSWORD_RECOVERY`, and the page renders its second step — set a new password — on the same route. Route list stays exact. |
| 6 | **R2.2 "no change to rendered content" vs discoverability.** Nothing on the landing page links to `/register` or `/login`, so the member area is reachable only by referral link or direct URL. | Phase 1 changes nothing on the landing page. Adding a "Member login" link to `Header.jsx` is a one-line, deliberate, separately-approved change; flagged for the owner rather than smuggled in. |

---

## Architecture

### Layers

```mermaid
flowchart TB
  subgraph browser["Browser"]
    landing["Landing page<br/>initial chunk, unchanged"]
    authpages["/register /login /forgot-password<br/>lazy chunk"]
    dash["/dashboard/*<br/>lazy chunk"]
    admin["/admin/*<br/>lazy chunk"]
    tree["react-d3-tree<br/>lazy, inside dashboard"]
    client["supabase-js 2.118.0<br/>anon key, persistSession ON"]
    landing --> client
    authpages --> client
    dash --> client
    admin --> client
    dash --> tree
    admin --> tree
  end

  subgraph cf["Cloudflare Worker — assets only"]
    assets["dist/ static bundle<br/>SPA fallback to index.html"]
  end

  subgraph supabase["Supabase — public HTTPS"]
    gotrue["Auth / GoTrue<br/>email + password"]
    rest["PostgREST<br/>tables + RPC"]
    storage["Storage<br/>bucket: kyc, private"]
  end

  subgraph pg["Postgres"]
    rls["Row-Level Security policies<br/>+ column GRANTs"]
    fns["SECURITY DEFINER functions<br/>register / activate / resolve / transfer / admin"]
    tables["members · epins · pin_history<br/>pin_requests · wallet_transactions<br/>admin_users · member_lookup_log<br/>products · orders — untouched"]
    trig["Triggers<br/>invariants · history · auth.users hook"]
  end

  browser -->|"HTML, JS, CSS"| cf
  assets -.->|"served to"| browser
  client -->|"signUp / signIn / recover"| gotrue
  client -->|"select / insert / rpc"| rest
  client -->|"upload / signed URL"| storage
  gotrue -->|"insert auth.users<br/>same transaction"| trig
  rest --> rls
  rest --> fns
  storage --> rls
  rls --> tables
  fns --> tables
  trig --> tables
```

Two things to read off this diagram. The browser talks to Supabase **directly** — Cloudflare is only a
file server, which is why Decision 7 cannot use a gateway rule. And every arrow into `tables` passes
through either `rls` or `fns` or `trig`, which is what makes "enforced in the database, not in the UI"
(R1.15) a structural property rather than a promise.

### Member lifecycle

```mermaid
stateDiagram-v2
  [*] --> inactive : "auth.signUp -> register_member<br/>member_code issued, sponsor + intended_leg set<br/>NO placement"

  inactive --> active : "activate_member<br/>consumes one unused E-PIN,<br/>writes placement_parent_id + leg"
  inactive --> blocked : "admin_set_member_status"

  active --> blocked : "admin_set_member_status<br/>placement and activated_pin retained"

  blocked --> active : "admin_set_member_status<br/>when a placement is held"
  blocked --> inactive : "admin_set_member_status<br/>when no placement is held"

  note right of inactive
    placement_parent_id = NULL
    leg = NULL
    activated_pin = NULL
    tree locked, no downline
  end note

  note right of active
    placement_parent_id, leg,
    activated_pin, activated_at
    all NOT NULL  (R1.1)
    placement immutable from here
  end note
```

There is no transition out of `active` that clears a placement, and no transition into `active` that
does not consume a PIN. `activate_member` is the only writer of `status = 'active'` (R16.10).

### Register → allocate → activate → placement

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser
  participant G as GoTrue
  participant R as PostgREST
  participant P as Postgres
  participant A as Admin console

  Note over B,P: 1. Registration — free, no placement
  B->>R: rpc validate_sponsor JEE100001
  R->>P: rate-limit check, then lookup
  P-->>B: member_code, full_name, is_active
  B->>G: signUp email, password, metadata payload
  G->>P: BEGIN; insert auth.users
  P->>P: trigger on_auth_user_created
  P->>P: register_member — advisory lock, member_code,<br/>re-validate sponsor, insert members status=inactive
  alt any check fails
    P-->>G: raise
    G-->>B: error — no auth user, no members row
  else all checks pass
    P-->>G: COMMIT
    G-->>B: session + JEE100002, pending activation
  end

  Note over A,P: 2. Allocation — admin puts a PIN in the wallet
  A->>R: rpc admin_generate_pins count, amount, owner_code
  R->>P: is_admin gate, insert epins, trigger writes pin_history generated + allocated
  P-->>A: batch_id, created count

  Note over B,P: 3. Activation — placement happens here
  B->>R: rpc activate_member pin_id
  R->>P: BEGIN
  P->>P: assert not blocked, status = inactive
  P->>P: UPDATE epins SET status=used WHERE id=$1 AND status=unused<br/>AND owner=me AND not expired   <-- serialisation point
  alt zero rows updated
    P-->>B: JV210 pin_already_used / JV211 expired / JV212 not_owned
  else one row updated
    P->>P: resolve_placement sponsor, intended_leg<br/>walk the chosen leg to the first vacancy
    P->>P: UPDATE members SET placement_parent_id, leg,<br/>status=active, activated_pin, activated_at<br/>WHERE id=me AND status=inactive
    alt unique_violation on the slot index
      P->>P: re-resolve and retry, up to 5 attempts
    end
    P->>P: triggers — require_consumed_pin, pin_history used
    P-->>B: COMMIT — member_code, parent member_code, leg, activated_at
  end
  Note over B: tree unlocks, banner flips to active
```

Step 3 is where both headline invariants live: the PIN is claimed *before* any placement work, so a
loser never reaches the tree; and placement is written in the same transaction that consumed the PIN,
so neither can exist without the other.

---

## Data Models

Conventions follow the existing `supabase/migrations/20261020000000_init.sql`: guarded DDL
(`create table if not exists`, `create index if not exists`, `drop policy if exists` before
`create policy`), explanatory comment blocks, and re-runnability (R3.10). All Phase 1 objects land in
**one** new migration file, `supabase/migrations/20261101000000_mlm_phase_1.sql`. The existing
`products` and `orders` tables, their policies and their rows are not referenced by it at all, which is
how R3.12 is satisfied — by omission rather than by care.

Every `id` is `uuid primary key default gen_random_uuid()`; every `created_at` is `timestamptz not null
default now()` (R3.1). `pgcrypto` is already enabled by the existing migration.

### `members`

| Column | Type | Null | Default | Notes / invariant |
| --- | --- | --- | --- | --- |
| `id` | uuid | no | `gen_random_uuid()` | PK |
| `member_code` | text | no | — | UNIQUE; CHECK `~ '^JEE[0-9]{6}$'` (R3.2, P13) |
| `auth_user_id` | uuid | no | — | UNIQUE; FK → `auth.users(id)` ON DELETE RESTRICT (R4.3) |
| `full_name` | text | no | — | CHECK `length(btrim(full_name)) >= 2` |
| `father_name`, `mother_name`, `occupation`, `address`, `city`, `state`, `bank_name`, `bank_account`, `nominee_name`, `nominee_relation` | text | yes | — | optional profile |
| `gender` | text | yes | — | CHECK in (`male`,`female`,`other`) |
| `dob`, `nominee_dob` | date | yes | — | `dob` CHECK `dob <= current_date - interval '18 years'` (R14.14) |
| `marital_status` | text | yes | — | CHECK in (`single`,`married`,`other`) |
| `mobile` | text | no | — | CHECK `~ '^[0-9]{7,15}$'` (R3.3); normalised to digits by `register_member` |
| `email` | text | no | — | UNIQUE (R3.3) |
| `pincode` | text | yes | — | CHECK null or `~ '^[0-9]{6}$'` (R14.13) |
| `pan` | text | yes | — | CHECK null or `~ '^[A-Z]{5}[0-9]{4}[A-Z]$'` (R14.12) |
| `bank_ifsc` | text | yes | — | CHECK null or `~ '^[A-Z]{4}0[A-Z0-9]{6}$'` |
| `sponsor_id` | uuid | yes | — | FK → `members(id)` ON DELETE RESTRICT; immutable (R1.6) |
| `intended_leg` | text | yes | — | CHECK in (`left`,`right`) — was `intended_position` |
| `placement_parent_id` | uuid | yes | — | FK → `members(id)` ON DELETE RESTRICT; immutable once activated |
| `leg` | text | yes | — | CHECK in (`left`,`right`) — was `position` |
| `status` | text | no | `'inactive'` | CHECK in (`inactive`,`active`,`blocked`) (R3.4) |
| `activated_pin` | uuid | yes | — | FK → `epins(id)` added by ALTER (R3.9); partial UNIQUE (R1.4) |
| `activated_at` | timestamptz | yes | — | set only by `activate_member` |
| `kyc_status` | text | no | `'pending'` | CHECK in (`pending`,`submitted`,`verified`) (R6.10) |
| `created_at` | timestamptz | no | `now()` | |

Table-level CHECK constraints (single-row invariants, R3.13):

| Constraint | Expression | Enforces |
| --- | --- | --- |
| `members_active_shape` | `status <> 'active' or (placement_parent_id is not null and leg is not null and activated_pin is not null and activated_at is not null)` | R1.1, P3 |
| `members_inactive_shape` | `status <> 'inactive' or (placement_parent_id is null and leg is null and activated_pin is null)` | R1.2, P8 |
| `members_not_own_sponsor` | `sponsor_id is null or sponsor_id <> id` | R1.11 |
| `members_not_own_parent` | `placement_parent_id is null or placement_parent_id <> id` | R1.10 (self case) |

### `epins`

| Column | Type | Null | Default | Notes / invariant |
| --- | --- | --- | --- | --- |
| `id` | uuid | no | `gen_random_uuid()` | PK |
| `pin_code` | text | no | — | UNIQUE; CHECK `~ '^[0-9]{10}$'` (R3.6, P14); immutable (R1.8) |
| `package` | text | yes | — | free text per batch |
| `amount` | numeric(10,2) | no | `2999.00` | CHECK `> 0` (R3.6) |
| `status` | text | no | `'unused'` | CHECK in (`unused`,`used`,`blocked`,`expired`) (R3.6) |
| `owner_member_id` | uuid | yes | — | FK → `members(id)` RESTRICT; NULL = Admin Stock |
| `used_by` | uuid | yes | — | FK → `members(id)` RESTRICT; frozen once non-null (R1.9) |
| `generated_by` | uuid | yes | — | FK → `auth.users(id)` ON DELETE SET NULL |
| `batch_id` | uuid | no | — | immutable (R1.8) |
| `expiry_date` | date | yes | — | NULL = never expires (R3.6) |
| `created_at` | timestamptz | no | `now()` | |
| `used_at` | timestamptz | yes | — | frozen once non-null (R1.9) |

| Constraint | Expression | Enforces |
| --- | --- | --- |
| `epins_used_shape` | `status <> 'used' or (used_by is not null and used_at is not null)` | P1 |
| `epins_unused_shape` | `status = 'used' or (used_by is null and used_at is null)` | a blocked or expired PIN can never carry a consumer |

### `pin_history` — append-only

| Column | Type | Null | Notes |
| --- | --- | --- | --- |
| `id` | uuid | no | PK |
| `pin_id` | uuid | no | FK → `epins(id)` ON DELETE RESTRICT (R3.7) |
| `action` | text | no | CHECK in (`generated`,`allocated`,`transferred`,`used`,`blocked`,`expired`) (R3.7) |
| `from_member`, `to_member` | uuid | yes | FK → `members(id)` |
| `by_user` | uuid | yes | FK → `auth.users(id)` ON DELETE SET NULL |
| `note` | text | yes | |
| `created_at` | timestamptz | no | ordering key for the trace view (R13.6) |

Rows are written **by trigger, never by an RPC** — see `epins_write_history` below. That is what makes
Property 17 ("every status change has a history row") a database guarantee instead of a convention each
function has to remember.

### `pin_requests`

`id` uuid PK · `member_id` uuid NOT NULL FK → `members(id)` · `count` int NOT NULL CHECK
`between 1 and 100` (R3.8) · `status` text NOT NULL default `'pending'` CHECK in
(`pending`,`approved`,`rejected`) · `created_at` timestamptz NOT NULL default `now()` · `handled_at`
timestamptz NULL · `handled_by` uuid NULL FK → `auth.users(id)`.

One partial unique index enforces R11.3 structurally rather than by a read-then-write race:

```sql
create unique index if not exists pin_requests_one_pending_per_member
  on public.pin_requests (member_id) where status = 'pending';
```

### `wallet_transactions` — read-only in Phase 1

`id` uuid PK · `member_id` uuid NOT NULL FK → `members(id)` · `type` text NOT NULL CHECK in
(`credit`,`debit`) (R3.15) · `amount` numeric(12,2) NOT NULL CHECK `<> 0` (R3.15) · `note` text NULL ·
`created_at` timestamptz NOT NULL default `now()`. Phase 1 writes no rows and grants no write path.

### `admin_users`

`auth_user_id` uuid PRIMARY KEY FK → `auth.users(id)` ON DELETE CASCADE · `created_at` timestamptz NOT
NULL default `now()`. Seeded idempotently (R4.5):

```sql
insert into public.admin_users (auth_user_id)
select id from auth.users where email = 'owner@jeevon.example'
on conflict (auth_user_id) do nothing;
```

### `member_lookup_log` — rate-limit ledger (addition, Decision 7)

`caller_key` text NOT NULL · `at` timestamptz NOT NULL default `now()`, with
`create index on member_lookup_log (caller_key, at desc)`. No member data, no RLS policies at all (so
no role can read it directly), written only by the lookup functions.

### Indexes

```sql
-- R3.11 lookup / filter / recursion paths
create index if not exists members_sponsor_idx              on public.members (sponsor_id);
create index if not exists members_status_idx               on public.members (status);
create index if not exists members_placement_parent_idx     on public.members (placement_parent_id);
create index if not exists members_auth_user_idx            on public.members (auth_user_id);
create index if not exists epins_owner_idx                  on public.epins (owner_member_id);
create index if not exists epins_status_idx                 on public.epins (status);
create index if not exists epins_batch_idx                  on public.epins (batch_id);
create index if not exists pin_history_pin_idx              on public.pin_history (pin_id, created_at);
create index if not exists pin_requests_member_idx          on public.pin_requests (member_id);
create index if not exists wallet_transactions_member_idx   on public.wallet_transactions (member_id);
-- member_code and pin_code are already indexed by their UNIQUE constraints

-- R1.3 / P4 — one member per (parent, leg), counting blocked members as occupying
create unique index if not exists members_slot_unique
  on public.members (placement_parent_id, leg)
  where placement_parent_id is not null and leg is not null;

-- R1.4 / P1 — one member per consumed PIN
create unique index if not exists members_activated_pin_unique
  on public.members (activated_pin) where activated_pin is not null;
```

`members_slot_unique` is the single most important object in the schema. It is deliberately **not**
filtered on `status`: a `blocked` member keeps their slot (R1.3, R20.8), and it is the index — not any
application check — that makes two concurrent activations unable to land in the same slot, because a
unique index is the only thing in Postgres that can refuse a *predicate* conflict under READ COMMITTED.

### Deferred foreign key (R3.9)

`members` is created before `epins`, so the `activated_pin` reference is added afterwards, guarded so a
re-run is silent:

```sql
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'members_activated_pin_fkey') then
    alter table public.members
      add constraint members_activated_pin_fkey
      foreign key (activated_pin) references public.epins (id) on delete restrict;
  end if;
end $$;
```

### Triggers

| Trigger | Table / timing | Guards |
| --- | --- | --- |
| `on_auth_user_created` | `auth.users` AFTER INSERT | Calls `register_member`; makes auth user + member row one transaction (R4.2, Decision 2) |
| `members_immutable_columns` | `members` BEFORE UPDATE | `sponsor_id` never changes (R1.6); `placement_parent_id` / `leg` never change once activated, where activated means `activated_pin is not null or (status in ('active','blocked') and leg is not null)` (R1.7); writing the same committed value is permitted; also freezes `member_code`, `auth_user_id`, `email` |
| `members_require_consumed_pin` | `members` BEFORE INSERT/UPDATE | A row that is `active`, or `blocked` with a placement, must reference a PIN whose status is `used` and whose `used_by` is this member (R1.13, R1.5, P2) — the cross-table half of R1.1 that a CHECK cannot express |
| `members_no_placement_cycle` | `members` BEFORE INSERT/UPDATE | Walks `placement_parent_id` upward, bounded, rejecting any path that returns to `NEW.id` (R1.10, P5) |
| `epins_immutable_columns` | `epins` BEFORE UPDATE | `pin_code` and `batch_id` never change (R1.8) |
| `epins_status_transition_guard` | `epins` BEFORE UPDATE | Only `unused → used/blocked/expired`, plus no-op rewrites of the same value; `used_by` and `used_at` frozen once non-null (R1.9, P22) |
| `epins_write_history` | `epins` AFTER INSERT/UPDATE | Writes exactly one `pin_history` row per lifecycle event, deriving the action from the diff: insert → `generated` (plus `allocated` when `owner_member_id` is already set); `owner` NULL→X → `allocated`; X→Y → `transferred`; status → `used` / `blocked` / `expired`. `by_user = auth.uid()`, `from_member = old.owner_member_id`, `to_member = new.owner_member_id` (R7.8, R8.2, R10.4, R12.3, R13.4, P17) |
| `pin_history_append_only` | `pin_history` BEFORE UPDATE/DELETE | Raises for every caller except the service role (R1.12, P17) |
| `kyc_object_submitted` | `storage.objects` AFTER INSERT | `bucket_id = 'kyc'` and owner's `kyc_status = 'pending'` → set `submitted` (R6.9) |

Scope note for R1.15, stated honestly: CHECK constraints and these triggers apply to **every** role,
including `service_role` and direct `psql`, because neither bypasses them. The one way to evade them is
for a superuser to set `session_replication_role = replica` or to `alter table ... disable trigger`,
which is an operational prohibition rather than something the database can prevent. It is written down
here so it is a known rule, not an unexamined assumption.

---

## Correctness Properties

*A property is a characteristic or behaviour that should hold true across all valid executions of a
system — essentially, a formal statement about what the system should do. Properties serve as the
bridge between human-readable specifications and machine-verifiable correctness guarantees.*

This feature suits property-based testing, because the core of Phase 1 is not UI: it is a placement
resolver, a set of row-shape invariants, a validation layer and an access-control matrix. All four are
defined over large input spaces (arbitrary trees, arbitrary row shapes, arbitrary query shapes,
arbitrary strings), and all four have reference models simple enough to implement independently —
which is what makes model-based testing of the spillover rule possible. The parts of Phase 1 that are
*not* suitable for PBT (copy, field inventories, defaults, performance bounds, the migration apply,
configuration switches) are classified as unit, snapshot, integration or smoke tests in the
[Testing strategy](#testing-strategy) instead.

The properties below are the consolidated result of the acceptance-criteria prework. Redundant
candidates were merged: facets of one universal rule stated by several criteria became one property,
and criteria that only differ by being stated under concurrency became one property whose test
includes the concurrent case.

### Property 1: An E-PIN is consumed exactly once

*For any* E-PIN and *any* sequence of activation attempts against it, including attempts issued
concurrently, at most one `members` row ever references that E-PIN through `activated_pin`, and if the
E-PIN's status is `used` then exactly one such row exists, `used_by` equals that row's `id`, and
`used_at` is non-null.

**Validates: Requirements 1.4, 1.5, 12.5, 12.6**

### Property 2: No active member without a consumed E-PIN

*For any* reachable database state and *any* write path that produced it, including an administrator's
manual activation, every `members` row whose status is `active`, and every row whose status is
`blocked` with a non-null `leg`, references an `activated_pin` whose E-PIN has status `used` and
`used_by` equal to that row's `id`.

**Validates: Requirements 1.1, 1.13, 20.6**

### Property 3: Row shape matches status

*For any* attempted insert or update of a `members` row, the operation succeeds only if the row's shape
matches its status: `active` implies `placement_parent_id`, `leg`, `activated_pin` and `activated_at`
are all non-null, and `inactive` implies `placement_parent_id`, `leg` and `activated_pin` are all null.

**Validates: Requirements 1.1, 1.2, 16.4**

### Property 4: One member per slot

*For any* set of placement writes, including two committed concurrently, no two `members` rows hold the
same (`placement_parent_id`, `leg`) pair, counting rows of every status so that a slot held by a
`blocked` member is occupied.

**Validates: Requirements 1.3, 15.8**

### Property 5: The placement graph is acyclic and every walk terminates

*For any* sequence of placement writes, following `placement_parent_id` from any member reaches a root
in finitely many steps and no member is its own ancestor or its own sponsor; and *for any* tree state,
including a deliberately corrupted cyclic one, `resolve_placement` and `get_downline` both return
within their bounds rather than looping.

**Validates: Requirements 1.10, 1.11, 17.8**

### Property 6: Sponsor is immutable

*For any* member and *any* new value, an update of `sponsor_id` after the registration transaction has
committed is rejected and the committed value is unchanged.

**Validates: Requirements 1.6, 5.4**

### Property 7: Placement is immutable once activated

*For any* member that has been activated — meaning `activated_pin` is non-null, or status is `active`
or `blocked` with a non-null `leg` — and *any* new value, an update of `placement_parent_id` or `leg`
is rejected, while an update writing the committed value unchanged is permitted.

**Validates: Requirements 1.7, 5.4**

### Property 8: Placed members and used E-PINs are equinumerous

*For any* reachable database state, the number of `members` rows with a non-null `activated_pin` equals
the number of `epins` rows with status `used`.

**Validates: Requirements 1.5, 20.8**

### Property 9: Spillover matches the reference model

*For any* binary tree of members, *any* sponsor in it and *any* leg in {`left`, `right`}, the slot
returned by `resolve_placement` equals the slot computed by an independent reference implementation of
depth-first extreme-leg descent: the returned parent is the sponsor or a descendant of the sponsor
reached by taking only the chosen leg at every level, the returned slot is vacant, and only `active`
members count as occupants.

**Validates: Requirements 15.4, 15.5, 15.6, 15.9**

### Property 10: Spillover is deterministic

*For any* tree, sponsor and leg, two consecutive calls to `resolve_placement` with no intervening
change to the set of active placements return the same parent and the same leg.

**Validates: Requirements 15.7**

### Property 11: Member codes are unique, well-formed and gapless

*For any* sequence of registration attempts, including attempts issued concurrently and attempts that
fail, every committed `member_code` matches `JEE` followed by exactly six digits, all committed codes
are distinct, and the committed codes form a strictly increasing run with no gaps starting at
`JEE100001`.

**Validates: Requirements 3.2, 16.2, 16.3, 16.5**

### Property 12: E-PIN codes are unique and well-formed

*For any* sequence of generation requests, every `pin_code` matches exactly ten digits and no two
`epins` rows share a code.

**Validates: Requirements 7.4, 7.5**

### Property 13: Only unused E-PINs move, and a move conserves everything except ownership

*For any* allocation or transfer request over *any* selection of E-PINs, the request succeeds only if
every selected E-PIN has status `unused` and, for a transfer, is owned by the requester; on success the
only column that changes on any selected row is `owner_member_id`, and the total number of `epins`
rows, and each row's `status`, `amount`, `package`, `batch_id`, `pin_code` and `expiry_date`, are
unchanged; on failure no selected row changes at all and the reported ineligible set equals the
actually ineligible set.

**Validates: Requirements 8.3, 8.4, 10.4, 10.5, 10.6**

### Property 14: E-PIN history is complete and append-only

*For any* sequence of E-PIN lifecycle events, every change of `epins.status` and every change of
`epins.owner_member_id` has exactly one corresponding `pin_history` row with the matching action, and
no `pin_history` row is ever updated or deleted by any non-service role.

**Validates: Requirements 1.12, 7.8, 8.2, 10.4, 12.3, 13.4, 13.6**

### Property 15: E-PIN status transitions are monotonic

*For any* E-PIN and *any* attempted status change, the change is permitted only along `unused → used`,
`unused → blocked` or `unused → expired`, or as a no-op rewrite of the current value; and `used_by` and
`used_at` never change once non-null.

**Validates: Requirements 1.9**

### Property 16: Register, activate, generate and approve are all-or-nothing

*For any* failing registration, no auth user and no `members` row exists for that email address. *For
any* failing activation, the member's status, placement, `activated_pin` and `activated_at`, and the
E-PIN's status, `used_by` and `used_at`, are all unchanged and no `pin_history` row was written for the
attempt. *For any* failing generation or request approval, no `epins` row was created and the request's
status is unchanged.

**Validates: Requirements 1.14, 4.2, 7.9, 11.7, 12.4, 16.5**

### Property 17: Registration never places, and activation is the only activator

*For any* registration payload, including one that attempts to supply placement or status values, the
resulting `members` row has null `placement_parent_id`, null `leg` and status `inactive`; and *for any*
write path other than `activate_member` — direct update, member update, admin update, registration
payload — an attempt to set a row's status to `active` fails.

**Validates: Requirements 16.9, 16.10**

### Property 18: Data isolation

*For any* two distinct members A and B, and *for any* query shape — any filter, ordering, join, row
limit or RPC argument — a request issued with A's session returns no `members`, `epins`, `pin_history`,
`pin_requests` or `wallet_transactions` row belonging to B; a request carrying only the anon key with
no session returns no row from any of those tables; and *while* A's status is `blocked`, a request
issued with A's session, including a session established before the block, returns no row from any of
them.

**Validates: Requirements 5.2, 5.5, 5.7, 5.8, 5.13, 5.17, 18.2**

### Property 19: Excluded operations are indistinguishable from absent data

*For any* SELECT, UPDATE or DELETE excluded by a policy, the response is zero rows and no error, so for
*any* pair consisting of an existing row the caller cannot see and a row identifier that matches
nothing, the two responses are identical; and *for any* update naming a column outside the
member-editable list, the response is a privilege error that is identical whether the target row is the
caller's own, another member's, or non-existent, with no partial write.

**Validates: Requirements 5.4, 5.18**

### Property 20: A Member ID lookup exposes exactly three fields on an exact match only

*For any* lookup input — an exact code, a prefix, a substring, a SQL wildcard, a regular-expression
metacharacter, a range or a comma-separated list — the lookup returns at most one record, returns a
record only when the input is the complete exact `member_code` of an existing member, and the returned
record contains exactly `member_code`, `full_name` and an active flag and no other column, including
`id`.

**Validates: Requirements 5.15, 15.3**

### Property 21: Downline queries are confined

*For any* tree and *any* caller, `get_downline` returns exactly the `active` members of the subtree
rooted at the caller or at a descendant of the caller, with the root at depth 0 and each child's depth
one greater than its parent's; it returns no rows for a root outside the caller's own subtree, no rows
for an `inactive` caller and no rows without a session; and an administrator's call returns the subtree
for any root.

**Validates: Requirements 5.14, 17.1, 17.2, 17.3, 17.4, 17.5, 17.6**

### Property 22: Displayed aggregates equal computed aggregates

*For any* set of E-PINs, members and transactions, every figure the interface displays — unused count
and unused total value, used count, blocked-and-expired count, left-leg and right-leg active counts,
total and per-status member counts, and per-day and per-week joining counts — equals the figure
computed directly from the stored rows.

**Validates: Requirements 9.1, 13.3, 17.10, 18.8, 20.13**

### Property 23: The wallet balance is a pure sum

*For any* set of a member's `wallet_transactions` rows, the displayed balance equals the sum of their
`amount` values, is the zero-rupee rendering when the set is empty, and is derived from no other input.

**Validates: Requirements 21.1, 21.2, 21.7**

### Property 24: The form validator agrees with the database constraints

*For any* generated value of mobile number, email address, PAN, pincode, date of birth, member code or
password, the registration form's `validate()` accepts the value if and only if the corresponding
database CHECK constraint accepts it — so no value can pass the browser and be rejected by Postgres, or
be rejected by the browser while Postgres would have accepted it.

**Validates: Requirements 3.2, 3.3, 14.9, 14.10, 14.11, 14.12, 14.13, 14.14**

### Property 25: Route guards admit exactly the declared access class

*For any* path in the declared route set and *any* session kind — none, restoring, inactive member,
active member, blocked member, administrator — the guard outcome matches the access class the path was
declared with: public paths render, member paths render for any non-blocked member including an
`inactive` one, admin paths render only when `is_admin()` is true, a restoring session renders only the
neutral loading state, and a blocked session renders no guarded content and is signed out.

**Validates: Requirements 2.1, 2.4, 2.7, 2.8, 2.9**

### Property 26: The retained post-login path is replayed exactly once

*For any* guarded path with *any* query string, an unauthenticated request redirects to `/login`,
the next successful sign-in navigates to exactly that path and query string, and a subsequent sign-in
does not navigate there again.

**Validates: Requirements 2.3**

### Property 27: Block then unblock restores the prior status

*For any* member, blocking then unblocking returns the member to the status they held before the block
and leaves `placement_parent_id`, `leg` and `activated_pin` unchanged throughout.

**Validates: Requirements 20.8, 20.9, 20.10**

### Property 28: At most one pending PIN request per member

*For any* sequence of PIN request submissions by a member, including two submitted concurrently, at
most one of that member's `pin_requests` rows has status `pending` at any time, and an administrator
action on a request whose status is no longer `pending` changes nothing.

**Validates: Requirements 11.3, 11.9**

### Property 29: Rendered vacant slots equal computed vacancies

*For any* tree, the set of nodes the tree view renders as vacant equals the set of (active member, leg)
pairs that no active member occupies, so a root with no active downline renders exactly two vacant
slots.

**Validates: Requirements 18.4, 18.11**

### Property 30: The migration is idempotent and leaves the storefront untouched

*For any* number of applications of the Phase 1 migration to the same database, the resulting set of
tables, columns, types, nullability, defaults, CHECK constraints, foreign keys, indexes, triggers and
policies is identical, every row written between applications is unchanged, and the `products` and
`orders` tables' columns, constraints, indexes, policies and row counts are identical to their
pre-migration state. The administrator seed has the same idempotence.

**Validates: Requirements 3.10, 3.12, 4.5**

### Mapping to the requirements' property list

The requirements document enumerates 23 properties of its own. Every one is carried into the list
above; the design list is longer because the prework surfaced rules the requirements state only as
acceptance criteria.

| Requirements property | Design property |
| --- | --- |
| 1 A PIN is never consumed twice | 1 |
| 2 No active member without a consumed PIN | 2 |
| 3 Every active member has exactly one placement | 3 |
| 4 No two members share a slot | 4 |
| 5 The tree is acyclic | 5 |
| 6 Sponsor is immutable | 6 |
| 7 Placement is immutable | 7 |
| 8 Inactive members hold no placement | 3 |
| 9 Active member count equals used PIN count | 8 |
| 10 Spillover is deterministic | 10 |
| 11 Spillover stays inside the sponsor's subtree | 9 |
| 12 Spillover follows the chosen leg only | 9 |
| 13 Member IDs are unique and well-formed | 11 |
| 14 PIN codes are unique and well-formed | 12 |
| 15 Transfers conserve PINs | 13 |
| 16 Only unused PINs move | 13 |
| 17 PIN history is append-only and complete | 14 |
| 18 Data isolation | 18 |
| 19 Downline queries are confined | 21 |
| 20 Register and activate are all-or-nothing | 16 |
| 21 Wallet balance is a pure sum | 23 |
| 22 Status transitions are monotonic | 15 |
| 23 Excluded reads are indistinguishable from empty | 19 |
| — | 17, 20, 22, 24–30 are new in this design |

---

## Security model

Four mechanisms, applied in the order Postgres evaluates them: **table and column `GRANT`s**, then
**row-level security policies**, then **`WITH CHECK` on the new row**, then **triggers**. Getting that
order right is what resolves Decision 5, so it is worth restating: a privilege failure happens before
any row is examined, and therefore cannot leak anything about rows.

### Security-definer helpers

All five are `SECURITY DEFINER`, owned by `postgres`, declared `STABLE` so they evaluate once per
statement, and declared `SET search_path = ''` with every object schema-qualified, so a caller cannot
hijack them by creating a same-named object in a schema earlier on the path. `EXECUTE` is revoked from
`public` and granted explicitly.

| Helper | Returns | Granted to | Purpose |
| --- | --- | --- | --- |
| `public.is_admin()` | boolean | `anon`, `authenticated` | True iff `auth.uid()` is in `admin_users`; false, without error, when there is no session (R4.4) |
| `public.current_member_id()` | uuid | `authenticated` | The caller's `members.id`; removes an `auth_user_id` subquery from every other table's policy |
| `public.current_member_status()` | text | `authenticated` | The caller's status, read outside RLS |
| `public.is_blocked()` | boolean | `anon`, `authenticated` | `current_member_status() = 'blocked'`; the recursion-free basis of R5.17 (Decision 6) |
| `public.kyc_object_count(uuid)` | int | `authenticated` | Counts a member's `kyc` objects without a self-referencing policy (Decision 10) |

Two conventions applied to every policy below. Each `auth.uid()` call is written `(select auth.uid())`
so Postgres evaluates it as an InitPlan once per statement rather than per row. And every policy on a
member-facing table carries `not public.is_blocked()`, which is how a session established before a
block stops reading data the moment the block commits.

### Policy set

`alter table ... enable row level security` on all seven new tables. No policy means no access, which
is what R5.1's "deny anything not matched by an explicit policy" asks for.

#### `members`

| Op | Role | Policy | Expression |
| --- | --- | --- | --- |
| SELECT | `authenticated` | `members_select_own` | `auth_user_id = (select auth.uid()) and not public.is_blocked()` |
| SELECT | `authenticated` | `members_select_admin` | `public.is_admin()` |
| UPDATE | `authenticated` | `members_update_own` | USING `auth_user_id = (select auth.uid()) and not public.is_blocked()`; WITH CHECK the same |
| INSERT | — | none | only `register_member` writes rows |
| DELETE | — | none | members are blocked, never deleted |

Column `GRANT`s carry the rest (Decision 5): `update` is granted on exactly the nineteen editable
columns of R5.3 and revoked on everything else. `select` is granted on all columns — row visibility
already restricts reads to the caller's own row, so there is nothing to hide column-wise.

#### `epins`

| Op | Role | Expression |
| --- | --- | --- |
| SELECT | `authenticated` | `owner_member_id = public.current_member_id() and not public.is_blocked()`, OR `public.is_admin()` |
| INSERT / UPDATE / DELETE | — | no policy at all |

With no write policy, a member INSERT raises (R5.6's "error") and a member UPDATE or DELETE affects
zero rows (R5.6's "modify zero rows") — the asymmetry R5.18 describes falls out of how Postgres treats
`WITH CHECK` versus `USING`, so it needs no special handling. Administrators are in the same position:
they can read everything and write nothing directly (R5.11), because every write goes through a
`SECURITY DEFINER` function.

#### `pin_history`

| Op | Role | Expression |
| --- | --- | --- |
| SELECT | `authenticated` | `not public.is_blocked() and (from_member = public.current_member_id() or to_member = public.current_member_id() or pin_id in (select id from public.epins where owner_member_id = public.current_member_id()))`, OR `public.is_admin()` |
| INSERT / UPDATE / DELETE | — | no policy; additionally `pin_history_append_only` raises on UPDATE and DELETE for every non-service role (R1.12) |

The subquery on `epins` inside a policy on `pin_history` is safe — different table, and `epins`'s own
policy does not reference `pin_history`, so there is no cycle of the kind that produces 42P17.

#### `pin_requests`

| Op | Role | Expression |
| --- | --- | --- |
| SELECT | `authenticated` | `member_id = public.current_member_id() and not public.is_blocked()`, OR `public.is_admin()` |
| INSERT | `authenticated` | WITH CHECK `member_id = public.current_member_id() and status = 'pending' and not public.is_blocked()` (R5.9) |
| UPDATE / DELETE | — | none; approval and rejection go through `admin_handle_pin_request` |

#### `wallet_transactions`

SELECT for `member_id = public.current_member_id() and not public.is_blocked()`, or `is_admin()`. No
INSERT, UPDATE or DELETE policy for anyone (R5.10, R5.11). Phase 1 writes no rows, so there is no
function with write access either — the table is readable and otherwise inert.

#### `admin_users`

SELECT policy `public.is_admin()` only. No write policies. A non-admin therefore reads zero rows
without an error and cannot write (R5.12), and `is_admin()` returns false for them — which it can do
precisely because it is `SECURITY DEFINER` and does not consult this policy.

#### `member_lookup_log`

No policies at all. Written only from inside `SECURITY DEFINER` lookup functions; no role can read it.

#### `storage.objects`, bucket `kyc`

As specified in Decision 10: INSERT requires own prefix plus an unverified `kyc_status` plus
`kyc_object_count(...) < 10`; SELECT requires own prefix or `is_admin()`; DELETE requires own prefix and
`kyc_status <> 'verified'`; there is no UPDATE policy, so objects cannot be overwritten in place.

#### `products` and `orders`

Not referenced by the Phase 1 migration. Their existing policies — anon may SELECT active products,
anon may INSERT orders, nobody may SELECT orders — remain exactly as the first migration left them.

### Property enforcement map

Where each correctness property is actually enforced. The last column matters most: **a property whose
only enforcement is a test is a property the database would allow to be violated**, and those are
called out explicitly so the risk is visible rather than implied.

| # | Property | Enforced by | Kind |
| --- | --- | --- | --- |
| 1 | PIN consumed exactly once | conditional `UPDATE` in `activate_member`; `members_activated_pin_unique`; `epins_used_shape` CHECK; `epins_status_transition_guard` | database |
| 2 | No active member without a consumed PIN | `members_require_consumed_pin` trigger; `members_active_shape` CHECK | database |
| 3 | Row shape matches status | `members_active_shape`, `members_inactive_shape` CHECKs | database |
| 4 | One member per slot | `members_slot_unique` partial unique index | database |
| 5 | Acyclic placement, bounded walks | `members_no_placement_cycle` trigger; `members_not_own_parent`, `members_not_own_sponsor` CHECKs; loop bounds in `resolve_placement` and `get_downline` | database |
| 6 | Sponsor immutable | `members_immutable_columns` trigger; column `GRANT`s | database |
| 7 | Placement immutable once activated | `members_immutable_columns` trigger; column `GRANT`s | database |
| 8 | Placed members and used PINs equinumerous | follows from 1 + 2; audited by query | **derived + test** |
| 9 | Spillover matches the reference model | `resolve_placement` implementation | **test only** (model-based) |
| 10 | Spillover deterministic | `resolve_placement` reads only committed state, no randomness, no clock | **test only** |
| 11 | Member codes unique, well-formed, gapless | `member_code` UNIQUE + format CHECK (unique, well-formed); advisory lock + `max()+1` (gapless) | database for the first two, **test only** for gaplessness |
| 12 | PIN codes unique and well-formed | `pin_code` UNIQUE + format CHECK | database |
| 13 | Only unused PINs move; moves conserve | `admin_allocate_pins` / `transfer_pins` guards; `epins_status_transition_guard`; `epins_immutable_columns` | database for the status and immutable columns, **test only** for "nothing else changed" |
| 14 | History complete and append-only | `epins_write_history` trigger (complete); `pin_history_append_only` trigger + absent policies (append-only) | database |
| 15 | Status transitions monotonic | `epins_status_transition_guard` trigger | database |
| 16 | All-or-nothing | one transaction per RPC; the `auth.users` trigger for registration; Postgres atomicity | database |
| 17 | Registration never places; activation is the only activator | `register_member` does not reference the placement columns; `members_active_shape` + `members_require_consumed_pin` make `active` unreachable without a consumed PIN; no UPDATE grant on `status` | database |
| 18 | Data isolation | the policy set above; `not is_blocked()` in every policy | database |
| 19 | Excluded operations indistinguishable | absent policies (zero rows, no error) + column `GRANT`s (row-independent error) | database |
| 20 | Lookup exposes exactly three fields on exact match | `validate_sponsor` / `lookup_member` return type and `=` comparison; no SELECT grant that would allow a direct query | database |
| 21 | Downline confined | `get_downline` ancestry check; absent `members` SELECT policy for other rows | database |
| 22 | Displayed aggregates equal computed aggregates | — | **test only** (UI arithmetic) |
| 23 | Wallet balance is a pure sum | — | **test only** (UI arithmetic) |
| 24 | Validator agrees with the database | — | **test only**; this is the point of the property — it detects drift between two independently written rule sets |
| 25 | Guards admit exactly the declared class | route guard components; backed by the policy set so a bypassed guard still returns no data (R2.4) | test for the guard, database for the data |
| 26 | Retained path replayed once | auth context implementation | **test only** |
| 27 | Block then unblock restores status | `admin_set_member_status` branch on `leg is not null`; placement immutability trigger | database for the retention, **test only** for the status choice |
| 28 | One pending request per member | `pin_requests_one_pending_per_member` partial unique index | database |
| 29 | Rendered vacancies equal computed vacancies | — | **test only** (UI derivation) |
| 30 | Migration idempotent, storefront untouched | guarded DDL; the migration does not reference `products` or `orders` | **test only** (the guards are a convention a future edit could break) |

Nine properties are test-only, and they cluster in exactly two places: **presentation arithmetic**
(22, 23, 29), where there is nothing for the database to enforce because the number is computed in the
browser, and **behaviour of our own functions** (9, 10, 11-gaplessness, 13-conservation, 26, 27, 30),
where the database constrains the outcome but not the algorithm. The spillover model-based test
(Property 9) is the single most valuable test in the suite, because an incorrect-but-legal placement is
the one class of bug that no constraint can catch and that becomes permanent the moment it commits.

---

## Server-side functions

Every function is `SECURITY DEFINER`, owned by `postgres`, with `SET search_path = ''` and all objects
schema-qualified. Arguments are prefixed `p_`. Errors use the `JV` SQLSTATE class defined in
[Error handling](#error-handling). PostgREST exposes these at `POST /rest/v1/rpc/<name>`, which is what
`supabase.rpc('<name>', {...})` calls.

A rule applied throughout: **no member-facing function takes the acting member as an argument.** The
actor is always `public.current_member_id()`. That removes a whole class of authorisation bug by
construction — there is no parameter to tamper with.

### Public — granted to `anon`, `authenticated`

#### `validate_sponsor(p_member_code text)`

Returns `table(member_code text, full_name text, is_active boolean)` — **never `id`** (conflict 1).
Rate-limited through `enforce_lookup_rate_limit()` before any lookup, and accounted for misses as well
as hits. Matches with `=` on the full string only. Returns zero rows when no member holds that code or
when the holder is not `active`, which is the same observable result, so the form's message ("not a
valid active sponsor") is accurate for both cases without distinguishing them.

Owns: R15.1, R15.2, R15.3, R5.15, R5.16, Properties 20.

### Member — granted to `authenticated`

#### `session_state()`

Returns `table(member_code text, status text, kyc_status text, is_admin boolean)` for the calling
session; zero rows when the session matches no member. Used by the route guards and by the 30-second
block poll (Decision 8). Does **not** call `assert_member_not_blocked()` — it must be able to report
`blocked`, which is the whole reason it exists.

Owns: R2.4, R2.8, R2.9, R4.11.

#### `lookup_member(p_member_code text)`

Same return shape and same rate limiting as `validate_sponsor`, without the `active` filter, for the
transfer recipient confirmation (R10.2). Separate name so the two call sites are separately
traceable and separately changeable.

Owns: R10.2, R5.15, R5.16.

#### `activate_member(p_pin_id uuid)`

Returns `table(member_code text, placement_parent_code text, leg text, activated_at timestamptz)`.

The whole of Decision 1 lives here, in this order:

1. `assert_member_not_blocked()` → `JV004` if blocked (R12.11).
2. Read the caller's member row; `JV220` if status is already `active` (R12.10).
3. **Conditional `UPDATE` on `epins`** — the serialisation point. Zero rows updated means re-read the
   row to choose between `JV210` already used / blocked, `JV211` expired, `JV212` not in your wallet,
   `JV213` no such PIN (R12.7, R12.8, R12.9).
4. `resolve_placement(sponsor_id, intended_leg)`.
5. `UPDATE members SET placement_parent_id, leg, status='active', activated_pin, activated_at WHERE
   id = me AND status = 'inactive'` — zero rows means a concurrent activation won (R12.6, `JV220`).
   On `unique_violation` from `members_slot_unique`, re-resolve and retry, up to 5 attempts, then
   `JV311` (R15.8).
6. Triggers do the rest: `members_require_consumed_pin` re-checks the cross-table invariant,
   `epins_write_history` writes the `used` row.

Owns: R12.2–R12.11, R16.8, R16.10, Properties 1, 2, 4, 16, 17.

#### `resolve_placement(p_sponsor_id uuid, p_leg text)`

Returns `table(parent_id uuid, leg text)`. The iterative walk of Decision 4. `JV300` for a leg value
outside {`left`,`right`} (R15.10); `JV310` if the walk exceeds 10,000 hops. Granted to
`authenticated` for read-only previews and for the test harness; it writes nothing, so exposing it
leaks nothing beyond the shape of a sponsor's leg, which that sponsor's own tree view already shows.

Owns: R15.4–R15.11, Properties 9, 10.

#### `transfer_pins(p_pin_ids uuid[], p_recipient_code text)`

Returns `table(transferred int, recipient_code text, recipient_name text)`. Validates in one
transaction that the recipient exists (`JV230`), is not the caller (`JV231`, R10.8), and that **every**
selected PIN is owned by the caller and `unused` — otherwise nothing moves and the error's `details`
carries the ineligible ids (`JV232`, R10.5, R10.6). A single `UPDATE ... WHERE id = any($1) AND
owner_member_id = me AND status = 'unused'` whose affected-row count must equal
`array_length(p_pin_ids, 1)` makes the concurrent case correct by the same mechanism as Decision 1
(R10.9). History rows come from the trigger.

Owns: R10.3–R10.10, Property 13.

#### `create_pin_request(p_count int)`

Returns the created row. `JV240` outside 1..100 (R11.1); `unique_violation` on
`pin_requests_one_pending_per_member` → `JV241` "a request is already pending" (R11.3). Could have been
a plain table INSERT under the R5.9 policy; it is an RPC so the count check and the pending-conflict
message are server-side and identical for every client.

Owns: R11.1, R11.2, R11.3, Property 28.

#### `get_downline(p_root uuid default null, p_max_depth int default 20)`

Returns `table(member_id uuid, member_code text, full_name text, placement_parent_id uuid, leg text,
status text, depth int)`. `p_root` defaults to the caller. A recursive CTE with `depth <= p_max_depth`
and a `cycle` clause so a corrupted parent chain terminates instead of looping (R17.8). Returns zero
rows when the caller is `inactive` (R17.6), has no session (R17.7), or when `p_root` is neither the
caller nor a descendant of the caller — unless `is_admin()` (R17.4, R17.5).

Owns: R17.1–R17.9, R5.14, R18.1, R18.2, Property 21.

#### `get_leg_counts(p_root uuid default null)`

Returns `table(left_count int, right_count int)` using the same ancestry check. Separate from
`get_downline` so the dashboard summary and the admin stats can read two integers without transferring
a subtree.

Owns: R17.10, R19.11, R18.8, Property 22.

#### `log_kyc_access(p_path text)`

Admin-gated; writes `(auth.uid(), p_path, now())` to the access log. Called by the admin console
immediately before minting a signed URL. Its limitation is stated in Decision 10.

### Admin — granted to `authenticated`, gated by `is_admin()`

Each begins `if not public.is_admin() then raise ... errcode 'JV002'; end if;`.

| Function | Arguments | Returns | Owns |
| --- | --- | --- | --- |
| `admin_generate_pins` | `p_count int, p_amount numeric default 2999, p_package text default null, p_expiry date default null, p_owner_code text default null` | `table(batch_id uuid, created int)` | R7.3–R7.11; one `insert ... select from generate_series`, so all-or-nothing is free; retries the whole batch on the astronomically unlikely `pin_code` collision |
| `admin_allocate_pins` | `p_pin_ids uuid[] default null, p_batch_id uuid default null, p_owner_code text` | `table(allocated int, owner_code text, owner_name text)` | R8.1–R8.6; exactly one of `p_pin_ids` / `p_batch_id` must be supplied; same affected-row-count check as `transfer_pins` |
| `admin_block_pin` | `p_pin_id uuid` | `table(pin_code text, status text)` | R13.4, R13.5; `JV250` when the PIN is not `unused` |
| `admin_handle_pin_request` | `p_request_id uuid, p_decision text` | `table(status text, created int)` | R11.6–R11.9; approve = generate + allocate + mark approved in one transaction; `JV242` when the request is no longer `pending`, which doubles as the concurrent-double-approval guard via `... where status = 'pending'` |
| `admin_activate_member` | `p_member_id uuid, p_pin_id uuid default null` | same shape as `activate_member` | R20.6, R20.7; when `p_pin_id` is null, picks the member's oldest `unused` PIN, else the oldest in Admin Stock, allocating it first; `JV221` when none exists; shares the exact code path of `activate_member` so Property 2 cannot be bypassed by the admin route |
| `admin_set_member_status` | `p_member_id uuid, p_status text` | `table(member_code text, status text)` | R20.8–R20.10, R4.11; `blocked` retains placement; unblocking chooses `active` or `inactive` on `leg is not null`; refuses to set `active` on a member with no consumed PIN, which the `members_require_consumed_pin` trigger would reject anyway |
| `admin_verify_kyc` | `p_member_id uuid` | `table(kyc_status text)` | R6.10 |
| `admin_stats` | — | `json` | R20.13; one query per figure, no commission fields exist to leak (R20.14) |
| `admin_member_detail` | `p_member_code text` | `json` | R20.4, R20.5, R13.7; profile, sponsor, placement, activating PIN and leg counts in one round trip |

### Internal — `EXECUTE` revoked from `anon` and `authenticated`

#### `register_member(p_auth_user_id uuid, p_email text, p_payload jsonb)`

Returns `table(member_code text, sponsor_code text, intended_leg text)`.

1. Resolve and re-validate the sponsor from `p_payload->>'sponsor_code'`; `JV100` if not an `active`
   member.
2. `JV101` if `p_payload->>'intended_leg'` is not `left` or `right`.
3. `pg_advisory_xact_lock(hashtext('jeevon.member_code'))`, then `max()+1` (Decision 3).
4. Normalise: trim every text field, lower-case the email, strip non-digits from the mobile,
   upper-case PAN and IFSC.
5. Insert with `status = 'inactive'` and **no reference whatsoever to `placement_parent_id`, `leg`,
   `activated_pin` or `activated_at`** — which is how Property 17 is structural rather than checked.
   Keys in `p_payload` named for those columns, or for `status`, `member_code` or `auth_user_id`, are
   ignored.
6. Retry the insert up to 5 times on `unique_violation` of `member_code`.

Owns: R16.1–R16.7, R16.9, R4.2, R4.3, Properties 11, 16, 17.

#### `on_auth_user_created()` — trigger function

`AFTER INSERT ON auth.users FOR EACH ROW`. Calls `register_member(new.id, new.email,
coalesce(new.raw_user_meta_data, '{}'::jsonb))`. Any exception propagates and aborts GoTrue's insert
(Decision 2). Skips rows whose metadata carries no `sponsor_code`, so an administrator created directly
in the Supabase dashboard does not accidentally become a member.

#### `auth_access_token_hook(event jsonb)`

The Supabase custom access token hook. Raises for a member whose status is `blocked`, so a refresh
cannot mint a new token (Decision 8). Configured in the dashboard; granted to `supabase_auth_admin`
only.

#### `enforce_lookup_rate_limit()`

The sliding-window counter of Decision 7. `JV003` when the window is full. Called by
`validate_sponsor` and `lookup_member`; not granted to any client role.

#### `assert_member_not_blocked()`

Raises `JV004` when `is_blocked()`. First statement of every member-facing function except
`session_state()`.

---

## Components and Interfaces

The database half of this design is the hard half; the frontend half is mostly restraint. Three rules
govern it. The landing page does not change. Nothing a marketing visitor downloads grows by more than
the router core. Every new screen is assembled from primitives that already exist in
`src/components/OrderForm.jsx` and `src/index.css`.

### Route tree

Declarative React Router (Decision 11), mounted in `main.jsx` *above* an unmodified `App.jsx`. The
access classes are the three R2.1 defines, plus the catch-all the Worker's SPA fallback forces on us.

| Path | Element | Access class | Chunk |
| --- | --- | --- | --- |
| `/` | `App` — landing page, unchanged | public | initial |
| `/register` | `RegisterPage` | public | `auth` |
| `/login` | `LoginPage` | public | `auth` |
| `/forgot-password` | `ForgotPasswordPage` — request step, then the set-new-password step on the same route (conflict 5) | public | `auth` |
| `/dashboard` | `DashboardLayout` → `Overview` | member | `dashboard` |
| `/dashboard/pins` | `PinWallet`, with the `ActivatePin`, `TransferPins` and `PinRequests` panels | member | `dashboard` |
| `/dashboard/tree` | `MemberTree` → `TreeCanvas` | member | `dashboard` + `tree` |
| `/dashboard/profile` | `Profile` | member | `dashboard` |
| `/dashboard/kyc` | `KycUpload` | member | `dashboard` |
| `/dashboard/wallet` | `WalletPlaceholder` | member | `dashboard` |
| `/admin` | `AdminLayout` → `AdminStats` | admin | `admin` |
| `/admin/members`, `/admin/members/:memberCode` | `MemberList`, `MemberDetail` | admin | `admin` |
| `/admin/pins`, `/admin/pins/:pinId` | `PinList`, `PinTrace` | admin | `admin` |
| `/admin/pins/generate`, `/admin/pins/allocate` | `GeneratePins`, `AllocatePins` | admin | `admin` |
| `/admin/requests` | `RequestQueue` | admin | `admin` |
| `/admin/tree` | `AdminTree` → `TreeCanvas` | admin | `admin` + `tree` |
| `/admin/kyc` | `KycReview` | admin | `admin` |
| `*` | `NotFound` | public | initial |

The catch-all needs a word of explanation, because R2.1 says "exactly these routes".
`wrangler.jsonc` sets `not_found_handling: "single-page-application"`, so Cloudflare answers *every*
unknown path with `index.html`. The router therefore receives paths R2.1 does not name whether we want
it to or not, and `*` is how it declines them: it renders a short "page not found" with a link back to
`/`, and issues no query. It is the absence of a route rather than an additional one.

`/` is deliberately **not** lazy and carries no `<Suspense>` boundary of its own, so the landing
page's first paint is byte-for-byte what it is today. A marketing visitor never sees a fallback.

### Code-splitting boundaries

The measured baseline, from `npm run build` on the current tree:

| Artifact | Raw | Gzipped |
| --- | --- | --- |
| `dist/assets/index-*.js` | 266.64 kB | 83.16 kB |
| `dist/assets/index-*.css` | 32.67 kB | 6.80 kB |

That 83.16 kB is what every visitor pays, and most visitors will never sign in. So the split points
are not an optimisation to revisit later; they are part of the route design.

| Chunk | Loaded when | Contents |
| --- | --- | --- |
| initial | always | `main.jsx`, router core, `AuthProvider`, the three guards, `SessionLoading`, `NotFound`, and the whole existing landing page |
| `auth` | first visit to `/register`, `/login` or `/forgot-password` | the three auth pages, `src/lib/validate.js`, the form primitives they share with the landing page |
| `dashboard` | first visit to any `/dashboard` path | `DashboardLayout` and all member pages |
| `admin` | first visit to any `/admin` path | `AdminLayout` and all admin pages |
| `tree` | first time a tree tab is opened, from either area | `react-d3-tree`, `TreeCanvas`, `TreeNode`, `NodeDetailPanel` |

`React.lazy` for the four lazy chunks, with one `<Suspense fallback={<SessionLoading/>}>` wrapping
`<Routes>`. Rollup emits `tree` as a shared chunk automatically, because two lazy modules import it —
no `manualChunks` configuration, so `vite.config.js` keeps its current three lines.

**What the landing page still ships.** Everything it ships today: `App.jsx`, `Header`, `Hero`,
`HeroVisual`, `Products`, `ProductCard`, `ProductImage`, `Benefits`, `OrderForm`, `Footer`, `Reveal`,
`icons.jsx`, `useProducts`, `useReveal`, `format.js`, `whatsapp.js`, `site.js`, `data/products.js`,
and `@supabase/supabase-js`. Note the last one: `OrderForm` already imports the Supabase client, so
the auth context adds no new library to the initial chunk, only a few hundred bytes of its own code.

**The budget.** Decision 11 set the limit at 25 kB gzipped on the initial chunk; the baseline above
makes it concrete: **`dist/assets/index-*.js` must stay at or below 108 kB gzipped.**
`scripts/check-bundle-budget.mjs` reads the built file, gzips it with Node's own `zlib.gzipSync`,
compares against a committed constant and exits non-zero on breach. It adds no dependency and runs as
part of the routing task's definition of done, not as a separate chore. If the budget fails, the
contingency is the one Decision 11 already names: defer the router mount entirely for `/`.

### Auth and session context

One provider, `src/components/AuthProvider.jsx`, and one hook, `src/hooks/useAuth.js`. The context
value:

```js
{
  phase,        // 'restoring' | 'ready'          — drives R2.7
  session,      // Supabase Session | null
  user,         // session.user | null
  member,       // { memberCode, status, kycStatus } | null
  isAdmin,      // boolean
  refresh,      // () => Promise<void>   re-read session_state now
  signIn,       // (email, password) => Promise<{ error }>
  signOut,      // (reason?) => Promise<void>
}
```

**Where `member` and `isAdmin` come from.** One `rpc('session_state')` call, which returns
`member_code`, `status`, `kyc_status` and `is_admin` in a single round trip (see
[Server-side functions](#server-side-functions)). Not from JWT claims, and this is the load-bearing
choice: a claim is frozen until the next token refresh, whereas R4.11 bounds revocation at 60 seconds
and R5.17 has to bite a session that was established before the block. `session_state()` reads live
table state, which is the only thing that can do that.

**Caching.** In React state only. Nothing about `status` or admin-ness is written to `localStorage`,
because a cached `status: 'active'` outliving a block is precisely the failure the whole of Decision 8
exists to prevent. The value is re-read on: `onAuthStateChange` for `SIGNED_IN`, `TOKEN_REFRESHED`
and `SIGNED_OUT`; a 30-second interval while any guarded route is mounted; window focus and
`visibilitychange` → visible; and explicitly via `refresh()` after any mutation that can change status
(activation, admin KYC verification). The interval and the listeners are torn down when no guarded
route is mounted, so a visitor sitting on `/` issues no polling traffic at all.

One implementation note that is easy to get wrong: `onAuthStateChange` callbacks must not `await` a
Supabase call inside the callback body — supabase-js serialises auth operations and the client
deadlocks. The handler therefore only sets state, and an effect keyed on that state performs the
`session_state()` call.

**Session restoration and the 3-second bound (R2.7).** `phase` starts at `'restoring'`.
`AuthProvider` races the restore against a timer:

```js
const settled = await Promise.race([
  restore(),                                  // getSession() then session_state()
  new Promise((r) => setTimeout(() => r(TIMED_OUT), 3000)),
])
```

If the timer wins, or `restore()` rejects, the provider commits to "no established session" for this
page load and sets `phase: 'ready'` with `session: null`, which is exactly what R2.7 asks for — the
guard then applies R2.3 and redirects to `/login` with the path retained. A late success is discarded
for routing purposes rather than yanking the login page out from under the user; the stored session is
still on disk, so the next page load restores normally. In practice the 3 seconds is not guarding
`getSession()`, which reads `localStorage`, but the `session_state()` round trip and a slow or failing
token refresh.

**Sign-out.** `signOut(reason)` calls `supabase.auth.signOut({ scope: 'local' })`, resets the context
to `{ phase: 'ready', session: null, user: null, member: null, isAdmin: false }`, tears down the
30-second poll, and navigates to `/login` with the reason in location state so the page can render
either the plain signed-out notice or the R2.9 blocked message. There is no global query cache to
purge — data hooks are per-component `useEffect` reads, so unmounting the dashboard discards
everything it had fetched. `scope: 'local'` rather than `'global'` is deliberate: a global sign-out is
a network call that can fail, and a failed sign-out that leaves the session in place is worse than a
local one that always succeeds. The server side of revocation is Decision 8's three layers, not this
call.

A single `onJvError(error)` helper sits next to the provider: any `JV004` from any call, anywhere in
the app, routes into `signOut('blocked')`. That is layer 2 of Decision 8, and it is one function so
there is one place for it to be wrong.

### Route guards

```
RequireAuth
  phase === 'restoring'          -> <SessionLoading/>                                    R2.7
  session === null               -> <Navigate to="/login" state={{ from }} replace/>     R2.3
  member?.status === 'blocked'   -> signOut('blocked'), then the same <Navigate/>        R2.9
  session && member === null     -> <NotAMemberAccount/>  (see below)
  otherwise                      -> <Outlet/>                                            R2.8

RequireAdmin   (nested inside RequireAuth, never a sibling)
  isAdmin === false              -> <AdminPrivilegeRequired/>, session kept, no redirect  R2.4
  otherwise                      -> <Outlet/>
```

Four things in there are requirements rather than taste.

**The restoring state renders neither destination.** `SessionLoading` is a neutral centred panel using
the existing `SpinnerIcon`. R2.7 forbids flashing the login route, which is what a naive
`session ? <Outlet/> : <Navigate to="/login"/>` does on every reload, so `phase` is a three-value
state rather than a boolean and the guard reads it first.

**An `inactive` member is let in (R2.8).** This is the easiest guard to get wrong, because "not
activated" reads like "not allowed". It is the opposite: an `inactive` member must reach `/dashboard`
to see their Member ID, upload KYC, request PINs and activate. The guard therefore tests
`status === 'blocked'`, never `status !== 'active'`. The pending-activation states live in the pages
(R19.1, R19.12, R18.2), not in the guard.

**A `blocked` member is ejected (R2.9).** The guard signs the session out and redirects, and because
`signOut` is idempotent and the redirect `replace`s the history entry, a blocked member cannot bounce
between the two. This guard is the *courtesy* layer; the data layer is Decision 8's layer 1, where
every policy carries `not public.is_blocked()`. If this guard were deleted entirely, a blocked member
would see an empty dashboard rather than another member's data.

**`RequireAdmin` renders in place and queries nothing (R2.4).** No redirect, because the member's
session is valid and they are not being asked to sign in again. And the admin data hooks live *below*
the guard, inside the page components, never in `AdminLayout` above it — a hook in the layout would
fire its request before the guard decided, which R2.4 explicitly forbids.

The `session && member === null` branch covers a real case: an auth user with no `members` row. The
owner's own login is exactly that, because `on_auth_user_created` skips metadata with no
`sponsor_code` (Decision 2). Such a session is admitted to `/admin` when `isAdmin` is true, and on
`/dashboard` is shown a short "this login is not a member account" panel rather than looping through
the guard.

**The retained path (R2.3, Property 26).** `RequireAuth` passes
`{ from: location.pathname + location.search }` in the `<Navigate>` state. `LoginPage` reads
`location.state?.from` and, on success, calls `navigate(from ?? '/dashboard', { replace: true })`.
Single-use falls out of the mechanism rather than needing a flag: the state lives on the history entry
that the successful navigation replaces, so a second sign-in finds no `from` and lands on
`/dashboard`. Nothing is written to `sessionStorage`, so there is no stale path to replay tomorrow.

### Folder layout

Fits the existing `components/ config/ data/ hooks/ lib/` convention; no new top-level concept. New
paths are marked, and only two existing files change.

```
src/
  main.jsx                     EDITED  — BrowserRouter + AuthProvider + Routes wrapped around App
  App.jsx                              — landing page, untouched, now the element for "/"
  routes.jsx                   new     — the route table and the four React.lazy boundaries
  components/
    Header.jsx Hero.jsx HeroVisual.jsx Products.jsx ProductCard.jsx
    ProductImage.jsx Benefits.jsx Footer.jsx Reveal.jsx     — untouched
    OrderForm.jsx              EDITED  — imports Field / CONTROL_CLASSES instead of declaring them
    icons.jsx                  EDITED  — new icons appended, existing ones untouched
    AuthProvider.jsx           new
    RequireAuth.jsx            new
    RequireAdmin.jsx           new
    SessionLoading.jsx         new
    NotFound.jsx               new
    form/
      Field.jsx                new     — lifted verbatim from OrderForm.jsx
      controls.js              new     — CONTROL_CLASSES, lifted verbatim
      StatusRegion.jsx         new     — the aria-live success / role=alert error pair
      focusFirstError.js       new     — lifted from OrderForm.jsx, field order passed in
    auth/
      RegisterPage.jsx  LoginPage.jsx  ForgotPasswordPage.jsx                      new
    member/
      DashboardLayout.jsx  Overview.jsx  PinWallet.jsx  ActivatePin.jsx
      TransferPins.jsx  PinRequests.jsx  Profile.jsx  KycUpload.jsx
      WalletPlaceholder.jsx  DirectReferrals.jsx  MemberTree.jsx                   new
    admin/
      AdminLayout.jsx  AdminStats.jsx  MemberList.jsx  MemberDetail.jsx
      PinList.jsx  PinTrace.jsx  GeneratePins.jsx  AllocatePins.jsx
      RequestQueue.jsx  KycReview.jsx  AdminTree.jsx                               new
    tree/
      TreeCanvas.jsx  TreeNode.jsx  NodeDetailPanel.jsx                            new
  config/site.js                       — untouched
  data/products.js                     — untouched
  hooks/
    useProducts.js  useReveal.js       — untouched
    useAuth.js                 new     — reads AuthContext
    useSessionState.js         new     — session_state() + the 30 s poll + focus refetch
    useDownline.js  useMemberPins.js  useWallet.js  useAdminStats.js               new
  lib/
    format.js  whatsapp.js             — untouched
    supabase.js                EDITED  — see below; two values change
    validate.js                new     — the registration field rules (Property 24's subject)
    errors.js                  new     — JV code -> user-facing message (see Error Handling)
    referral.js                new     — build and parse the ?ref= link (R2.5, R19.7)
```

### Component inventory: reused versus new

| Existing asset | Status | Used by |
| --- | --- | --- |
| `App.jsx` and all nine landing components | reused, unmodified | the `/` route |
| `OrderForm.jsx`'s `Field` wrapper | **extracted** to `components/form/Field.jsx`, re-imported | every form in the app |
| `OrderForm.jsx`'s `CONTROL_CLASSES` | **extracted** to `components/form/controls.js` | every input, select and textarea |
| `OrderForm.jsx`'s `focusFirstError` | **extracted**, field order now a parameter | every form's submit handler |
| `OrderForm.jsx`'s `validate(values)` shape | reused as a **pattern**: one function, whole form at once, returns `{ field: message }` | `lib/validate.js`, each admin form |
| `OrderForm.jsx`'s `aria-live` status region | **extracted** to `components/form/StatusRegion.jsx` | every form, plus the activation and transfer panels |
| `Reveal.jsx` / `useReveal.js` | reused on the public pages only | `/register`, `/login`, `/forgot-password` |
| `icons.jsx` — `AlertIcon`, `CheckCircleIcon`, `SpinnerIcon`, `MenuIcon`, `CloseIcon`, `ArrowRightIcon`, `WhatsAppIcon`, `PhoneIcon`, `MailIcon` | reused | everywhere |
| `icons.jsx` — new: `CopyIcon`, `EyeIcon`, `EyeOffIcon`, `UploadIcon`, `DownloadIcon`, `SearchIcon`, `LockIcon`, `WalletIcon`, `TreeIcon` | new, appended to the same file using its existing `<Icon>` wrapper and 24×24 stroke style | dashboard and admin |
| `lib/format.js` — `formatPrice` | reused unchanged | E-PIN amounts, wallet balance, PIN Wallet totals |
| `lib/supabase.js` | **edited** — see below | everything |
| `hooks/useProducts.js` | reused unchanged | the landing page only |

The registration form is built from the extracted primitives, not from a second form idiom. Its
submit handler has the same five steps as `OrderForm`'s: `validate(values)` over the whole form,
`setErrors`, `focusFirstError` on failure, a disabled `aria-busy` submit while in flight, and the
success or error panel in the `aria-live` region. A reader who knows `OrderForm.jsx` can read
`RegisterPage.jsx` without learning anything new.

**Why extract rather than copy.** Two copies of `Field` would drift, and the one that drifts quietly
is the accessibility wiring — `aria-describedby`, `aria-invalid`, the `*` marker, the error paragraph
id — which is the part nobody notices is broken. The extraction is a pure move: the JSX is unchanged,
`OrderForm.jsx` gains two imports and loses two declarations, and its rendered output is identical.
R2.2 freezes the landing page's rendered content and behaviour, not its import list, and a snapshot
test on the full landing render is the guard that keeps that claim honest (see
[Testing Strategy](#testing-strategy)).

One thing is deliberately **not** shared. `OrderForm`'s own `validate()` and its `PHONE_SHAPE` regex
stay exactly where they are. The `orders` table has no CHECK constraint on `phone` — the existing
migration defines it as plain `text` — so there is no database rule for that validator to agree with,
and Property 24 is about the registration form agreeing with the `members` constraints. Rewriting the
order form's validation to share a helper would change landing-page behaviour for no gain.

### The required edit to `src/lib/supabase.js`

The file currently reads:

```js
auth: {
  // Public storefront: no sessions to keep or refresh.
  persistSession: false,
  autoRefreshToken: false,
}
```

Both must become `true`. Those two lines, and the comment above them, are the whole change —
`detectSessionInUrl` and `flowType: 'pkce'` are already the supabase-js v2 defaults and need no
statement, though the recovery-link flow of conflict 5 depends on the first of them, so the migration
task should assert it rather than assume it.

**If `persistSession: false` is missed.** The session lives in memory only. Every page load, every
hard navigation and every refresh starts with no session, so `getSession()` resolves `null`,
`RequireAuth` applies R2.3, and the member is thrown to `/login` — repeatedly, forever. The retained
path would replay on every single sign-in, which also breaks Property 26. The symptom in development
is mild (short-lived tabs, fast re-login) and in production it is the end of the product.

**If `autoRefreshToken: false` is missed.** The access token is never renewed. At the default
one-hour expiry, a member who is mid-task starts receiving 401s from PostgREST with no recovery short
of signing in again, and the failures look like RLS bugs rather than an expired token. Decision 8's
access-token hook also becomes untestable, because nothing ever attempts a refresh.

Both defaults were correct for a storefront with no users, which is why they are written down as a
*required edit* rather than left to be noticed.

### The landing page, the anchors, and the order flow

Unchanged, and mechanically so rather than by care:

- `App.jsx` is not edited. It becomes the element for `/`, and everything inside it — the skip link,
  `Header`, `Hero`, `Products`, `Benefits`, `OrderForm`, `Footer`, the product-card → order-form
  selection callback, the smooth scroll and the focus move onto `#order-heading` — is the same code
  running the same way.
- The WhatsApp hand-off is untouched: `buildOrderMessage`, `buildWhatsAppUrl`, the optional
  `public.orders` insert, the same-tab redirect and the manual fallback link all stay as they are.
- `#products`, `#about`, `#order` and `#contact` keep working **because nothing intercepts them**.
  `Header.jsx` uses plain `<a href="#products">`, and `BrowserRouter` only intercepts `<Link>` and
  `<NavLink>`. A plain anchor updates `location.hash` without touching the pathname, so `<Routes>`
  re-matches `/` to the same element, React reconciles the same component instances, and the landing
  page is never unmounted. `scroll-behavior: smooth` and `scroll-padding-top: 8rem` in `index.css`
  still do the scrolling. This is why `Header.jsx` is left alone: converting its anchors to `<Link>`
  would be the change that breaks R2.2.

There is exactly one trap here, so it is written down as a prohibition: **no scroll-reset effect may
key on `location.hash` or `location.key`.** If a scroll-to-top-on-navigation effect is ever added for
the dashboard, it keys on `location.pathname` alone. Keying it on anything else would scroll the
landing page to the top every time a visitor clicked a nav link, which is a regression R2.2's "scroll
within the already mounted landing page" directly forbids. `BrowserRouter` also takes no `basename`.

### Tailwind v4 token reuse

Every new screen draws on the `@theme` block already in `src/index.css` and adds nothing to it. No new
colour, no new font, no new shadow, no CSS-in-JS runtime — which is also why Decision 11 rejected
`react-organizational-chart` and its `@emotion/css` dependency.

| Token group | Tokens | Used for |
| --- | --- | --- |
| Surfaces | `ivory`, `cream`, `sand` | page background, panel fills, hairline borders (`border-sand/60`, as the order section already does) |
| Text | `ink`, `ink-soft`, `muted` | headings, body, hints and secondary labels |
| Primary accent | `sage-50` … `sage-900` | submit buttons (`bg-sage-600`, `hover:bg-sage-700`), focus rings, the active banner, and R18.3's green for active tree nodes |
| Secondary accent | `blush-50` … `blush-500` | validation errors, the pending-activation banner, the blocked state |
| Type | `--font-serif` (Fraunces) for `h1`–`h3`, `--font-sans` (Inter) for everything else | already applied by the `@layer base` rules; no new Google Fonts link in `index.html` |
| Elevation | `shadow-soft`, `shadow-lift` | panels and the hover lift on primary buttons |
| Utilities | `container-page` | every page's outer wrapper, so the dashboard shares the landing page's gutters and max width |
| Utilities | `reveal` | public pages only |

Two deliberate restraints. `reveal` is **not** used inside `/dashboard` or `/admin`: a data table that
fades in on scroll is charming on a landing page and irritating in a tool, and the member needs the
figures immediately. And the status colours are fixed once, in a tiny map, rather than being chosen
per component: `active` → `sage-600` on `sage-50`, `inactive` → `blush-400` on `blush-50`, `blocked` →
`blush-500` on `blush-50`, vacant slot → `muted` text on `ivory` with a dashed `sand` border. R18.3
asks for active members in green, and sage is this palette's green.

Tree nodes are SVG, so node content renders inside `<foreignObject>` and these same Tailwind classes
apply to it (Decision 11). The focus ring is the global `:focus-visible` rule from `index.css`, so
every new control is keyboard-visible without any per-component work.

---

## Error Handling

Every error this system raises deliberately carries a stable five-character code, because that is the
only part of a Postgres error that does not change: message wording moves between releases and is
translated by `lc_messages`, while the SQLSTATE does not. The UI therefore branches on the code and
never on the text — the same rule Decision 5 applies to the column-privilege denial.

### The `JV` code scheme

A SQLSTATE is five characters from `[0-9A-Z]`, so `JV` plus three digits is a legal custom class that
cannot collide with anything Postgres defines. The digits are not arbitrary:

| Range | Meaning |
| --- | --- |
| `JV0xx` | cross-cutting: authorisation, rate limiting, account state |
| `JV10x` | registration input validation |
| `JV1(1–4)x` | database invariant rejections, raised by triggers rather than by functions |
| `JV2(1)x` | E-PIN state |
| `JV2(2)x` | member activation state |
| `JV2(3)x` | transfer |
| `JV2(4)x` | PIN requests |
| `JV2(5)x` | administrative E-PIN management |
| `JV3xx` | placement resolution |

New codes land in the group that matches the operation, so a reader can tell from `JV241` alone that
something about a PIN request was refused.

### How a code reaches the browser

PostgREST forwards the PostgreSQL error structure as JSON and derives an HTTP status from the
SQLSTATE. Its mapping table assigns specific statuses to the classes it knows and **400 to everything
else** ([PostgREST — Errors](https://docs.postgrest.org/en/stable/references/errors.html)). A `JV`
code is in "everything else", so a raised `JV210` arrives as:

```
HTTP/1.1 400 Bad Request
{ "code": "JV210", "message": "...", "details": "...", "hint": "used" }
```

and `supabase-js` surfaces it as a `PostgrestError` whose `.code` is exactly `JV210`. That is the
property the whole taxonomy rests on: one switch, on one field, with no string parsing.

The uniform 400 is accepted rather than worked around. PostgREST does offer two escapes — a `PTxxx`
SQLSTATE sets the status directly, and a `PGRST` SQLSTATE with a JSON `DETAIL` sets status and headers
— but using them would mean the status, not the code, becoming the thing clients branch on, and would
cost the `JV` prefix that makes these errors greppable. The one case where a real status would earn
its keep is the rate limit, where a 429 with `Retry-After` is the honest answer; it is recorded below
as a one-line change deferred rather than taken, because nothing in Phase 1 retries automatically.

Four codes do **not** come from the `JV` class, because a standard SQLSTATE already says the right
thing and maps to a better status:

| SQLSTATE | Status | Where it comes from |
| --- | --- | --- |
| `42501` insufficient privilege | 403 authenticated, 401 anonymous | a member naming a non-editable column (Decision 5) |
| `23505` unique violation | 409 | a backstop index firing — `members_slot_unique`, `members_activated_pin_unique`, `pin_requests_one_pending_per_member`. Handled inside the RPCs; a 409 reaching the browser means a guard was bypassed |
| `23503` foreign key violation | 409 | an `ON DELETE RESTRICT` reference, e.g. deleting an `auth.users` row that a `members` row points at (R4.3) |
| `42P17` infinite recursion in policy | 500 | the failure Decision 6 exists to prevent. If this is ever seen, a policy has started subquerying its own table |

### The taxonomy

`Surface` is the HTTP status and the error class the browser observes. `Retry` marks the errors where
repeating the identical request can succeed.

| Code | Meaning | Surface | Raised by | Retry | User-facing message |
| --- | --- | --- | --- | --- | --- |
| `JV002` | caller is not an administrator | 400 · `JV002` | every `admin_*` function, first statement | no | "You need administrator privileges to do that." |
| `JV003` | lookup rate limit exceeded | 400 · `JV003` | `enforce_lookup_rate_limit`, via `validate_sponsor` and `lookup_member` | **yes**, after the window | "Too many lookups just now. Please wait a minute and try again." |
| `JV004` | account is blocked | 400 · `JV004` | `assert_member_not_blocked`, first statement of every member-facing function except `session_state` | no | "Your account has been blocked. Please contact Jeevon support." |
| `JV100` | sponsor is not a valid active member | GoTrue 500 (see below) | `register_member` | no | "That Sponsor ID is not a valid active sponsor." |
| `JV101` | intended leg is not `left` or `right` | GoTrue 500 | `register_member` | no | "Please choose Left or Right." |
| `JV102` | email already held by a `members` row | GoTrue 500 | `register_member`, pre-checked so the error is ours rather than a bare `23505` | no | "That email address is already registered. Try signing in instead." |
| `JV104` | Member ID could not be allocated after 5 attempts | GoTrue 500 | `register_member` | **yes** | "We could not issue a Member ID just now. Please try again." |
| `JV11x` | a non-editable `members` column was changed — one code per column across `sponsor_id`, `placement_parent_id`, `leg`, `status`, `activated_pin`, `member_code`, `auth_user_id`, `email` | 400 · `JV11x` | `members_immutable_columns` trigger | no | "That field cannot be changed from your account." |
| `JV120` | `pin_code` or `batch_id` was changed | 400 · `JV120` | `epins_immutable_columns` trigger | no | "An E-PIN's code and batch cannot be changed." |
| `JV121` | illegal `epins.status` transition, or a write to a frozen `used_by` / `used_at` | 400 · `JV121` | `epins_status_transition_guard` trigger | no | "That E-PIN's status cannot be changed." |
| `JV122` | attempted UPDATE or DELETE on `pin_history` | 400 · `JV122` | `pin_history_append_only` trigger | no | "PIN history cannot be edited." |
| `JV123` | placement write would create a cycle | 400 · `JV123` | `members_no_placement_cycle` trigger | no | "That placement would create a loop in the tree." |
| `JV124` | a row would be `active`, or `blocked` with a placement, without a consumed E-PIN | 400 · `JV124` | `members_require_consumed_pin` trigger | no | "A member cannot be activated without a consumed E-PIN." |
| `JV210` | selected E-PIN is not available — `HINT` carries `used` | 400 · `JV210` | `activate_member` step 3 | no | "That E-PIN has already been used. Please choose another one." |
| `JV210` | selected E-PIN is not available — `HINT` carries `blocked` | 400 · `JV210` | `activate_member` step 3 | no | "That E-PIN has been blocked. Please contact Jeevon support." |
| `JV211` | E-PIN's `expiry_date` is earlier than today | 400 · `JV211` | `activate_member` step 3 | no | "That E-PIN has expired. Please use another E-PIN or request a new one." |
| `JV212` | E-PIN exists but `owner_member_id` is not the caller | 400 · `JV212` | `activate_member` step 3 | no | "That E-PIN is not in your PIN Wallet." |
| `JV213` | no `epins` row with that id | 400 · `JV213` | `activate_member` step 3 | no | "We could not find that E-PIN." |
| `JV220` | member is already `active`, including the concurrent-loser case | 400 · `JV220` | `activate_member` steps 2 and 5 | no | "Your account is already active." |
| `JV221` | manual activation found no `unused` E-PIN in the member's wallet or in Admin Stock | 400 · `JV221` | `admin_activate_member` | no | "An unused E-PIN is required. None is available in this member's wallet or in Admin Stock." |
| `JV230` | recipient Member ID matches no member | 400 · `JV230` | `transfer_pins`, `admin_allocate_pins` | no | "No member holds that Member ID." |
| `JV231` | recipient is the caller | 400 · `JV231` | `transfer_pins` | no | "You cannot transfer E-PINs to yourself." |
| `JV232` | one or more selected E-PINs are not owned by the caller or are not `unused`; `DETAIL` carries the ineligible ids | 400 · `JV232` | `transfer_pins`, `admin_allocate_pins` | no | "Some of the selected E-PINs are no longer available to transfer. Nothing was transferred." |
| `JV240` | requested count outside 1–100 | 400 · `JV240` | `create_pin_request` | no | "Please request between 1 and 100 E-PINs." |
| `JV241` | a `pending` request already exists | 400 · `JV241` | `create_pin_request`, from `pin_requests_one_pending_per_member` | no | "You already have a PIN request pending. Please wait for it to be handled." |
| `JV242` | the request is no longer `pending` | 400 · `JV242` | `admin_handle_pin_request` | no | "That request has already been handled." |
| `JV250` | the E-PIN being blocked is not `unused` | 400 · `JV250` | `admin_block_pin` | no | "Only an unused E-PIN can be blocked." |
| `JV300` | leg argument outside `{left, right}` | 400 · `JV300` | `resolve_placement` | no | "Please choose Left or Right." |
| `JV301` | no sponsor to resolve from — `p_sponsor_id` is null | 400 · `JV301` | `resolve_placement` | no | "This account has no sponsor, so a placement cannot be resolved. Please contact Jeevon support." |
| `JV310` | the leg walk exceeded 10,000 hops | 400 · `JV310` | `resolve_placement` | no | "We could not resolve a placement in this leg. Please contact Jeevon support." |
| `JV311` | slot contention — 5 re-resolve attempts exhausted | 400 · `JV311` | `activate_member` step 5 | **yes** | "Another member took that position while we were placing you. Please try activating again." |

### Errors that are not ours

| Source | Surface | Retry | User-facing message |
| --- | --- | --- | --- |
| GoTrue, duplicate email at `signUp` | 422 · `user_already_exists` | no | "That email address is already registered. Try signing in instead." — the same string as `JV102`, deliberately: one message, two sources, one remedy |
| GoTrue, wrong password or unknown email at `signIn` | 400 · `invalid_credentials` | no | "Email address or password is incorrect." — identical for both cases, which is what R4.7 requires |
| GoTrue, any exception from `on_auth_user_created` | 500 · "Database error saving new user" | no | "We could not complete your registration. Please check your details and try again." |
| GoTrue, password shorter than 8 characters | 422 · `weak_password` | no | "Please choose a password of at least 8 characters." |
| PostgREST, expired or missing JWT | 401 · `PGRST301` | no | "Your session has expired. Please sign in again." — followed by `signOut()` |
| Storage, policy refusal on a `kyc` write | 403 | no | "That upload was refused. Check the file is a JPEG, PNG or PDF under 5 MB, and that you have fewer than 10 documents stored." |
| Network or DNS failure, Supabase unreachable | no response | **yes** | "We could not reach Jeevon just now. Please check your connection and try again." |
| Anything unmapped | any | no | "Something went wrong. Please try again, and contact Jeevon support if it keeps happening." |

The GoTrue 500 row is the cost Decision 2 priced and accepted: an exception raised inside the
`auth.users` trigger is wrapped by GoTrue, so `JV100`, `JV101`, `JV102` and `JV104` never reach the
browser with their own text. The mitigation is unchanged from that decision — every failure a real
registrant can hit is pre-checked before `signUp`, by `validate_sponsor` for the sponsor, by the
form's `validate()` for the field formats, and by GoTrue's own 422 for a duplicate email. The codes
are still in the table because they are what a developer reads in the Postgres log, and because the
SQL-level tests assert on them directly.

### How the UI surfaces each class

One module, `src/lib/errors.js`, exports `messageFor(error)`. It reads `error.code` (and `error.hint`
for the two faces of `JV210`), looks the code up in a frozen map, and falls through to the generic
string. It never inspects `error.message`. Every call site then routes the message to one of five
places, following the conventions `OrderForm.jsx` already establishes:

| Class | Codes | Where it appears |
| --- | --- | --- |
| Field-scoped | `JV100`, `JV101`, `JV240`, `JV300`, and every client-side `validate()` failure | the inline `<p>` beneath the field, linked by `aria-describedby={id + '-error'}` with `aria-invalid` on the control, and `focusFirstError` moves focus to it — the `Field` component already does all of this |
| Form-scoped | `JV210`–`JV213`, `JV220`–`JV221`, `JV230`–`JV232`, `JV241`–`JV242`, `JV250`, `JV301`, `JV310`, `JV311`, `JV003`, and every storage and network failure | the `role="alert"` panel at the top of the form, `AlertIcon` plus `border-blush-200 bg-blush-50` — the same markup as `OrderForm`'s `submitError` block |
| Success | — | the `aria-live="polite"` region, `CheckCircleIcon` plus `border-sage-200 bg-sage-50`, as `OrderForm`'s success panel does |
| Authorisation, in place | `JV002`, `42501`, storage 403 | a panel rendered where the content would have been. No redirect, no sign-out, session kept — which is R2.4's requirement for `/admin` and the right behaviour everywhere else |
| Session-fatal | `JV004`, `PGRST301` | nothing is shown in the form. `onJvError` signs the session out and redirects to `/login`, where the R2.9 blocked message or the expired-session notice renders |

Both panels live in the same `aria-live` wrapper the order form uses, so a screen reader hears the
outcome of a submit without the user hunting for it. Unexpected errors are additionally
`console.error`'d with the raw object, matching the existing `'[Jeevon] Could not save the order to
Supabase:'` convention, so the code and detail survive into a bug report.

**Retry behaviour is manual, by design.** The three retryable codes — `JV003`, `JV104`, `JV311` — all
surface with a message that asks the member to try again, and none triggers an automatic retry in the
browser. Automatic retry on `JV311` would be defensible, since a re-resolve genuinely is likely to
succeed, but an activation is the one operation where a silent retry loop is the worst possible
behaviour if the diagnosis is ever wrong: the member cannot tell how many PINs they just spent. The
retries that *do* happen automatically are the bounded ones inside the functions, where the
transaction makes them safe — 5 slot re-resolutions in `activate_member`, 5 `member_code` attempts in
`register_member`, and a whole-batch retry in `admin_generate_pins`. Each exhausts into a distinct
code (`JV311`, `JV104`) rather than into a generic failure, so "we retried and gave up" is
distinguishable from "it failed once".

---

## Testing Strategy

The project has no test suite today. What it gets is three suites with three different jobs, because
the risks are in three different places: pure logic in Node, guards and rendering in a DOM, and
invariants in Postgres. Most of the value is in the third.

### Tooling

Every version is exact. Nothing is added that the existing stack can already do.

| Package | Version | Why it earns a place |
| --- | --- | --- |
| `vitest` | `5.1.0` | Reuses `vite.config.js` as-is, so tests resolve modules, JSX and Tailwind exactly as the build does. Jest would need a second transform pipeline for the same code. Its peer range is `vite ^6.4.0 \|\| ^7.0.0 \|\| ^8.0.0`, and the project is on Vite `8.3.4`. |
| `@vitest/coverage-v8` | `5.1.0` | Vitest pins this peer to its own exact version; any other value fails install. V8 coverage needs no instrumentation pass. |
| `jsdom` | `29.1.1` | The DOM for the guard and component suites. This is the newest release whose engine range (`^20.19.0 \|\| ^22.13.0 \|\| >=24.0.0`) the project's Node floor already satisfies; `jsdom` 30 and 31 demand `^22.22.2`, which would raise the floor for no feature these tests use. |
| `@testing-library/react` | `16.3.3` | React 19 is in its peer range (`^18.0.0 \|\| ^19.0.0`). Renders through the real reconciler, which is what makes the `inactive`-member guard case meaningful rather than a mock returning a string. |
| `@testing-library/dom` | `10.4.2` | A declared peer of the above; pinned explicitly so a transitive bump cannot change query behaviour. |
| `@testing-library/user-event` | `14.6.8` | Real focus, tab order and typing. `focusFirstError` and the `aria-describedby` wiring cannot be tested by firing synthetic `change` events. |
| `@testing-library/jest-dom` | `7.0.1` | `toHaveAccessibleDescription`, `toBeInvalid`, `toHaveFocus` — the assertions the accessibility claims in this design actually need. |
| `fast-check` | `4.10.2` | The property runner. Properties are declared `fc.assert(fc.property(...), { numRuns: 100 })`, and its command-based model testing (`fc.commands`) is what makes Property 9 possible. Shrinking is the feature that matters: a failing placement counterexample has to be small enough to read. |
| `pg` | `8.23.1` | The SQL suite talks to Postgres directly. This is not a preference: the concurrency tests need two connections holding two open transactions with a controlled interleaving, and `supabase-js` has no way to express that. It is also how the trigger and CHECK tests exercise the service-role path R1.15 names. |
| `@faker-js/faker` | `10.6.0` | Legible dummy data for the R16.12 walkthrough, which a human reads at the review pause. It generates *demonstration* data only — every input a property quantifies over comes from a `fast-check` arbitrary, never from faker, because faker is random without being adversarial. |

Two consequences recorded rather than discovered later. `vitest@5.1.0` declares
`node: ^22.12.0 || ^24.0.0 || >=26.0.0`, so `package.json`'s `engines.node` moves from `>=20` to
`>=22.12.0`; `.nvmrc` stays at `22` and Cloudflare's build keeps picking Node 22, so nothing about
deployment changes. And the Supabase CLI is **not** added as a dependency: the local stack is already
started the way `README.md` step 4 documents it, and the suite invokes `npx supabase` when it needs a
reset.

### Layout and how each suite runs

```
tests/
  unit/        node        pure functions: validate, errors, referral, format, the spillover model
  dom/         jsdom       AuthProvider, the three guards, forms, tree vacancy rendering, aggregates
  db/          node        Postgres: invariants, triggers, RLS, RPCs, concurrency, migration
  model/                   the spillover reference implementation, imported by unit and db
  fixtures/                tree builders, session helpers, the truncate reset
scripts/
  verify-phase-1.mjs       the R16.12 walkthrough; also imported by tests/db/e2e-phase-1.test.js
  check-bundle-budget.mjs  the 108 kB gzipped ceiling on the initial chunk
```

```json
"scripts": {
  "test":        "vitest --run",
  "test:unit":   "vitest --run --project unit --project dom",
  "test:db":     "vitest --run --project db",
  "verify:phase1": "node scripts/verify-phase-1.mjs"
}
```

No script starts a watcher. `--run` is explicit everywhere so no invocation can block a build.

The `db` project runs with `fileParallelism: false`. Two reasons, and only the second is about speed:
the concurrency tests need deterministic control of who holds which row lock, and the invariant tests
assert global counts (Property 8) that a parallel file would perturb. Isolation inside a file is a
transaction that is rolled back at teardown — except for the files that must observe real commits,
which instead reset with

```sql
truncate public.members, public.epins, public.pin_history, public.pin_requests,
         public.wallet_transactions, public.member_lookup_log, auth.users cascade;
```

`members.auth_user_id` is `ON DELETE RESTRICT`, so `auth.users` cannot be truncated on its own — the
list is in dependency order for that reason. Because that statement is destructive, every file in the
`db` project begins with a guard that reads the connection's host and **refuses to run unless it is
`127.0.0.1` or `localhost`**. The suite cannot be pointed at a deployed database by accident.

`public.products` and `public.orders` are absent from that list on purpose: the SQL suite never
touches the storefront's tables, which is the same discipline that makes R3.12 true of the migration.

### Property verification

Every correctness property is verified by exactly one property-based test, tagged so the test and the
design cannot drift apart:

```js
// Feature: jeevon-mlm-phase-1, Property 4: For any set of placement writes, including two
// committed concurrently, no two members rows hold the same (placement_parent_id, leg) pair...
fc.assert(fc.property(arbTree(), arbSponsor(), arbLeg(), async (tree, sponsor, leg) => { ... }),
  { numRuns: 100 })
```

The `Guarded by` column repeats the classification from the property enforcement map under
[Security model](#security-model). Nothing below reclassifies a property: where that map says a
property's only enforcement is a test, this says so too, in the same words.

| # | Suite | How it is verified | Guarded by |
| --- | --- | --- | --- |
| 1 | `db` | Generate *n* members each owning one `unused` E-PIN, activate all, assert a bijection between `used` E-PINs and rows with a non-null `activated_pin`, and that `used_by` matches on every pair. Plus the same-PIN concurrency test below. | database; the test proves the mechanism |
| 2 | `db` | For each of four write paths — direct `UPDATE` as owner, member session, `admin_set_member_status`, a `register_member` payload carrying `status: 'active'` — attempt to reach `active` with no consumed PIN and assert rejection with `JV124` or a CHECK violation. | database |
| 3 | `db` | Generate an arbitrary combination of `status` and the four shape columns being null or not; assert the insert succeeds exactly when a three-line JS predicate says the shape is legal. | database |
| 4 | `db` | Arbitrary tree, arbitrary activation order; assert `(placement_parent_id, leg)` is unique across rows of every status, including `blocked` ones. Plus the same-slot concurrency test below. | database |
| 5 | `db` | Arbitrary parent chains; assert every write that would close a loop is rejected with `JV123`. Then, as the owner, disable `members_no_placement_cycle`, insert a deliberate cycle, re-enable it, and assert `resolve_placement` returns `JV310` and `get_downline` returns rows rather than hanging. That trigger-disabling fixture is the only part of the suite that needs superuser, which is another reason the suite is local-only. | database |
| 6 | `db` | Arbitrary new `sponsor_id` values against a committed row; assert `JV11x` and that the committed value is unchanged. | database |
| 7 | `db` | For every definition of "activated" the trigger uses, assert a changed `placement_parent_id` or `leg` is rejected **and** that writing the identical committed value is permitted. The second half is the one an implementation gets wrong. | database |
| 8 | `db` | Asserted after every command of the model-based run: `count(members where activated_pin is not null) = count(epins where status = 'used')`. | **derived + test** |
| 9 | `db` | Model-based, described in full below. | **test only** |
| 10 | `db` | Arbitrary tree, sponsor and leg; call `resolve_placement` twice with no intervening write and assert the two results are equal. | **test only** |
| 11 | `db` + `unit` | Format and uniqueness come from the CHECK and the UNIQUE index, asserted directly. Gaplessness is asserted by the registration test below, which interleaves a failing registration between two successful ones and requires the two committed codes to be consecutive. | database for format and uniqueness, **test only** for gaplessness |
| 12 | `db` | Generate 500 PINs in one batch; assert every `pin_code` is exactly ten digits and all are distinct, then repeat across batches. | database |
| 13 | `db` | Snapshot every column of the selected rows and the table's row count before the move; assert afterwards that `owner_member_id` is the only column that differs anywhere and the count is unchanged. On the failure path assert no selected row changed and that the reported ineligible set equals the computed one. | database for status and immutable columns, **test only** for "nothing else changed" |
| 14 | `db` | After every status or owner change in the model-based run, assert exactly one `pin_history` row exists with the matching action. Separately, attempt `UPDATE` and `DELETE` on `pin_history` as `anon`, `authenticated` and `postgres` and assert `JV122` for each. | database |
| 15 | `db` | All sixteen ordered `status` pairs plus the four no-op rewrites; the oracle is the three-element allowed-transition set. Then assert `used_by` and `used_at` cannot be changed once non-null. | database |
| 16 | `db` | Inject a failure at each step of each RPC and assert zero residue: no auth user and no `members` row for a failed registration, unchanged member and E-PIN columns and no `pin_history` row for a failed activation, no `epins` row and an unchanged request status for a failed approval. | database |
| 17 | `db` | Fuzz the registration payload with `placement_parent_id`, `leg`, `status`, `member_code` and `auth_user_id` keys holding arbitrary values; assert the resulting row is `inactive` with null placement every time. | database |
| 18 | `db` | Two real member sessions on the anon key, described below. | database |
| 19 | `db` | For each excluded operation, compare the full response — rows, `error`, `status`, `count` — for an existing invisible row against a UUID that matches nothing, and assert the two responses are identical. Then assert a forbidden column in the target list yields `42501` identically for the caller's own row, another member's row and a non-existent row. | database |
| 20 | `db` | Hostile lookup inputs from a `fast-check` arbitrary: prefixes, `JEE1000%`, `_EE100001`, `JEE.*`, `JEE100001' or '1'='1`, a comma-separated list, a range, and non-ASCII. Assert at most one record, a record only on a complete exact match, and that the returned object's keys are exactly `member_code`, `full_name`, `is_active`. | database |
| 21 | `db` | Arbitrary tree; assert `get_downline` returns exactly the `active` subtree with correct depths, zero rows for a root outside the caller's subtree, zero rows for an `inactive` caller, zero rows with no session, and the full subtree for an administrator with any root. | database |
| 22 | `unit` + `dom` | Compute every displayed figure from a generated row set with an independent reducer and assert the rendered text matches. | **test only** (UI arithmetic) |
| 23 | `unit` + `dom` | Arbitrary transaction sets; assert the rendered balance equals the sum, that an empty set renders the zero-rupee string, and that no other input reaches the calculation. | **test only** (UI arithmetic) |
| 24 | `db` | For each constrained field, generate a value, run `validate()` in-process and evaluate the matching CHECK expression in Postgres, and assert the two verdicts agree. A disagreement in either direction fails. | **test only** — and that is the point: it detects drift between two independently written rule sets |
| 25 | `dom` | Table-driven cross product of every declared path against six session kinds — none, restoring, `inactive`, `active`, `blocked`, administrator — asserting the rendered outcome against the path's declared access class. The `blocked` cases additionally assert `signOut` was called. | test for the guard, database for the data |
| 26 | `dom` | Arbitrary guarded path and query string; assert the redirect to `/login`, that the next successful sign-in lands on exactly that path and search, and that a second sign-in lands on `/dashboard` instead. | **test only** |
| 27 | `db` | Arbitrary member in each reachable status; block then unblock and assert the restored status, with `placement_parent_id`, `leg` and `activated_pin` asserted unchanged at all three points. | database for the retention, **test only** for the status choice |
| 28 | `db` | Arbitrary submission sequences plus the concurrent pair below; assert at most one `pending` row at every point and that an admin action on a non-`pending` request changes nothing. | database |
| 29 | `dom` | Arbitrary tree; compare the set of nodes rendered as vacant against the set of (active member, leg) pairs no active member occupies, including the root-with-no-downline case that must render exactly two. | **test only** (UI derivation) |
| 30 | `db` | Described below. | **test only** (the guards are a convention a future edit could break) |

### Concurrency tests

These are mandatory, and they are written to be **deterministic rather than timing-based**. No sleeps,
no racing threads hoping to collide. Each one drives two `pg` connections through an interleaving by
hand, which is also the only way to prove that the specific mechanism Decision 1 relies on — the
READ COMMITTED `EvalPlanQual` recheck — is the thing doing the work.

**Two activations of the same E-PIN yield exactly one active member (R12.5, Property 1).**

```
T1: BEGIN; select activate_member($pin);        -- holds the epins row lock, does not commit
T2: BEGIN; select activate_member($pin);        -- blocks on T1's row lock
T1: COMMIT;                                     -- T2 unblocks, re-evaluates its WHERE, matches nothing
T2: <read the error>; ROLLBACK;
```

Assertions: `epins.status = 'used'` with `used_by` set once; exactly one `members` row references that
`activated_pin`; T2's error code is `JV210` or `JV220`; exactly one `pin_history` row with action
`used`. The test then repeats the interleaving with T1 rolling back instead of committing, and asserts
that T2 now **wins** — which is the other half of Decision 1's correctness argument and the half an
implementation is most likely to break by adding a pre-emptive existence check.

**Two activations racing for the same slot yield one placement and one re-resolve (R15.8, Property 4).**
Two different members share a sponsor and an intended leg, and each owns their own E-PIN.

```
T1: BEGIN; resolve_placement(sponsor, leg) -> (sponsor, leg); UPDATE members ... ;   -- not committed
T2: BEGIN; resolve_placement(sponsor, leg) -> (sponsor, leg);                        -- same slot
T2: UPDATE members ...                                        -- blocks on the unique index
T1: COMMIT;                                                   -- T2 gets 23505, re-resolves
```

Assertions: both members end `active`; their slots are distinct; both are inside the sponsor's chosen
leg; the second member's `placement_parent_id` is the first member (depth-first extreme leg, R15.5);
exactly two E-PINs are `used`; and the re-resolve happened inside the RPC, so neither caller saw a
`23505`. A variant drives the retry to exhaustion and asserts `JV311`.

**Two simultaneous registrations yield two distinct Member IDs (R16.3, Property 11).** Two connections
call `register_member` concurrently. The advisory transaction lock serialises them, and the observable
consequence is the assertion: two distinct codes, both matching `^JEE[0-9]{6}$`, and **consecutive** —
consecutiveness is what distinguishes the advisory lock from an unlocked `max()+1` that merely avoided
a collision. A third case covers gaplessness directly: register successfully, then fire a registration
that fails after the lock is taken (an invalid sponsor), then register successfully again, and assert
the two committed codes are consecutive. That case is the one a sequence-based implementation fails,
and it is the reason Decision 3 chose the lock.

A fourth, for Property 28: two concurrent `create_pin_request` calls from one member leave exactly one
`pending` row, and the loser gets `JV241`.

### The model-based test for spillover (Property 9)

This is the most valuable test in the suite, for the reason the Security model already states: an
incorrect-but-legal placement is the one class of bug no constraint can catch, and it becomes
permanent the moment it commits.

`tests/model/spillover.js` holds an independent reference implementation — a plain
`Map<id, { left, right, status }>` and a ten-line `resolve(sponsor, leg)` that walks the chosen leg
until it finds a vacancy. It shares no code with the SQL, which is the entire point; a model that
imported the implementation would prove nothing.

`fc.commands` then drives both at once:

| Command | Real system | Model |
| --- | --- | --- |
| `Register(sponsorIndex, leg)` | `register_member` | add a node with a sponsor and an intended leg, no placement |
| `Activate(memberIndex)` | allocate a PIN, then `activate_member` | `resolve(sponsor, intendedLeg)` and record the slot |
| `Block(memberIndex)` | `admin_set_member_status` | mark `blocked`, keep the slot occupied |
| `Unblock(memberIndex)` | `admin_set_member_status` | restore the prior status |

After every `Activate`, the test asserts the database's chosen `(placement_parent_id, leg)` equals the
model's prediction. At the end of each run it asserts the whole parent and leg relation matches
node-for-node, and that Property 8's count equality holds. `Block` and `Unblock` are in the command
set because R1.3 and R15.6 disagree in an interesting way — a `blocked` member still occupies a slot
but is not counted as an occupant when deciding vacancy — and that interaction is exactly what a
hand-written example would forget to cover.

Configuration: `numRuns: 100` with `maxCommands: 25`, in the `db` project only. The seed is printed on
failure so the counterexample replays exactly, and fast-check shrinks the command list, which is what
turns "something went wrong after 25 operations" into "register, register, activate, activate".

A cheaper companion covers Property 10 and most of 9's surface without the command machinery: generate
a tree of up to 40 nodes directly, insert it, and compare `resolve_placement` against the model for
*every* (node, leg) pair, twice, asserting equality both against the model and between the two calls.

### The R16.12 dummy-data walkthrough

R16.12 requires an end-to-end verification — register, allocate, activate, confirm placement — that is
executable **before any dashboard interface exists**. It is therefore a script, not a test that
happens to also print things.

`scripts/verify-phase-1.mjs` exports `runPhase1Verification()` and has two entry points:

- `npm run verify:phase1` runs it for a human and prints a numbered trace, each step with the SQL
  result that justifies it, ending in a PASS/FAIL summary and a non-zero exit on any failure. This is
  what the owner is shown at a review pause.
- `tests/db/e2e-phase-1.test.js` imports the same function and asserts the returned report contains no
  failures. One implementation, two callers, so the demonstration and the regression test cannot
  diverge.

Steps, in order:

0. Refuse unless the target host is local.
1. Apply the Phase 1 migration, then apply it again, and diff the catalogue (Property 30).
2. Seed the administrator into `admin_users`, and seed the network root.
3. Register three members through `supabase.auth.signUp` with the **anon key** — the real GoTrue path,
   so `on_auth_user_created` and `register_member` are genuinely exercised. Print the three Member IDs
   and assert they are consecutive, `inactive`, and hold null placement.
4. `admin_generate_pins(3)` in an administrator session; print the `batch_id`. Then
   `admin_allocate_pins` one PIN into each member's wallet; print the resulting `pin_history` rows.
5. `activate_member` as each member in turn; print `member_code`, the placement parent's `member_code`
   and the leg returned.
6. Assert the resulting shape: for an all-left run, member 2 under member 1's left leg and member 3
   under member 2's, which is depth-first extreme leg. Assert `get_downline` from the root returns the
   chain at depths 0, 1, 2.
7. Assert the invariants by query: used-PIN count equals placed-member count, no duplicate slot, no
   cycle, one `pin_history` row per lifecycle event.
8. Assert four rejections, each printed with its error code: a second activation of the consumed PIN;
   an `UPDATE` of `sponsor_id`; an `UPDATE` of `status` from a member session; an `UPDATE` of
   `pin_history`.

Steps 0–3 and 8's last three rejections run at the end of Group A. Steps 4 onwards need
`admin_generate_pins` and `admin_allocate_pins` from Group B and `activate_member` from Group C, so
until those exist the script reports them as SKIPPED with the reason named, rather than passing
vacuously. That staged behaviour is what makes it runnable before the dashboard — and before most of
the backend.

### RLS isolation tests

`tests/db/rls.test.js` is written the way an attacker would hold the system: **two real member
sessions, both on the anon key.** The service role appears nowhere in it.

Setup creates two members through the real `signUp` path, then builds two independent clients:

```js
const clientFor = (storageKey) =>
  createClient(URL, ANON_KEY, { auth: { persistSession: false, storageKey } })
```

Distinct `storageKey`s because two clients sharing one storage slot would overwrite each other's
session and the test would silently check one member twice. `persistSession: false` here is a test
concern only and does not contradict the production setting.

Assertions, for A against B:

- `from('members').select('*')` returns exactly one row, A's.
- The same select filtered on B's `id`, B's `member_code` and B's `email` returns `[]` with
  `error === null` — three filters, because R5.2 says "regardless of the filter".
- `epins`, `pin_history`, `pin_requests` and `wallet_transactions` return only A's rows, and `[]` when
  A owns none.
- A third client with the anon key and **no session** returns `[]` from all six tables and an error
  from every `INSERT` (R5.13).
- `admin_users` returns `[]` to A without an error, and `rpc('is_admin')` returns `false` (R5.12).
- A's `UPDATE` of B's row naming only editable columns reports zero rows and no error; A's `UPDATE`
  naming `status` returns `42501` — and the same `42501`, byte-identically, for A's own row, B's row
  and a random UUID (Property 19).
- `rpc('get_downline', { p_root: <B's id> })` returns `[]`.
- After an administrator blocks A, A's **existing** client — same session, same JWT — returns `[]`
  from all five member-facing tables and `JV004` from `activate_member`, `transfer_pins` and
  `create_pin_request` (R5.17, Decision 8 layer 1).

The service role is used by exactly one fixture, on a separate connection, to truncate between files,
and a test asserts that `process.env.SUPABASE_SERVICE_ROLE_KEY` is not passed into any client under
test. Running these checks as the service role would make them pass unconditionally, since the service
role bypasses RLS — which is why the restriction is asserted rather than merely intended.

Storage isolation is tested the same way, with raw `fetch` against the Storage API rather than the
upload component, so the browser-side checks are genuinely bypassed (R6.2): an upload into another
member's prefix, a path containing `..`, a leading separator, a 6 MB file, an `.exe`, and an eleventh
file each fail; a legitimate upload succeeds and flips `kyc_status` to `submitted`; an administrator's
300-second signed URL serves the object and then stops serving it (R6.5).

### Migration idempotency (Property 30)

`tests/db/migration-idempotency.test.js`:

1. Apply the migration. Insert marker rows into every Phase 1 table.
2. Snapshot the schema: `information_schema.columns` (name, type, nullability, default),
   `pg_constraint` with `pg_get_constraintdef`, `pg_indexes.indexdef`, `pg_trigger`, `pg_policies` and
   `pg_proc.prosrc` hashes, restricted to `public` and `storage` and ordered deterministically.
3. Apply the migration a second time. Assert it completes without error.
4. Snapshot again and assert the two snapshots are identical.
5. Assert every marker row is unchanged.
6. Snapshot `products` and `orders` separately — columns, constraints, indexes, policies and row
   counts — before and after, and assert identical (R3.12).
7. Run the administrator seed twice and assert `admin_users` holds exactly one row (R4.5).

### What is not property-tested, and why

For a fair amount of Phase 1, property-based testing is the wrong tool, and pretending otherwise would
produce expensive tests that find nothing:

| Area | Test kind |
| --- | --- |
| The landing page's rendered output after the `Field` extraction | snapshot test on the full render — the guard for the R2.2 claim |
| Form field inventory and required-field set (R14.1, R14.2) | one unit test asserting 22 fields present and exactly 6 required |
| Copy: banners, empty states, the disabled Withdraw control, the "registration is free" statement | example-based DOM assertions |
| Bucket configuration, the access-token hook, email-confirmation off, JWT expiry | smoke tests, single execution |
| CSV export shape | one example per export |
| `R15.11` depth-50 under 2 seconds, `R17.9` 1,000 members under 3 seconds | timed integration tests against generated fixtures, asserted once |
| Initial chunk size | `scripts/check-bundle-budget.mjs` at build time, not a test |

Coverage is not given a global threshold, because a number averaged over the whole tree rewards
testing the easy files. Instead three places are held at 100% branch coverage, and they are the three
that properties quantify over: `src/lib/validate.js`, `src/lib/errors.js`, and the two guard
components.

---

## Build sequencing for Group A

Group A is one migration file, not four. R3.1 requires a single migration and the
[Data Models](#data-models) section names it: `supabase/migrations/20261101000000_mlm_phase_1.sql`.
So A1–A4 are the order of **blocks inside that file**, and the review unit is the file. That
distinction matters because Postgres imposes most of the ordering itself: a policy cannot be created
before the function it calls, a trigger cannot be created before its function, and `members` must
exist before the `activated_pin` foreign key can be added by `ALTER TABLE` (R3.9).

### Order inside the file, and what forces it

| Block | Contents | Depends on |
| --- | --- | --- |
| A1 — schema | `members`, `epins`, `pin_history`, `pin_requests`, `wallet_transactions`, `admin_users`, `member_lookup_log`; every CHECK; the guarded `ALTER TABLE` for `members.activated_pin`; every index including `members_slot_unique`, `members_activated_pin_unique` and `pin_requests_one_pending_per_member` | `pgcrypto`, already enabled by the existing migration |
| A2 — auth and roles | the five security-definer helpers; `register_member`; `on_auth_user_created` and its trigger on `auth.users`; `auth_access_token_hook`; `session_state`; every invariant trigger on `members` and `epins`; the `admin_users` seed | A1 — the helpers read `members` and `admin_users`, and `register_member` inserts into `members` |
| A3 — RLS | `alter table ... enable row level security` on all seven tables; every policy; the table and column `GRANT`s and `REVOKE`s of Decision 5; `EXECUTE` grants and revokes on every function | A1 for the tables, A2 for `is_admin()`, `current_member_id()` and `is_blocked()`, which the policies call by name |
| A4 — KYC storage | the `kyc` bucket with its server-side size and MIME limits; `kyc_object_count`; the four `storage.objects` policies; the `kyc_object_submitted` trigger | A1 for `members.kyc_status`, A2 for `is_admin()`, A3 for the policy conventions |

The helpers live in A2 rather than A3 even though they exist for A3's benefit, because a policy
referencing a missing function fails at `CREATE POLICY` time. Column `GRANT`s sit in A3 immediately
beside the policies, which is not a Postgres requirement — it is so that the privilege layer and the
row layer, whose evaluation order is the whole of Decision 5, can be reviewed in one place.

### Two sequencing questions for the reviewer

Both are forced consequences of the frozen invariants rather than open design choices, and both need a
yes at the Group A pause before Group B starts.

**The network root cannot be `active`.** `members_active_shape` requires a non-null
`placement_parent_id` for any `active` row, and `members_not_own_parent` forbids a row being its own
parent. No member can therefore be both `active` and parentless, so the tree is anchored by a seeded
root member that stays `inactive` for ever: no sponsor, no placement, no consumed PIN, invisible in
every tree view (`get_downline` returns zero rows for an `inactive` caller, R17.6), and used only as
the node every placement walk starts from. The consequence to confirm is in `register_member`: R14.6
and R15.2 require a sponsor to be `active`, so the sponsor check must exempt this one row — the unique
row with a null `sponsor_id` — or the very first real distributor cannot register. The alternative is
to relax `members_active_shape`, which would weaken Property 3 for every row to accommodate one.

**One write path must be allowed to change `status`.** `members_immutable_columns` freezes `status`
against every caller, including a security-definer function (that breadth is the point — Decision 5
calls it "covering write paths where column grants do not apply"). But `activate_member` has to set
`active` and `admin_set_member_status` has to set `blocked`. The trigger therefore needs one sanctioned
escape, and it is a transaction-local flag rather than a role check:
`set_config('jeevon.status_write', 'on', true)` as the first statement of the two functions allowed to
do it, and the trigger permits a `status` change only while that flag is set. It is local to the
transaction, so it cannot leak; it is set in exactly two places, so the audit is two `grep` hits; and
R16.10's "the Activation_Service is the only path that sets a row to `active`" stays structurally true
rather than conventionally true.

### What is demonstrable at the end of Group A

The owner will be shown a terminal session, not a UI. Six things, each with its SQL output:

1. **Idempotency.** `supabase db reset`, the Phase 1 file applied twice, the catalogue diff empty, and
   `products` / `orders` columns, constraints, indexes, policies and row counts identical before and
   after (Property 30, R3.10, R3.12).
2. **The invariants rejecting bad writes**, each statement printed with its error. An `active` row with
   no placement → `members_active_shape`. A second row into an occupied slot → `members_slot_unique`.
   Two rows referencing one `activated_pin` → `members_activated_pin_unique`. `update members set
   sponsor_id = ...` → `JV11x`. `update epins set status = 'unused' where status = 'used'` → `JV121`.
   `update pin_history set note = 'x'` → `JV122`. A placement update closing a loop → `JV123`. And the
   same `active`-with-no-PIN attempt re-run **as the service role**, still rejected, which is the
   observable form of R1.15.
3. **A member cannot read another member's rows.** Two real member sessions on the anon key, side by
   side: A's `select * from members` returns one row; the same select filtered on B's `id`, B's
   `member_code` and B's `email` returns zero rows **and no error**; `epins`, `pin_history`,
   `pin_requests` and `wallet_transactions` return only A's rows; a third client with the anon key and
   no session returns zero rows from all six tables. Then the Decision 5 pair: A's update of B's row
   naming only editable columns reports `0 rows` with no error, while naming `status` returns `42501` —
   the identical error for A's own row, for B's row and for a UUID that matches nothing.
4. **Roles.** `is_admin()` true for the seeded owner, false for both members and false with no session
   at all; `admin_users` returns zero rows to a member without raising.
5. **Blocking kills data access immediately.** Set A to `blocked`, then re-run A's *existing* session —
   same JWT, no re-authentication — and watch all five member-facing tables return zero rows and every
   member RPC return `JV004`. This is Decision 8's layer 1, and it is the layer that actually protects
   the data; layers 2 and 3 are UI and token concerns that Group A cannot show.
6. **KYC storage, with the browser bypassed.** Raw `fetch` against the Storage API: an upload into
   one's own prefix succeeds and flips `kyc_status` from `pending` to `submitted`; an upload naming
   another member's prefix, a path containing `..`, a 6 MB file, an `.exe` and an eleventh file each
   fail; an administrator's signed URL serves the object and stops serving it 300 seconds later.

Registration is also demonstrable, which is easy to miss: `register_member` and
`on_auth_user_created` are A2 work because R4.2 requires them, so `npm run verify:phase1` runs its
first four steps at this pause — migration applied twice, admin and root seeded, three members
registered through the real GoTrue endpoint with consecutive Member IDs and null placement, and the
gapless case where a failing registration between two successes leaves no hole. The function ships
whole in A2 because shipping half a function is not a thing; what Group C adds around it is the form
(C1) and the end-to-end verification (C3), not the function.

### What Group A cannot demonstrate

| Not shown | Needs | Why |
| --- | --- | --- |
| E-PIN generation and allocation | B1, B2 | `admin_generate_pins` and `admin_allocate_pins` are Group B functions. Until they exist, `epins` rows can only be inserted by hand, which proves the constraints but not the service. |
| Activation and placement, so the whole second half of R16.12 | C2, C3 | `activate_member` and `resolve_placement` are Group C. Properties 1, 4, 9, 10 and 17 therefore have no running subject at the Group A pause — their tests exist and are skipped with the reason printed, not silently absent. |
| Transfer, requests, approval | B4, B5 | same reason |
| Block and unblock as an operation | E2 | Demonstration 5 above sets `status` with a direct `UPDATE` under the sanctioned flag, not through `admin_set_member_status`, which is Group E. The policy behaviour is what is on show; the administrative action is not. |
| Every route, guard and screen | the frontend tasks | Group A touches no file under `src/`. The two required edits — `main.jsx` and `src/lib/supabase.js` — belong to the routing task, not here. |
| Layers 2 and 3 of session revocation | the dashboard shell, and a dashboard setting | The 30-second poll needs a mounted shell; the access-token hook can be created in A2 but only takes effect once it is selected in the Supabase dashboard, which is a deployment step. |

### Deployment changes required before Phase 1 can run in production

None of Group A reaches the live site until these are done. `.env.example` points at
`http://127.0.0.1:54321`, and a page served over HTTPS cannot call an `http://` endpoint — the browser
blocks it as mixed content. This list is a precondition for Group A sign-off, not a later chore.

| Change | Detail |
| --- | --- |
| A publicly reachable HTTPS Supabase | A Supabase Cloud project, or a self-hosted instance behind a real certificate. Nothing else on this list can be verified without it. |
| `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` set as Cloudflare **build** variables | Vite inlines `VITE_*` at build time, so a change needs a redeploy. The anon key is public by design; the service-role key must never appear in a `VITE_` variable, in `.env`, in CI or in the bundle. |
| Email confirmation **off** | R4.12 — a new member signs in immediately with the submitted password. |
| Site URL and redirect allow-list | Site URL set to the production origin, and `https://<domain>/forgot-password` added to the allow-list, because the recovery link lands there rather than on a `/reset-password` route that R2.1 does not permit (conflict 5). |
| Password minimum length 8, recovery link expiry 3600 s | R14.11 and R4.8. |
| The custom access token hook enabled | Pointed at `public.auth_access_token_hook`, with `EXECUTE` granted to `supabase_auth_admin`. Created in A2, but inert until selected in the dashboard — Decision 8's third layer. |
| The `kyc` bucket created private, with limits | 5,242,880 bytes and the three MIME types, set on the bucket so they hold regardless of the client (R6.2, Decision 10). |
| The first `admin_users` row seeded | Run once by the owner in the Studio SQL editor. This is the one service-role use in the whole design, and it is a human action inside Supabase's own authenticated dashboard (Decision 12). |
| The network root seeded | One `inactive` member row with a null `sponsor_id`, per the first sequencing question above. Nothing can register until it exists. |
| `public/_headers` — only if the CSP is enabled | The commented-out template already has a `connect-src 'self' https://<your-supabase-host>` placeholder. It must name the Supabase origin, or every API call from the live site is blocked. No change is needed while the CSP stays commented out. |

---

## Phase 2 readiness

Phase 1 takes joinings only: no commission, no BV or points, no payout, and a Wallet that is a
read-only placeholder with no rows and no write path (R5.10, boundary 4). **No commission logic is
designed here.** What follows is only the claim that none of it will require reshaping these tables,
and the evidence for that claim.

### What Phase 2 will need, and where it already is

**The sponsor and placement relationships are separate columns.** `sponsor_id` is fixed at
registration and immutable thereafter (R1.6, Property 6); `placement_parent_id` and `leg` are written
at activation and immutable thereafter (R1.7, Property 7). Both are indexed independently
(`members_sponsor_idx`, `members_placement_parent_idx`). A sponsor commission is a walk over the first
relation; binary or pair matching is a walk over the second. Collapsing them into one column — which is
the single most common way an MLM schema is got wrong — would have made one of those two plans
impossible to compute at all, and unrecoverable after the fact, because the discarded relationship is
not reconstructible from the surviving one. Keeping them apart means Phase 2 adds queries, not columns.

**`wallet_transactions` is already shaped for credit rows.** `member_id` NOT NULL, `type` CHECK in
(`credit`, `debit`), `amount numeric(12,2)` CHECK `<> 0`, `note`, `created_at`, and
`wallet_transactions_member_idx`. A commission credit is one `INSERT` with `type = 'credit'`; nothing
about the table's shape changes. Phase 2 adds a write path — a security-definer crediting function,
since R5.10 deliberately grants no INSERT policy to anyone — and almost certainly two nullable columns
saying *which* event produced the credit (a run id and a source reference). Both are additive and
neither rewrites an existing row, because there are no existing rows. And because the balance is
specified as a pure sum of stored amounts (Property 23, R21.7), the Wallet UI starts displaying real
numbers the moment rows appear, with no change to the component at all.

**`epins.amount` is the business-volume anchor.** Every activation consumes exactly one E-PIN
(Property 1), and the consumed row records its `amount` — defaulting to 2999.00 — together with
`used_by` and `used_at`, both frozen once non-null (R1.9, Property 15). So the product value of each
joining, the member it belongs to and the moment it happened are already stored immutably, per member,
which is exactly the input a BV accrual or a pair match consumes. Two consequences worth naming. If
the package price ever changes, historic rows keep their own amount, so a past period stays
recomputable rather than being silently repriced by a current price list. And because the value is
attached to a *product voucher* rather than to a joining fee, the quantity Phase 2 computes on is the
one the compliance framing in the requirements' introduction depends on.

**The placement tree is immutable, so any payout is reproducible.** A commission computed from a
mutable tree cannot be audited, because the inputs are gone by the time anyone asks. Here
`placement_parent_id` and `leg` never change after activation, blocking a member retains their slot
(R1.3, R20.8, Property 27), and members are blocked rather than deleted. The tree as it stood on any
past date is therefore derivable from `activated_at`, and a Phase 2 run over a closed period produces
the same answer whenever it is re-run.

**The history is append-only.** `pin_history` records one row per lifecycle event by trigger rather
than by convention (Property 14), `UPDATE` and `DELETE` are refused for every non-service role (R1.12),
and `members.activated_at` gives a total order of joinings. Together they let a Phase 2 run be replayed
for a date range and reconciled against what was actually paid — which is the difference between a
payout you can defend to a distributor and one you can only assert.

### What Phase 2 adds, and why none of it is rework

| Addition | Shape |
| --- | --- |
| Commission run and pair-match records | new tables, referencing `members(id)`; no change to `members` |
| Credit provenance on `wallet_transactions` | nullable columns added by `ALTER TABLE`; the CHECKs and the existing shape stand |
| A crediting function and its policy | new objects, following the same security-definer pattern as every function catalogued above |
| A stored `depth` column or a closure table | only if a leg ever approaches Decision 4's 10,000-hop diagnostic ceiling; additive, and Decision 4 already records it as the fix |
| Payout, withdrawal and deduction handling | entirely new, and gated on the checkpoint below |

The one thing Phase 1 deliberately leaves slightly unresolved is Decision 3's capacity ceiling: `JEE`
plus exactly six digits allows 899,999 member codes, and the gapless guarantee of R16.5 is what rules
out a sequence. If volume ever makes the advisory lock a bottleneck, the switch to a sequence means
accepting gaps, which means renegotiating R16.5. That is a Phase 2-or-later conversation, flagged so
it is a known trade-off at that point rather than a surprise.

### Legal review checkpoint

Before any Phase 2 payout logic is designed — not before it is built, before it is **designed** — the
plan, the PIN-to-product mapping and the earning structure require review by a qualified Indian legal
advisor against the Consumer Protection (Direct Selling) Rules, 2021. This is the requirements'
Design Consideration 8 and the compliance note in its introduction, and this document's framing is
engineering guidance, not legal advice.

The schema is deliberately agnostic about the outcome of that review. It stores joinings, the product
value of each joining, and who referred and who placed whom. It stores no entitlement, no rate, no
ratio and no accrued balance, and `wallet_transactions` holds zero rows. So whatever the review
concludes about the earning structure, nothing in Phase 1 has to be unwound to comply with it — which
is the strongest reason for the Phase 1 scope boundary being where it is.
