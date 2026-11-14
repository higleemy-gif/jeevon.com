# Requirements Document

## Introduction

Jeevon today is a single-page React marketing site (React 19, Vite, Tailwind v4, Supabase) with two
database tables (`products`, `orders`) and no users, no authentication and no router. Phase 1 of the
Jeevon MLM platform adds a binary (Left/Right) direct-selling member network on top of that site.

The Phase 1 flow is **Registration → PIN Activation → Tree**:

1. A visitor registers for free under a sponsor. A member record is created with status `inactive`,
   the sponsor and an intended leg recorded, and **no position in the tree**. The visitor receives a
   Member ID (displayed, marked "Pending activation") and an email/password login.
2. An administrator generates E-PINs and allocates one into the member's PIN Wallet, or another
   member transfers one to them.
3. The member logs in, opens the PIN Wallet and activates a PIN. At that moment the member is placed
   in the binary tree (Left or Right), the status becomes `active`, and the genealogy tree unlocks.

Phase 1 **takes joinings only**. There is no commission calculation, no BV/points arithmetic and no
payout or withdrawal processing. The Wallet is a visible, non-functional placeholder. The data model
is nevertheless shaped so that Phase 2 commission logic can be added without reshaping the tables.

Two relationships are stored **separately and must not be collapsed into one**:

- **Sponsor** — who referred the member. Fixed at registration.
- **Placement** — the parent node and the Left/Right leg under that parent. Set at activation.

Two invariants carry the most risk and therefore carry the most precise acceptance criteria in this
document:

- **Placement happens at activation, never at registration.**
- **An E-PIN is strictly single-use**, including under concurrent activation attempts.

### Compliance context

Activation is tied to the purchase of a real product package represented by the E-PIN, never to a
bare joining fee. Registration is free and produces only a lead; a tree position and any future
earning entitlement follow only from a paid product activation. This keeps the scheme aligned with
the intent of India's Consumer Protection (Direct Selling) Rules, 2021. Consequently
"**no active member without a consumed PIN**" is treated as a hard system invariant with its own
acceptance criteria, and it applies to administrator manual activation as well.

This compliance framing is engineering guidance, not legal advice. The scheme design, the PIN-to-
product mapping and any earning structure require review by a qualified Indian legal advisor before
Phase 2 payout logic is built.

### How to read this document

Requirements are grouped to match the build-and-review order the user will follow. The reviewer can
read and sign off one group at a time.

| Group | Scope | Requirements |
| --- | --- | --- |
| Cross-cutting | System invariants, application shell and routing | 1, 2 |
| A — Supabase foundation | Schema, auth and roles, RLS, KYC storage | 3, 4, 5, 6 |
| B — E-PIN module | Generation, allocation, wallet, transfer, requests, activation, admin tracking | 7, 8, 9, 10, 11, 12, 13 |
| C — Registration and activation | Registration form, placement resolution, atomic RPCs | 14, 15, 16 |
| D — Genealogy tree | Downline data, tree visual and lock state | 17, 18 |
| E — Dashboards | Member dashboard, admin console, wallet placeholder | 19, 20, 21 |

---

## Glossary

**Member** — A person registered in the Jeevon network, stored as one row in the `members` table.

**Member ID** (`member_code`) — The public identifier of a Member, formatted as `JEE` followed by six
digits, beginning at `JEE100001`. Generated server-side inside the registration transaction.

**Member state** (`members.status`) — Exactly one of:
- `inactive` — registered, holds a Member ID and a login, has no tree position, cannot view a tree.
- `active` — PIN-activated and placed in the Binary Tree.
- `blocked` — administratively suspended; retains the tree position but cannot sign in or transact.

**Sponsor** (`members.sponsor_id`) — The Member who referred a given Member. Captured at registration
and never changed afterwards. Used for referral attribution and for Phase 2 sponsor commissions.

**Intended Position** (`members.intended_position`) — The leg (`left` or `right`) the registrant chose
at registration. It is a request, not a position; it is consumed by Placement Resolution at
activation.

**Placement** (`members.placement_parent_id` plus `members.position`) — The Member's location in the
Binary Tree: the parent node and which of that parent's two legs the Member occupies. Written once,
at activation, and never changed afterwards. A Sponsor and a Placement Parent are frequently
different Members.

**Binary Tree** — The placement structure in which every Member has at most two children: one in the
`left` leg and one in the `right` leg.

**Leg** — One of the two branches (`left` or `right`) descending from a Member.

**Slot** — A (Placement Parent, leg) pair. A Slot is *vacant* when no `active` Member occupies it and
*occupied* otherwise.

**Spillover** — Placement of a Member below the Sponsor's chosen leg when that leg is already
occupied. Jeevon uses **depth-first extreme-leg** spillover: starting at the Sponsor's chosen leg,
walk downwards always taking the same side, and place the Member at the first vacant Slot found.

**Downline** — The set of Members in the subtree rooted at a given Member, following Placement
relationships only.

**Direct Referral** — A Member whose `sponsor_id` is the given Member, regardless of where that
Member sits in the Binary Tree.

**E-PIN** — A prepaid product activation voucher, stored as one row in `epins`, identified by a
unique random 10-digit numeric `pin_code` and worth ₹2,999. One E-PIN activates exactly one Member.
An E-PIN has status `unused`, `used`, `blocked` or `expired`.

**PIN Wallet** — The set of E-PINs whose `owner_member_id` is a given Member. The Member can activate
with them, transfer them, and see their count and total value.

**Admin Stock** — The set of E-PINs with `owner_member_id` set to NULL, that is, generated but not yet
allocated to any Member's PIN Wallet.

**Batch** (`epins.batch_id`) — The identifier shared by all E-PINs created in a single generation
action, used for tracking and CSV export.

**PIN History** — The append-only audit trail in `pin_history`, recording one row per E-PIN lifecycle
event: `generated`, `allocated`, `transferred`, `used`, `blocked`, `expired`.

**PIN Request** — A Member's request for a quantity of E-PINs, stored in `pin_requests` with status
`pending`, `approved` or `rejected`.

**Wallet** — The earnings wallet, backed by `wallet_transactions`. In Phase 1 it is a read-only
placeholder with no rows and no withdrawal capability.

**Administrator** — A user whose Supabase Auth uid appears in `admin_users`.

### Named systems used in acceptance criteria

- **THE Registration_Service** — the `register_member` server-side transaction.
- **THE Activation_Service** — the `activate_member` server-side transaction.
- **THE Placement_Service** — the `validate_sponsor` and `resolve_placement` server-side functions.
- **THE PIN_Service** — the server-side E-PIN generation, allocation, transfer, request and blocking
  operations.
- **THE Tree_Service** — the `get_downline` server-side function.
- **THE Auth_Service** — Supabase Auth together with the `is_admin()` role helper.
- **THE Access_Control_Layer** — the Row-Level Security policies and Storage policies.
- **THE Database** — the Postgres schema and its constraints.
- **THE Registration_Form** — the public registration page.
- **THE Member_Dashboard** — the authenticated member area.
- **THE Admin_Console** — the authenticated administrator area.
- **THE Tree_View** — the genealogy tree component.
- **THE Wallet_UI** — the Phase 1 earnings wallet placeholder.
- **THE Web_Application** — the React application shell, including routing and route guards.

---

## Requirements

### Cross-Cutting

### Requirement 1: System Invariants

**User Story:** As the Jeevon business owner, I want the platform to enforce its structural rules in
the database rather than in the user interface, so that no sequence of actions, retries or concurrent
requests can produce a member network that is inconsistent or non-compliant.

These criteria are the highest-priority correctness requirements in Phase 1. Every one of them is
intended to hold regardless of which interface, script or administrator action caused the write.

#### Acceptance Criteria

1. THE Database SHALL permit status `active` on a members row only when that row has a non-null
   `placement_parent_id`, a non-null `position`, a non-null `activated_pin` and a non-null
   `activated_at`.
2. THE Database SHALL permit status `inactive` on a members row only when that row has a null
   `placement_parent_id`, a null `position` and a null `activated_pin`.
3. THE Database SHALL reject any second members row that holds the same (`placement_parent_id`,
   `position`) pair as an existing row, applying this rule to every row in which both columns are
   non-null irrespective of that row's status, so that a Slot held by a `blocked` member counts as
   occupied, and applying it also when the two writes are committed concurrently.
4. THE Database SHALL reject any second members row that references the same `activated_pin` value as
   an existing row.
5. WHEN a members row reaches status `active`, THE Database SHALL hold the referenced
   `activated_pin` E-PIN at status `used` with `used_by` equal to that member's id.
6. WHEN an update attempts to change `sponsor_id` on an existing members row, THE Database SHALL
   reject the update.
7. WHEN an update attempts to change `placement_parent_id` or `position` on a members row that has
   been activated, THE Database SHALL reject the update, treating a row as activated exactly when its
   `activated_pin` is non-null or its status is `active` or `blocked` with a non-null `position`; THE
   Database SHALL permit an update that writes those columns with their committed values unchanged.
8. WHEN an update attempts to change `pin_code` or `batch_id` on an existing epins row, THE Database
   SHALL reject the update.
9. THE Database SHALL permit a change of `epins.status` only along the transitions `unused` to
   `used`, `unused` to `blocked` and `unused` to `expired`, SHALL reject every other status change
   including any change away from `used`, `blocked` or `expired`, SHALL permit an update that writes a
   row's existing status value unchanged, and SHALL reject any update that changes `used_by` or
   `used_at` from a non-null value.
10. THE Database SHALL reject any insert or update that would make a member an ancestor of itself
    through `placement_parent_id`.
11. THE Database SHALL reject any insert or update that would make a member its own `sponsor_id`.
12. THE Database SHALL store `pin_history` rows as append-only, rejecting updates and deletes on that
    table for all non-service roles.
13. IF any operation would leave a members row with status `active`, or with status `blocked` and a
    non-null `position`, without a non-null `activated_pin` whose E-PIN holds status `used` and
    `used_by` equal to that member's id, THEN THE Database SHALL reject that operation, including when
    the operation originates from an Administrator.
14. IF an operation violates any of criteria 1 through 13, THEN THE Database SHALL reject the entire
    operation, SHALL leave every row the operation touched at its pre-operation value with no partial
    write, and SHALL return an error that identifies which invariant was violated.
15. THE Database SHALL enforce criteria 1 through 13 on every write path, including writes issued with
    the public anon key, writes issued in an authenticated member session, writes issued in an
    Administrator session, writes performed inside a security-definer function, and direct SQL
    executed with the service role.
16. WHEN two or more operations that each satisfy criteria 1 through 13 in isolation are committed
    concurrently and their combined effect would violate criterion 1, 3, 4 or 13, THE Database SHALL
    commit exactly one of them and SHALL reject every other with an error identifying the violated
    invariant.

### Requirement 2: Application Shell and Routing

**User Story:** As a member or administrator, I want distinct, linkable pages for registration, login,
my dashboard and the admin area, so that I can navigate, bookmark and share the parts of the platform
I am entitled to use.

#### Acceptance Criteria

1. THE Web_Application SHALL serve exactly these routes — the existing marketing landing page at `/`,
   member registration at `/register`, login at `/login`, password reset initiation at
   `/forgot-password`, the Member_Dashboard at `/dashboard` and its subpaths, and the Admin_Console at
   `/admin` and its subpaths — and SHALL treat `/`, `/register`, `/login` and `/forgot-password` as
   public, `/dashboard` and its subpaths as requiring an authenticated session, and `/admin` and its
   subpaths as requiring an authenticated session for which `is_admin()` returns true.
2. THE Web_Application SHALL preserve the existing marketing landing page, product grid and WhatsApp
   order flow at `/` with no change to rendered content or behaviour, SHALL keep the existing in-page
   anchor targets `#products`, `#about`, `#order` and `#contact` resolvable, and WHEN an in-page
   anchor on the landing page is activated, THE Web_Application SHALL scroll within the already
   mounted landing page without a full document reload and without unmounting the landing page.
3. WHEN a visitor with no established session requests `/dashboard`, `/admin` or any of their
   subpaths, THE Web_Application SHALL redirect that visitor to `/login`, SHALL retain the requested
   path together with its query string, SHALL navigate to the retained path after the next successful
   sign-in, and SHALL discard the retained path after that single use.
4. WHEN an authenticated member for whom `is_admin()` returns false requests `/admin` or any of its
   subpaths, THE Web_Application SHALL deny access, SHALL display a message stating that administrator
   privileges are required, SHALL keep that member's session established without redirecting to
   `/login`, SHALL issue no query for Admin_Console data, and SHALL rely on the Access_Control_Layer
   rather than this guard to withhold data, so that a request issued after a guard bypass returns no
   rows.
5. WHEN a visitor opens `/register` with a referral query parameter whose value matches `JEE` followed
   by exactly six digits, THE Registration_Form SHALL pre-fill the Sponsor ID field with that value,
   SHALL leave the field editable, and SHALL apply the sponsor validation of Requirement 14 to it. IF
   the referral query parameter is absent or its value does not match that format, THEN THE
   Registration_Form SHALL leave the Sponsor ID field empty and SHALL display no sponsor name.
6. THE Web_Application SHALL render every new page using the colour tokens, typography scale and form
   control styles already defined in the existing Jeevon stylesheet, and SHALL introduce no additional
   colour palette or font family.
7. WHILE session restoration for the current page load is in progress, WHEN a visitor requests
   `/dashboard`, `/admin` or any of their subpaths, THE Web_Application SHALL display a neutral
   loading state and SHALL render neither the login route nor the guarded content. IF session
   restoration does not complete within 3 seconds, or completes with an error, THEN THE
   Web_Application SHALL treat the visitor as having no established session and SHALL apply
   criterion 3.
8. WHILE an authenticated member's status is `inactive`, WHEN that member requests `/dashboard` or any
   of its subpaths, THE Web_Application SHALL grant access and SHALL render the pending-activation
   states defined in Requirements 18 and 19 instead of redirecting to `/login` or `/register`.
9. IF the session presented for `/dashboard`, `/admin` or any of their subpaths belongs to a member
   whose status is `blocked`, THEN THE Web_Application SHALL render no guarded content, SHALL
   terminate that session, SHALL redirect to `/login`, and SHALL display a message stating that the
   account is blocked and that the member should contact Jeevon support.

---

## Group A — Supabase Foundation

### Requirement 3: Database Schema (A1)

**User Story:** As a developer, I want the full Phase 1 schema created in one reviewed migration, so
that every later task builds on a fixed, documented data model that Phase 2 commission logic can
extend without rework.

#### Acceptance Criteria

1. THE Database SHALL define the tables `members`, `epins`, `pin_history`, `pin_requests`,
   `wallet_transactions` and `admin_users` in a single migration file, with the columns, types,
   nullability, defaults, CHECK constraints and foreign keys recorded in the data model appendix of
   this document, and SHALL define every `id` column as `uuid` PRIMARY KEY with default
   `gen_random_uuid()` and every `created_at` column as `timestamptz` NOT NULL with default `now()`.
2. THE Database SHALL define `members.member_code` as `text` NOT NULL and UNIQUE, constrained by a
   CHECK that accepts only the characters `JEE` followed by exactly 6 digits and therefore rejects any
   value whose length is not 9 characters.
3. THE Database SHALL define `members.email` as `text` NOT NULL and UNIQUE, and `members.mobile` as
   `text` NOT NULL constrained by a CHECK that accepts between 7 and 15 digits inclusive.
4. THE Database SHALL define `members.status` as `text` NOT NULL with default `inactive`, constrained
   by a CHECK to exactly the three values `inactive`, `active` and `blocked`.
5. THE Database SHALL define `members.intended_position` and `members.position` as nullable `text`
   constrained by a CHECK to exactly the two values `left` and `right`, and SHALL define
   `members.sponsor_id`, `members.placement_parent_id`, `members.activated_pin` and
   `members.activated_at` as nullable with no default.
6. THE Database SHALL define `epins.pin_code` as `text` NOT NULL and UNIQUE constrained by a CHECK
   that accepts exactly 10 digits, `epins.amount` as `numeric(10,2)` NOT NULL with default 2999.00
   constrained by a CHECK greater than 0, `epins.status` as `text` NOT NULL with default `unused`
   constrained by a CHECK to exactly the four values `unused`, `used`, `blocked` and `expired`, and
   `epins.expiry_date` as nullable `date` with no default.
7. THE Database SHALL define `pin_history.pin_id` as NOT NULL and `pin_history.action` as `text` NOT
   NULL constrained by a CHECK to exactly the six values `generated`, `allocated`, `transferred`,
   `used`, `blocked` and `expired`, and SHALL define `from_member`, `to_member`, `by_user` and `note`
   as nullable.
8. THE Database SHALL define `pin_requests.member_id` as NOT NULL, `pin_requests.status` as `text`
   NOT NULL with default `pending` constrained by a CHECK to exactly the three values `pending`,
   `approved` and `rejected`, `pin_requests.count` as `int` NOT NULL constrained by a CHECK to values
   between 1 and 100 inclusive, and `pin_requests.handled_at` as nullable with no default.
9. THE Database SHALL create the `members` and `epins` tables before adding the
   `members.activated_pin` foreign key to `epins(id)` by ALTER TABLE, so that the migration applies
   without error to a database that contains only the existing `products` and `orders` tables.
10. WHEN the migration is applied a second time to a database where it has already been applied, THE
    Database SHALL complete without error, SHALL hold the identical set of tables, columns, types,
    nullability, defaults, CHECK constraints, foreign keys, indexes, triggers and row-level security
    policies that it held after the first application, and SHALL leave every row written between the
    two applications unchanged.
11. THE Database SHALL index the columns used by member lookup, downline recursion, member filtering
    and E-PIN search, namely `members.member_code`, `members.sponsor_id`, `members.status`,
    `epins.pin_code`, `epins.owner_member_id`, `epins.status`, `epins.batch_id`,
    `pin_history.pin_id`, `pin_requests.member_id` and `wallet_transactions.member_id`, and SHALL
    create a unique index on (`members.placement_parent_id`, `members.position`) covering only rows in
    which both of those columns are non-null.
12. WHEN the migration is applied, THE Database SHALL leave the columns, constraints, indexes,
    row-level security policies and row counts of the existing `products` and `orders` tables
    identical to their state immediately before the migration was applied.
13. THE Database SHALL enforce every invariant that depends only on the values of a single row as a
    table-level CHECK constraint, and SHALL enforce every invariant that depends on other rows or on a
    row's previous values — Slot uniqueness, `activated_pin` uniqueness, immutability of `sponsor_id`,
    `placement_parent_id` and `position`, acyclicity of `placement_parent_id`, and the append-only
    nature of `pin_history` — as a unique index or a trigger.
14. WHERE the placement leg column retains the name `position`, which is a reserved word in the SQL
    standard, THE Database SHALL enclose that identifier in double quotes at every occurrence in table
    definitions, constraints, indexes, triggers and server-side functions, and SHALL spell the chosen
    identifier identically in every one of those objects.
15. THE Database SHALL define `wallet_transactions.member_id` as NOT NULL,
    `wallet_transactions.type` as `text` NOT NULL constrained by a CHECK to exactly the two values
    `credit` and `debit`, and `wallet_transactions.amount` as `numeric(12,2)` NOT NULL constrained by
    a CHECK that rejects the value 0.

### Requirement 4: Authentication and Roles (A2)

**User Story:** As a member, I want to sign in with my email and password, so that I can reach my own
dashboard; and as the business owner I want a separate administrator role, so that back-office
functions are not reachable by members.

#### Acceptance Criteria

1. THE Auth_Service SHALL authenticate members by email address and password, matching the email
   address case-insensitively and after trimming leading and trailing whitespace, and accepting
   passwords of at least 8 characters as required by Requirement 14.
2. WHEN `register_member` is called, THE Registration_Service SHALL create the auth user and insert
   the members row as one all-or-nothing unit, such that on success THE Database holds exactly one
   members row whose `auth_user_id` equals the id of exactly one auth user holding the same email
   address, and on failure THE Database holds neither an auth user nor a members row for that email
   address.
3. THE Database SHALL define `members.auth_user_id` as UNIQUE and NOT NULL for every members row
   created by the Registration_Service.
4. THE Database SHALL provide a security-definer function `is_admin()` that returns boolean true when
   the calling user's auth uid appears in `admin_users`, returns boolean false when the calling uid
   does not appear in `admin_users`, and returns boolean false without raising an error when the call
   carries no authenticated session.
5. THE Database SHALL provide a documented, repeatable seeding step for the initial Administrator
   that, when executed any number of times against the same database, leaves exactly one row in
   `admin_users` and reports no error.
6. WHILE a member's status is `blocked`, THE Auth_Service SHALL refuse every sign-in attempt for that
   member's email address by rejecting the attempt in the server-side session check that reads
   `members.status`, SHALL issue no session token, and THE Web_Application SHALL display a message
   indicating that the account is administratively blocked and naming the Jeevon support contact
   route.
7. IF a sign-in attempt presents an email address that matches no account, or presents an email
   address that matches an account together with a non-matching password, THEN THE Auth_Service SHALL
   return the same error indicating that the email address or password is incorrect, and SHALL include
   in that error no indication of whether the email address exists.
8. THE Web_Application SHALL provide a password reset flow initiated by email address in which THE
   Auth_Service sends a single-use reset link valid for 60 minutes to a registered address, sends
   nothing to an unregistered address, and in both cases returns the same confirmation that reset
   instructions have been sent if the address is registered.
9. THE Auth_Service SHALL exclude mobile one-time-password authentication from Phase 1.
10. IF the auth user is created but the members row insert fails for any reason, THEN THE
    Registration_Service SHALL delete that auth user before returning, SHALL leave no auth user and no
    members row for the submitted email address, and SHALL report the failure with the reason.
11. WHEN an Administrator sets a member's status to `blocked`, THE Auth_Service SHALL invalidate that
    member's existing refresh tokens and SHALL cause every subsequent authenticated request from that
    member's live session to be rejected within 60 seconds of the status change, and THE
    Web_Application SHALL return that member to the login route.
12. WHEN `register_member` succeeds, THE Auth_Service SHALL permit the new member to sign in with the
    submitted email address and password with no email-confirmation step interposed, because email
    confirmation is disabled at launch.

### Requirement 5: Row-Level Security and Data Isolation (A3)

**User Story:** As a member, I want my personal, banking and E-PIN data to be unreadable by other
members, so that I can trust the platform with it; and as the business owner I want that isolation
enforced by the database, so that a bug in the front end cannot leak it.

This requirement is complete only when a member holding a valid session and the public anon key
cannot read another member's row, another member's E-PINs, or another member's history through any
direct table query.

#### Acceptance Criteria

1. THE Access_Control_Layer SHALL enable row-level security on `members`, `epins`, `pin_history`,
   `pin_requests`, `wallet_transactions` and `admin_users`, and SHALL deny any SELECT, INSERT, UPDATE
   or DELETE on those tables that is not matched by an explicit policy.
2. WHEN an authenticated member issues any SELECT against `members`, THE Access_Control_Layer SHALL
   return at most one row, SHALL return that row only when its `auth_user_id` equals the requesting
   session's auth user id, and SHALL return zero rows for every other row in the table regardless of
   the filter, ordering, join or row limit used in the query.
3. WHEN an authenticated member issues an UPDATE against `members`, THE Access_Control_Layer SHALL
   permit the update only on the row whose `auth_user_id` equals the requesting session's auth user
   id, and SHALL permit changes only to the columns `full_name`, `father_name`, `mother_name`,
   `gender`, `dob`, `marital_status`, `mobile`, `address`, `city`, `state`, `pincode`, `pan`,
   `occupation`, `bank_name`, `bank_account`, `bank_ifsc`, `nominee_name`, `nominee_relation` and
   `nominee_dob`.
4. IF an authenticated member issues an UPDATE whose target columns include any of `member_code`,
   `auth_user_id`, `email`, `sponsor_id`, `placement_parent_id`, `position`, `status`,
   `activated_pin`, `activated_at`, `kyc_status` or `created_at`, on their own row or on any other
   row, THEN THE Access_Control_Layer SHALL reject the whole statement with an error indicating that
   the column is not member-editable and SHALL leave every column of every row unchanged, applying no
   partial update.
5. WHEN an authenticated member issues any SELECT against `epins`, THE Access_Control_Layer SHALL
   return only rows whose `owner_member_id` equals that member's id and SHALL return zero rows when
   the member owns no E-PIN.
6. THE Access_Control_Layer SHALL reject every member-issued INSERT on `epins` with an error, and
   SHALL cause every member-issued UPDATE or DELETE on `epins` to modify zero rows, so that
   allocation, transfer, blocking and consumption occur only through server-side functions.
7. WHEN an authenticated member issues any SELECT against `pin_history`, THE Access_Control_Layer
   SHALL return only rows whose `from_member` or `to_member` equals that member's id, or whose
   `pin_id` references an E-PIN whose `owner_member_id` currently equals that member's id, and SHALL
   reject every member-issued INSERT, UPDATE and DELETE on `pin_history`.
8. WHEN an authenticated member issues any SELECT against `pin_requests` or `wallet_transactions`,
   THE Access_Control_Layer SHALL return only rows whose `member_id` equals that member's id and
   SHALL return zero rows when no such row exists.
9. THE Access_Control_Layer SHALL permit a member-issued INSERT on `pin_requests` only when the new
   row's `member_id` equals that member's own id and its `status` equals `pending`, SHALL reject any
   other member-issued INSERT on that table with an error, and SHALL cause every member-issued UPDATE
   or DELETE on `pin_requests` to modify zero rows.
10. THE Access_Control_Layer SHALL reject every member-issued INSERT on `wallet_transactions` with an
    error and SHALL cause every member-issued UPDATE or DELETE on that table to modify zero rows.
11. WHEN a request is made by an Administrator, THE Access_Control_Layer SHALL permit SELECT on all
    rows of `members`, `epins`, `pin_history`, `pin_requests`, `wallet_transactions` and
    `admin_users`, and SHALL still confine administrator INSERT, UPDATE and DELETE on `epins`,
    `pin_history` and `wallet_transactions` to the server-side functions.
12. WHEN a request is made by a user who is not an Administrator, THE Access_Control_Layer SHALL
    return zero rows from `admin_users` without raising an error, SHALL reject every INSERT, UPDATE
    and DELETE on `admin_users` from that user, and `is_admin()` SHALL return false for that user.
13. WHEN a request carrying the public anon key and no authenticated session queries `members`,
    `epins`, `pin_history`, `pin_requests`, `wallet_transactions` or `admin_users`, THE
    Access_Control_Layer SHALL return zero rows without raising an error, and SHALL reject every
    INSERT, UPDATE and DELETE on those tables with an error.
14. WHERE a member needs data about their Downline, THE Access_Control_Layer SHALL expose that data
    only through the Tree_Service, SHALL restrict it to the subtree rooted at the requesting member,
    and SHALL return zero rows from any direct `members` query covering those downline rows.
15. WHEN a complete Member ID is supplied as a sponsor or transfer target, THE Access_Control_Layer
    SHALL expose exactly three values for that target, namely its `member_code`, its `full_name` and
    whether its status is `active`; SHALL match the supplied Member ID only as a full exact string,
    accepting no prefix, substring, wildcard, pattern, range or list of identifiers; SHALL return at
    most one record per lookup; SHALL return no record when no member holds that exact Member ID; and
    SHALL expose no other column, including `id`, `email`, `mobile`, `address`, `pan`, bank, nominee,
    `sponsor_id`, `placement_parent_id`, `position`, `activated_pin` and `kyc_status`.
16. IF a single caller, identified by authenticated session when present and by calling network
    address otherwise, issues more than 30 Member ID lookups within any 60-second window, THEN THE
    Access_Control_Layer SHALL reject each further lookup in that window with an error indicating the
    lookup rate limit and SHALL return no target data with the rejection.
17. WHILE a member's status is `blocked`, THE Access_Control_Layer SHALL return zero rows from
    `members`, `epins`, `pin_history`, `pin_requests` and `wallet_transactions` for every request
    made with a session belonging to that member, including a session established before the block,
    and SHALL reject every INSERT, UPDATE and DELETE from that session.
18. THE Access_Control_Layer SHALL return zero rows without raising an error for every SELECT, UPDATE
    and DELETE that its policies exclude, and SHALL raise an error for every INSERT that its policies
    exclude, so that an excluded read is indistinguishable from an empty result.

### Requirement 6: KYC Document Storage (A4)

**User Story:** As a member, I want to upload my identity documents privately, so that Jeevon can
verify me without exposing my documents to other members.

KYC remains optional in Phase 1 and never gates activation. Because the objects are identity
documents, two points are raised for the design phase rather than settled here: how long `kyc`
objects are retained after a member is verified or leaves the network, and whether every read of a
`kyc` object is written to an access log naming the acting user, the object path and the timestamp.

#### Acceptance Criteria

1. THE Access_Control_Layer SHALL provide a Storage bucket named `kyc` whose objects are retrievable
   only through an authenticated request permitted by the policies in this requirement or through a
   signed URL issued by the Access_Control_Layer, and SHALL return no object content for an
   unauthenticated or unsigned request.
2. WHILE a member's `kyc_status` is `pending` or `submitted`, WHEN that authenticated member uploads
   a KYC document, THE Access_Control_Layer SHALL permit the write only when the first segment of the
   object path equals that member's own auth user id as read from the authenticated session rather
   than from any client-supplied value, the file's content type is JPEG, PNG or PDF, the file size is
   5,242,880 bytes (5 MB) or less, and the member's own prefix holds no more than 10 objects after
   the write, and SHALL apply these four checks independently of any validation performed by the
   Member_Dashboard.
3. IF an upload or delete request against the `kyc` bucket names a path whose first segment is not
   the requesting member's own auth user id, or a path that contains a relative segment, a leading
   separator, or an encoded separator such that it resolves outside that member's own first-segment
   prefix, or if the requesting member's `kyc_status` is `verified`, THEN THE Access_Control_Layer
   SHALL reject the request, SHALL leave every stored object and the member's `kyc_status` unchanged,
   and SHALL return an authorisation error.
4. WHEN an authenticated member lists, downloads or deletes KYC objects, THE Access_Control_Layer
   SHALL act only on objects under that member's own auth user id prefix and SHALL return no object
   and no listing entry from any other prefix.
5. WHEN an Administrator lists, downloads or opens a KYC object for review, THE Access_Control_Layer
   SHALL grant access to all objects in the `kyc` bucket through a signed URL that expires 300
   seconds after issue, and SHALL return no object content for that URL after it expires.
6. THE Member_Dashboard SHALL accept KYC uploads in JPEG, PNG and PDF formats up to 5 MB per file and
   up to 10 files per member.
7. IF an uploaded file exceeds 5 MB, is of a format other than JPEG, PNG or PDF, or would raise the
   member's stored file count above 10, THEN THE Member_Dashboard SHALL reject the upload before
   transmitting the file, SHALL state the 5 MB limit, the accepted formats and the 10-file limit, and
   SHALL leave the member's already-stored objects and `kyc_status` unchanged.
8. THE Member_Dashboard SHALL accept KYC uploads from a member whose status is `inactive` as well as
   from a member whose status is `active`.
9. WHILE a member's `kyc_status` is `pending`, WHEN a KYC object write by that member succeeds, THE
   Access_Control_Layer SHALL set that member's `kyc_status` to `submitted`.
10. THE Access_Control_Layer SHALL permit `kyc_status` to hold only the values `pending`, `submitted`
    and `verified`, SHALL permit a change to `verified` only when the change is requested by an
    Administrator, and SHALL reject every member-originated change to `kyc_status` as specified in
    Requirement 5, criterion 4.
11. THE Activation_Service SHALL treat `kyc_status` as having no bearing on whether activation
    succeeds, for every value of `kyc_status`.

---

## Group B — E-PIN Module

### Requirement 7: Bulk E-PIN Generation (B1)

**User Story:** As an Administrator, I want to generate E-PINs in bulk, so that I can supply
distributors and process joinings without creating vouchers one at a time.

#### Acceptance Criteria

1. THE Admin_Console SHALL accept an E-PIN generation request specifying a count, an amount, a package
   label, an optional expiry date and an optional owner Member ID.
2. THE Admin_Console SHALL default the amount to 2999 and SHALL default the expiry date to empty.
3. WHEN an E-PIN generation request is submitted, THE PIN_Service SHALL create exactly the requested
   count of `epins` rows, each with status `unused` and each carrying the same new `batch_id`.
4. THE PIN_Service SHALL assign each generated E-PIN a `pin_code` of exactly 10 numeric digits drawn
   from a cryptographically secure random source.
5. THE PIN_Service SHALL assign every generated E-PIN a `pin_code` that no existing `epins` row holds.
6. WHERE an owner Member ID is supplied, THE PIN_Service SHALL set `owner_member_id` on every E-PIN in
   the batch to that member's id.
7. WHERE no owner Member ID is supplied, THE PIN_Service SHALL leave `owner_member_id` null, placing
   the batch in Admin Stock.
8. WHEN E-PINs are generated, THE PIN_Service SHALL write one `pin_history` row per E-PIN with action
   `generated` and `by_user` set to the acting Administrator's auth user id.
9. IF any E-PIN in a generation request cannot be created, THEN THE PIN_Service SHALL create none of
   them and SHALL report the failure.
10. IF the supplied owner Member ID matches no member, THEN THE PIN_Service SHALL create no E-PINs and
    SHALL report that the Member ID was not found.
11. THE Admin_Console SHALL accept a count between 1 and 500 per request and SHALL reject values
    outside that range with a message stating the range.
12. WHEN generation completes, THE Admin_Console SHALL display the resulting batch and SHALL offer a
    CSV export containing the code, amount, package, status and expiry date of every E-PIN in the
    batch.

### Requirement 8: E-PIN Allocation (B2)

**User Story:** As an Administrator, I want to allocate E-PINs from Admin Stock into a member's PIN
Wallet, so that the member can activate themselves or pass the E-PINs on.

#### Acceptance Criteria

1. THE Admin_Console SHALL accept an allocation request identifying either individual E-PINs or a
   whole batch, together with a destination Member ID.
2. WHEN an allocation request is submitted, THE PIN_Service SHALL set `owner_member_id` on the
   selected E-PINs to the destination member's id and SHALL write one `pin_history` row per E-PIN with
   action `allocated`, `to_member` set to the destination member and `by_user` set to the acting
   Administrator.
3. THE PIN_Service SHALL allocate only E-PINs whose status is `unused`.
4. IF an allocation request includes an E-PIN whose status is not `unused`, THEN THE PIN_Service SHALL
   allocate no E-PIN in that request and SHALL report which E-PINs were ineligible.
5. IF the destination Member ID matches no member, THEN THE PIN_Service SHALL allocate no E-PIN and
   SHALL report that the Member ID was not found.
6. WHEN an allocation succeeds, THE Admin_Console SHALL display the number of E-PINs allocated and the
   destination Member ID and name.
7. WHERE notification of the destination member is configured, THE PIN_Service SHALL record the
   intent to notify by email or SMS and SHALL leave the delivery integration unimplemented in Phase 1.

### Requirement 9: Member PIN Wallet (B3)

**User Story:** As a member, I want to see the E-PINs I hold and their total value, so that I know
what I can activate with or transfer.

#### Acceptance Criteria

1. THE Member_Dashboard SHALL display the count of the member's `unused` E-PINs and the sum of their
   amounts.
2. THE Member_Dashboard SHALL list the member's E-PINs showing the code, amount, package, status and
   expiry date, and SHALL present the newest first.
3. THE Member_Dashboard SHALL mask each E-PIN code by default and SHALL reveal a code when the member
   requests it for that E-PIN.
4. WHERE an E-PIN has status `unused`, THE Member_Dashboard SHALL offer the Activate and Transfer
   actions for that E-PIN.
5. WHERE an E-PIN has status `used`, `blocked` or `expired`, THE Member_Dashboard SHALL display that
   status and SHALL offer neither the Activate nor the Transfer action.
6. WHILE the member's status is `active`, THE Member_Dashboard SHALL omit the Activate action from
   every E-PIN in the PIN Wallet.
7. WHEN the member holds no E-PINs, THE Member_Dashboard SHALL display an explanation of how to obtain
   E-PINs together with the Request PINs action.
8. THE Member_Dashboard SHALL provide a Request PINs action that opens the PIN Request form described
   in Requirement 11.
9. WHEN an E-PIN in the member's PIN Wallet changes owner, status or count, THE Member_Dashboard SHALL
   reflect the change on the next load of the PIN Wallet view.

### Requirement 10: Member-to-Member E-PIN Transfer (B4)

**User Story:** As a member, I want to transfer E-PINs I hold to another member by their Member ID, so
that I can enrol people in my team without involving an Administrator.

#### Acceptance Criteria

1. THE Member_Dashboard SHALL accept a transfer request identifying one or more of the member's own
   E-PINs and a recipient Member ID.
2. WHEN a recipient Member ID is entered and the field loses focus, THE Member_Dashboard SHALL display
   the recipient's full name for confirmation before the transfer can be submitted.
3. WHEN a transfer request is submitted, THE PIN_Service SHALL verify that every selected E-PIN has
   `owner_member_id` equal to the requesting member's id and status `unused`, and that the recipient
   Member ID matches an existing member.
4. WHEN all transfer verifications pass, THE PIN_Service SHALL set `owner_member_id` on every selected
   E-PIN to the recipient's id and SHALL write one `pin_history` row per E-PIN with action
   `transferred`, `from_member` set to the sender and `to_member` set to the recipient.
5. IF any selected E-PIN is not owned by the requesting member, THEN THE PIN_Service SHALL transfer no
   E-PIN in that request and SHALL report the rejection.
6. IF any selected E-PIN has status `used`, `blocked` or `expired`, THEN THE PIN_Service SHALL
   transfer no E-PIN in that request and SHALL report which E-PINs were ineligible.
7. IF the recipient Member ID matches no member, THEN THE PIN_Service SHALL transfer no E-PIN and
   SHALL report that the Member ID was not found.
8. IF the recipient Member ID equals the requesting member's own Member ID, THEN THE PIN_Service SHALL
   transfer no E-PIN and SHALL report that a member cannot transfer to themselves.
9. WHEN two transfer requests for the same E-PIN are processed concurrently, THE PIN_Service SHALL
   complete exactly one of them and SHALL report the other as failed.
10. WHEN a transfer succeeds, THE Member_Dashboard SHALL remove the transferred E-PINs from the
    sender's PIN Wallet view and SHALL display the number transferred and the recipient's Member ID.

### Requirement 11: E-PIN Requests and Approval (B5)

**User Story:** As a member, I want to request E-PINs from Jeevon, so that I can obtain activation
vouchers; and as an Administrator I want a queue of those requests, so that I can fulfil or decline
them with a record.

#### Acceptance Criteria

1. THE Member_Dashboard SHALL accept a PIN Request specifying a count between 1 and 100.
2. WHEN a PIN Request is submitted, THE PIN_Service SHALL create one `pin_requests` row with the
   requesting member's id, the requested count and status `pending`.
3. IF the requesting member already has a `pin_requests` row with status `pending`, THEN THE
   PIN_Service SHALL create no further request and SHALL report that a request is already pending.
4. THE Member_Dashboard SHALL display the member's PIN Requests with their count, status and
   submission date.
5. THE Admin_Console SHALL display all `pending` PIN Requests with the requesting member's Member ID,
   name, requested count and submission date.
6. WHEN an Administrator approves a PIN Request, THE PIN_Service SHALL generate the requested count of
   E-PINs, SHALL allocate them to the requesting member, SHALL set the request status to `approved`
   and SHALL set `handled_at`, all within one transaction.
7. IF E-PIN generation or allocation fails during approval, THEN THE PIN_Service SHALL leave the
   request at status `pending`, SHALL create no E-PIN and SHALL report the failure.
8. WHEN an Administrator rejects a PIN Request, THE PIN_Service SHALL set the request status to
   `rejected` and SHALL set `handled_at` without creating any E-PIN.
9. IF an Administrator acts on a PIN Request whose status is no longer `pending`, THEN THE PIN_Service
   SHALL make no change and SHALL report the current status.

### Requirement 12: E-PIN Activation (B6)

**User Story:** As a registered member holding an E-PIN, I want to activate my account from my PIN
Wallet, so that I take my position in the tree and gain full access to the platform.

This requirement, together with Requirement 16, carries the two invariants the user identified as
must-be-correct: placement occurs here and nowhere else, and the E-PIN is consumed exactly once.

#### Acceptance Criteria

1. WHILE the member's status is `inactive` and the member owns at least one `unused` E-PIN, THE
   Member_Dashboard SHALL offer the Activate action.
2. WHEN the member confirms activation with a selected E-PIN, THE Activation_Service SHALL verify in
   one transaction that the E-PIN's `owner_member_id` equals the requesting member's id, that its
   status is `unused`, and that its `expiry_date` is either null or not earlier than the current date.
3. WHEN all activation verifications pass, THE Activation_Service SHALL, in the same transaction,
   resolve the member's Placement, write `placement_parent_id` and `position`, set `status` to
   `active`, set `activated_at` to the current timestamp, set `activated_pin` to the E-PIN's id, set
   the E-PIN's status to `used`, set the E-PIN's `used_by` to the member's id, set the E-PIN's
   `used_at` to the current timestamp, and write one `pin_history` row with action `used`.
4. IF any step of activation fails, THEN THE Activation_Service SHALL leave the member's status,
   `placement_parent_id`, `position`, `activated_pin` and `activated_at` unchanged, SHALL leave the
   E-PIN's status unchanged, SHALL write no `pin_history` row, and SHALL report the failure.
5. WHEN two activation requests presenting the same E-PIN are processed concurrently, THE
   Activation_Service SHALL complete exactly one of them, SHALL leave the E-PIN at status `used`
   consumed by exactly one member, and SHALL report the other request as failed because the E-PIN is
   already used.
6. WHEN two activation requests for the same member presenting two different E-PINs are processed
   concurrently, THE Activation_Service SHALL complete exactly one of them, SHALL consume only the
   E-PIN belonging to the completed request, and SHALL report the other request as failed because the
   member is already active.
7. IF the selected E-PIN has status `used`, `blocked` or `expired`, THEN THE Activation_Service SHALL
   make no change and SHALL report the E-PIN's status.
8. IF the selected E-PIN has a non-null `expiry_date` earlier than the current date, THEN THE
   Activation_Service SHALL make no change and SHALL report that the E-PIN has expired.
9. IF the selected E-PIN is not owned by the requesting member, THEN THE Activation_Service SHALL make
   no change and SHALL report that the E-PIN is not in the member's PIN Wallet.
10. IF the requesting member's status is already `active`, THEN THE Activation_Service SHALL make no
    change and SHALL report that the member is already active.
11. IF the requesting member's status is `blocked`, THEN THE Activation_Service SHALL make no change
    and SHALL report that the account is blocked.
12. WHEN activation completes, THE Member_Dashboard SHALL display the member's Placement Parent Member
    ID and leg, SHALL replace the pending banner with an active banner, and SHALL unlock the Tree_View.

### Requirement 13: Administrative E-PIN Management and Tracing (B7)

**User Story:** As an Administrator, I want to see, search and trace every E-PIN ever issued, so that
I can answer "where did this PIN go and who did it activate" and can stop misuse.

#### Acceptance Criteria

1. THE Admin_Console SHALL list all E-PINs showing the code, batch, owner PIN Wallet, amount, package,
   status, activating member, expiry date and creation date.
2. THE Admin_Console SHALL filter the E-PIN list by exact code, by owner Member ID, by status and by
   batch, and SHALL support combining those filters.
3. THE Admin_Console SHALL display summary figures for the count of `unused` E-PINs, the total value
   of `unused` E-PINs, the count of `used` E-PINs, and the combined count of `blocked` and `expired`
   E-PINs.
4. WHEN an Administrator blocks an E-PIN whose status is `unused`, THE PIN_Service SHALL set that
   E-PIN's status to `blocked` and SHALL write one `pin_history` row with action `blocked` and
   `by_user` set to the acting Administrator.
5. IF an Administrator attempts to block an E-PIN whose status is `used`, THEN THE PIN_Service SHALL
   make no change and SHALL report that a used E-PIN cannot be blocked.
6. WHEN an Administrator opens an E-PIN's trace view, THE Admin_Console SHALL display that E-PIN's
   full `pin_history` in chronological order, naming the acting user or members for each event.
7. WHERE an E-PIN has been consumed, THE Admin_Console SHALL display the activating member's Member
   ID, name, Placement Parent and leg in the trace view.
8. THE Admin_Console SHALL offer a CSV export of the currently filtered E-PIN list.

---

## Group C — Registration and Activation

### Requirement 14: Public Registration Form (C1)

**User Story:** As a prospective distributor, I want to register free of charge under my sponsor and
state which leg I want, so that I receive a Member ID and can activate when I have an E-PIN.

#### Acceptance Criteria

1. THE Registration_Form SHALL collect Sponsor ID, intended position, applicant name, father's name,
   mother's name, gender, date of birth, marital status, mobile number, email address, address, city,
   state, pincode, PAN, occupation, bank name, bank account number, bank IFSC, nominee name, nominee
   relation, nominee date of birth, and a password for the new login.
2. THE Registration_Form SHALL mark Sponsor ID, intended position, applicant name, mobile number,
   email address and password as required and SHALL mark every other field as optional.
3. THE Registration_Form SHALL present intended position as a choice between Left and Right with no
   preselected value.
4. THE Registration_Form SHALL contain no E-PIN field and SHALL state that registration is free.
5. WHEN the Sponsor ID field loses focus with a non-empty value, THE Placement_Service SHALL return
   the sponsor's full name when a member with that Member ID exists and has status `active`, and THE
   Registration_Form SHALL display that name.
6. IF the Sponsor ID matches no member or matches a member whose status is not `active`, THEN THE
   Registration_Form SHALL display that the Sponsor ID is not a valid active sponsor and SHALL keep
   submission disabled.
7. WHILE any required field is empty or any field fails validation, THE Registration_Form SHALL keep
   the submit control disabled.
8. WHEN a field loses focus with an invalid value, THE Registration_Form SHALL display the reason
   beneath that field.
9. THE Registration_Form SHALL require the mobile number to contain between 7 and 15 digits.
10. THE Registration_Form SHALL require the email address to contain a single `@` with a non-empty
    local part and a dotted domain part.
11. THE Registration_Form SHALL require the password to contain at least 8 characters.
12. WHERE a PAN is supplied, THE Registration_Form SHALL require the format of five letters, four
    digits and one letter.
13. WHERE a pincode is supplied, THE Registration_Form SHALL require exactly 6 digits.
14. WHERE a date of birth is supplied, THE Registration_Form SHALL require a date at least 18 years
    before the current date.
15. WHILE a registration submission is in flight, THE Registration_Form SHALL disable the submit
    control and SHALL display progress.
16. IF registration fails, THEN THE Registration_Form SHALL display the reason and SHALL retain every
    value the applicant entered except the password.
17. THE Registration_Form SHALL use the existing Jeevon colour palette, typography and form control
    styles.

### Requirement 15: Sponsor Validation and Placement Resolution (C2)

**User Story:** As the business owner, I want placement to follow one documented, deterministic rule,
so that the shape of the tree is predictable, defensible to distributors, and correct for Phase 2
payouts.

Spillover is depth-first extreme-leg. These criteria define that rule precisely because the resulting
tree shape is permanent.

#### Acceptance Criteria

1. WHEN `validate_sponsor` is called with a Member ID belonging to a member whose status is `active`,
   THE Placement_Service SHALL return that member's id and full name.
2. IF `validate_sponsor` is called with a Member ID that matches no member or matches a member whose
   status is not `active`, THEN THE Placement_Service SHALL return no sponsor and SHALL report the
   Member ID as invalid.
3. THE Placement_Service SHALL expose through `validate_sponsor` only the sponsor's id and full name.
4. WHEN `resolve_placement` is called with a sponsor id and a chosen leg, and that leg beneath the
   sponsor holds no `active` member, THE Placement_Service SHALL return the sponsor as the Placement
   Parent and the chosen leg as the position.
5. WHEN `resolve_placement` is called with a sponsor id and a chosen leg, and that leg beneath the
   sponsor is occupied by an `active` member, THE Placement_Service SHALL descend from that occupying
   member taking the chosen leg at every level and SHALL return the first member whose chosen leg is
   vacant, together with the chosen leg as the position.
6. THE Placement_Service SHALL consider only members whose status is `active` when deciding whether a
   Slot is occupied.
7. WHEN `resolve_placement` is called twice with the same sponsor id, the same chosen leg and an
   unchanged set of active placements, THE Placement_Service SHALL return the same Placement Parent
   and position both times.
8. WHEN two `resolve_placement` results would target the same Slot, THE Activation_Service SHALL place
   exactly one member in that Slot and SHALL re-resolve placement for the other before placing it.
9. THE Placement_Service SHALL return a Placement Parent that is the sponsor or a descendant of the
   sponsor, never a member outside the sponsor's subtree.
10. IF `resolve_placement` is called with a leg value other than `left` or `right`, THEN THE
    Placement_Service SHALL return no placement and SHALL report the leg as invalid.
11. THE Placement_Service SHALL resolve placement for a tree of depth 50 within 2 seconds.

### Requirement 16: Atomic Registration and Activation (C3)

**User Story:** As the business owner, I want registration and activation to succeed or fail as whole
units, so that the platform never holds a member with a login but no record, a Member ID that was
issued twice, or a placement without a consumed E-PIN.

#### Acceptance Criteria

1. WHEN `register_member` is called, THE Registration_Service SHALL validate the sponsor, generate a
   Member ID, create the auth user and insert the members row within one transaction.
2. THE Registration_Service SHALL generate every Member ID server-side as `JEE` followed by six
   digits, beginning at `JEE100001` and increasing.
3. WHEN two `register_member` calls are processed concurrently, THE Registration_Service SHALL issue
   two different Member IDs.
4. WHEN `register_member` succeeds, THE Database SHALL hold the new members row with status
   `inactive`, with `sponsor_id` and `intended_position` set, and with `placement_parent_id`,
   `position`, `activated_pin` and `activated_at` null.
5. IF any step of `register_member` fails, THEN THE Registration_Service SHALL create neither the auth
   user nor the members row, SHALL consume no Member ID that a later registration cannot reuse, and
   SHALL report the failure.
6. IF the submitted email address is already registered, THEN THE Registration_Service SHALL create no
   member and SHALL report that the email address is already in use.
7. WHEN `register_member` succeeds, THE Registration_Form SHALL display the new Member ID, the sponsor
   Member ID and name, the chosen leg, and a statement that the account is pending activation and has
   no tree position until an E-PIN is activated.
8. WHEN `activate_member` is called, THE Activation_Service SHALL validate the E-PIN, resolve the
   placement, write the placement, set the status to `active`, consume the E-PIN and write the
   `pin_history` row within one transaction, as specified in Requirement 12.
9. THE Registration_Service SHALL write no value to `placement_parent_id` or `position` under any
   circumstance.
10. THE Activation_Service SHALL be the only path that sets a members row to status `active`.
11. THE Registration_Service and THE Activation_Service SHALL run as security-definer server-side
    functions and SHALL be callable with the public anon key only in the form specified by these
    requirements.
12. THE Database SHALL support an end-to-end verification with dummy data covering register, allocate
    an E-PIN, activate, and confirm the resulting placement, executable before any dashboard user
    interface is built.

---

## Group D — Genealogy Tree

### Requirement 17: Downline Data Access (D1)

**User Story:** As an active member, I want to retrieve my own downline, so that the platform can draw
my team; and as the business owner I want that query to be unable to return anyone else's team.

#### Acceptance Criteria

1. WHEN `get_downline` is called by an authenticated member, THE Tree_Service SHALL return the subtree
   rooted at that member, with each row giving the member id, Member ID, full name,
   `placement_parent_id`, position, status and depth relative to the root.
2. THE Tree_Service SHALL include only members whose status is `active`.
3. THE Tree_Service SHALL return the root member as depth 0.
4. WHEN `get_downline` is called by an authenticated member with a root member id that is neither
   their own nor in their own subtree, THE Tree_Service SHALL return no rows.
5. WHEN `get_downline` is called by an Administrator with any root member id, THE Tree_Service SHALL
   return the subtree rooted at that member.
6. WHEN `get_downline` is called by an authenticated member whose status is `inactive`, THE
   Tree_Service SHALL return no rows.
7. WHEN `get_downline` is called without an authenticated session, THE Tree_Service SHALL return no
   rows.
8. THE Tree_Service SHALL terminate and return a result for any tree state, including one in which a
   cycle exists in `placement_parent_id`.
9. THE Tree_Service SHALL return a subtree of 1,000 active members within 3 seconds.
10. THE Tree_Service SHALL report, for the root member, the count of active members in the root's left
    leg and the count in the root's right leg.

### Requirement 18: Genealogy Tree Visual (D2)

**User Story:** As an active member, I want to see my binary team as a tree with vacant slots, so that
I understand where my next joiners will be placed.

#### Acceptance Criteria

1. WHILE the signed-in member's status is `active`, THE Tree_View SHALL render the binary tree rooted
   at that member.
2. WHILE the signed-in member's status is `inactive`, THE Tree_View SHALL render a locked state that
   states the tree becomes available after E-PIN activation and SHALL render no downline data.
3. THE Tree_View SHALL display on each node the member's Member ID, full name and a status colour, and
   SHALL render active members in green.
4. THE Tree_View SHALL display each vacant Slot as a node labelled vacant.
5. WHEN a member selects a node, THE Tree_View SHALL display a panel containing that member's Member
   ID, full name, join date, sponsor Member ID and status.
6. THE Tree_View SHALL support expanding and collapsing a node's descendants.
7. THE Tree_View SHALL support zooming and panning the rendered tree.
8. THE Tree_View SHALL display the left-leg and right-leg active member counts for the root.
9. WHEN an Administrator opens the Tree_View, THE Tree_View SHALL accept any Member ID as the root and
   SHALL provide a search control for choosing it.
10. IF the tree data cannot be loaded, THEN THE Tree_View SHALL display an error state with a retry
    control.
11. WHEN the root member has no active downline, THE Tree_View SHALL render the root with two vacant
    Slots.

---

## Group E — Dashboards

### Requirement 19: Member Dashboard (E1)

**User Story:** As a member, I want one place that shows my status, my Member ID, my referral link, my
PIN Wallet and my team, so that I can run my business without asking Jeevon for information.

#### Acceptance Criteria

1. WHILE the member's status is `inactive`, THE Member_Dashboard SHALL display a banner stating that
   the account is pending activation and naming E-PIN activation as the next step.
2. WHILE the member's status is `active`, THE Member_Dashboard SHALL display a banner stating that the
   account is active and SHALL display the activation date.
3. THE Member_Dashboard SHALL display the member's own Member ID irrespective of status, and SHALL
   label it as pending activation while the status is `inactive`.
4. THE Member_Dashboard SHALL display the sponsor's Member ID and full name.
5. THE Member_Dashboard SHALL display the member's profile fields and SHALL allow the member to edit
   the profile, contact, banking and nominee fields.
6. THE Member_Dashboard SHALL display the member's `kyc_status` and SHALL provide the KYC upload
   described in Requirement 6.
7. THE Member_Dashboard SHALL display a referral link that pre-fills the Registration_Form's Sponsor
   ID with the member's own Member ID, together with a control that copies the link to the clipboard.
8. WHEN the member copies the referral link, THE Member_Dashboard SHALL confirm that the link was
   copied.
9. THE Member_Dashboard SHALL display the PIN Wallet described in Requirement 9.
10. THE Member_Dashboard SHALL display the Wallet placeholder described in Requirement 21.
11. WHILE the member's status is `active`, THE Member_Dashboard SHALL display the Tree_View, the list
    of Direct Referrals, and the left-leg and right-leg active member counts.
12. WHILE the member's status is `inactive`, THE Member_Dashboard SHALL omit the Direct Referrals list
    and the leg counts and SHALL display the locked Tree_View state.
13. THE Member_Dashboard SHALL display each Direct Referral's Member ID, full name, join date and
    status.

### Requirement 20: Administrator Console (E2)

**User Story:** As an Administrator, I want to find any member, see how they were activated, fix their
state and read basic counts, so that I can run support and keep the network clean.

#### Acceptance Criteria

1. THE Admin_Console SHALL list all members showing Member ID, full name, mobile number, email
   address, sponsor Member ID, status and registration date.
2. THE Admin_Console SHALL filter the member list by Member ID, name, mobile number, sponsor Member
   ID, status and registration date range, and SHALL support combining those filters.
3. THE Admin_Console SHALL offer a CSV export of the currently filtered member list.
4. WHEN an Administrator opens a member's detail view, THE Admin_Console SHALL display that member's
   profile, KYC status and documents, sponsor, Placement Parent and leg, subtree, and the E-PIN that
   activated the member.
5. WHERE a member's status is `active`, THE Admin_Console SHALL display the activating E-PIN's code,
   batch, amount, package and consumption timestamp in the member detail view.
6. WHEN an Administrator activates a member manually, THE Activation_Service SHALL consume a real
   `unused` E-PIN, SHALL apply the same validation and placement rules as member-initiated
   activation, and SHALL record the acting Administrator in the `pin_history` row.
7. IF an Administrator attempts a manual activation while no `unused` E-PIN is available for that
   member or in Admin Stock, THEN THE Activation_Service SHALL make no change and SHALL report that an
   E-PIN is required.
8. WHEN an Administrator blocks a member, THE Admin_Console SHALL set that member's status to `blocked`
   and SHALL retain that member's `placement_parent_id`, `position` and `activated_pin`.
9. WHEN an Administrator unblocks a member who holds a Placement, THE Admin_Console SHALL set that
   member's status to `active`.
10. WHEN an Administrator unblocks a member who holds no Placement, THE Admin_Console SHALL set that
    member's status to `inactive`.
11. THE Admin_Console SHALL provide the E-PIN management views described in Requirements 7, 8, 11
    and 13.
12. THE Admin_Console SHALL provide the administrator Tree_View described in Requirement 18.
13. THE Admin_Console SHALL report the total member count, the counts of `active`, `inactive` and
    `blocked` members, the joining counts per day and per week, the total active members in each leg
    of the network root, and the counts of `unused`, `used` and `blocked` E-PINs.
14. THE Admin_Console SHALL exclude every commission, bonus, payout and withdrawal figure from Phase 1
    reports.

### Requirement 21: Wallet Placeholder (E3)

**User Story:** As a member, I want to see where my earnings will appear, so that I understand the
platform is ready for Phase 2 without being misled into expecting a payout now.

#### Acceptance Criteria

1. THE Wallet_UI SHALL display a balance computed as the sum of the member's `wallet_transactions`
   amounts.
2. WHEN the member has no `wallet_transactions` rows, THE Wallet_UI SHALL display a balance of ₹0.
3. THE Wallet_UI SHALL display a transactions table with the columns date, type, amount and note.
4. WHEN the member has no `wallet_transactions` rows, THE Wallet_UI SHALL display an empty-state
   message in place of the table rows.
5. THE Wallet_UI SHALL display a Withdraw control in a visibly disabled state labelled as coming soon.
6. THE Wallet_UI SHALL state that earnings and payouts arrive in a later phase.
7. THE Wallet_UI SHALL perform no balance calculation other than summing stored
   `wallet_transactions` amounts.

---

## Correctness Properties

These statements are intended to hold for every reachable state of the system. They are the primary
candidates for property-based testing during the design and implementation phases, and each traces
back to the acceptance criteria noted.

1. **A PIN is never consumed twice.** For every `epins` row with status `used`, exactly one `members`
   row references it through `activated_pin`, and `epins.used_by` equals that member's id. Holds under
   concurrent activation attempts. *(R1.4, R1.5, R12.5)*
2. **No active member without a consumed PIN.** Every `members` row with status `active` has a
   non-null `activated_pin` whose `epins` row has status `used`. *(R1.1, R1.13, R20.6)*
3. **Every active member has exactly one placement.** Every `members` row with status `active` has
   exactly one non-null `placement_parent_id` and exactly one non-null `position` in {`left`,
   `right`}. *(R1.1)*
4. **No two members share a slot.** No two `members` rows hold the same (`placement_parent_id`,
   `position`) pair. *(R1.3, R15.8)*
5. **The tree is acyclic.** Following `placement_parent_id` from any member reaches a root in a finite
   number of steps, and no member is its own ancestor. *(R1.10, R17.8)*
6. **Sponsor is immutable.** For any member, `sponsor_id` is identical at every point after the
   registration transaction commits. *(R1.6, R5.4)*
7. **Placement is immutable.** For any member that has reached status `active`,
   `placement_parent_id` and `position` are identical at every point after the activation transaction
   commits. *(R1.7, R5.4)*
8. **Inactive members hold no placement.** Every `members` row with status `inactive` has null
   `placement_parent_id`, null `position` and null `activated_pin`. *(R1.2, R16.4)*
9. **Active member count equals used PIN count.** The number of `members` rows whose status is
   `active` or `blocked` with a non-null `activated_pin` equals the number of `epins` rows with status
   `used`. *(R1.5, R20.8)*
10. **Spillover is deterministic.** For a fixed set of active placements, a fixed sponsor and a fixed
    chosen leg, `resolve_placement` returns the same (Placement Parent, position) on every call.
    *(R15.7)*
11. **Spillover stays inside the sponsor's subtree.** The Placement Parent returned by
    `resolve_placement` is the sponsor or a descendant of the sponsor, and the returned Slot is
    vacant. *(R15.5, R15.9)*
12. **Spillover follows the chosen leg only.** The path from the sponsor to the returned Placement
    Parent consists solely of edges in the chosen leg. *(R15.5)*
13. **Member IDs are unique and well-formed.** Every `member_code` matches `JEE` followed by six
    digits and is unique across all members, including under concurrent registration. *(R3.2, R16.2,
    R16.3)*
14. **PIN codes are unique and well-formed.** Every `pin_code` is exactly 10 numeric digits and is
    unique across all E-PINs. *(R7.4, R7.5)*
15. **Transfers conserve PINs.** A transfer changes only `owner_member_id`; the total number of E-PINs
    and each E-PIN's status, amount, package and `batch_id` are unchanged. *(R10.4)*
16. **Only unused PINs move.** For every `pin_history` row with action `allocated` or `transferred`,
    the referenced E-PIN had status `unused` immediately before that event. *(R8.3, R10.6)*
17. **PIN history is append-only and complete.** Every `epins` status change has a corresponding
    `pin_history` row, and no `pin_history` row is ever updated or deleted. *(R1.12, R13.6)*
18. **Data isolation.** For any two distinct members A and B, no query issued with A's session returns
    B's `members`, `epins`, `pin_requests` or `wallet_transactions` rows. *(R5.2, R5.5, R5.8)*
19. **Downline queries are confined.** `get_downline` called with A's session returns only members in
    A's subtree, and only members with status `active`. *(R17.1, R17.2, R17.4)*
20. **Register and activate are all-or-nothing.** After a failed `register_member`, no auth user and
    no members row exist for that email; after a failed `activate_member`, the member's status,
    placement and `activated_pin`, and the E-PIN's status, are unchanged and no `pin_history` row
    exists for the attempt. *(R16.5, R12.4)*
21. **Wallet balance is a pure sum.** The displayed balance equals the sum of the member's
    `wallet_transactions` amounts, and is ₹0 when there are no rows. *(R21.1, R21.2, R21.7)*
22. **Status transitions are monotonic.** An `epins` row moves only along `unused` to `used`,
    `unused` to `blocked` or `unused` to `expired`, and never away from a terminal status; `used_by`
    and `used_at` are never changed once non-null. *(R1.9)*
23. **Excluded reads are indistinguishable from empty.** A SELECT excluded by a row-level security
    policy returns zero rows rather than an error, so a member cannot determine whether another
    member's row exists by observing the difference between an empty result and a refusal. *(R5.18)*

Properties 1, 2, 4, 10 and 20 are the ones the user named as must-be-correct and should receive the
most thorough test coverage, including concurrency tests for 1 and 20. Properties 22 and 23 are
enforced wholly inside the database, by the E-PIN status trigger and by the row-level security
policies respectively, so both are testable without any user interface.

---

## Phase 1 Scope Boundaries (Non-Requirements)

The following are explicitly **out of scope** for Phase 1. Phase 1 takes joinings only.

1. **No commission calculation.** No pair matching, binary matching, level income, sponsor income,
   rank, royalty or any other earning computation.
2. **No BV, PV or points arithmetic.** No business-volume accrual, carry-forward, flushing or capping.
3. **No payouts or withdrawals.** No withdrawal requests, no payment gateway, no TDS or deduction
   handling, no payout reports. The Withdraw control is visibly disabled.
4. **No wallet credits.** `wallet_transactions` is created and read, but Phase 1 writes no rows to it.
5. **No genealogy for inactive members.** An `inactive` member sees no tree, no downline and no
   placement, because they hold none.
6. **No mobile OTP.** Authentication is email and password only; no SMS provider is integrated.
7. **No notification delivery.** Email and SMS notifications for allocation and approval are recorded
   as intent only, with delivery deferred.
8. **No e-commerce changes.** Product purchase remains the existing WhatsApp order flow; E-PINs are
   issued administratively and are not bought online in Phase 1.
9. **No repurchase, stock or logistics module.** No inventory, dispatch or delivery tracking.
10. **No unilevel, matrix or any plan other than the binary placement tree described here.**
11. **No automated KYC verification.** KYC review is a manual administrator action on an uploaded
    document.
12. **No multi-admin role hierarchy.** There is one administrator role; finer-grained permissions are
    deferred.

---

## Design Considerations Raised for the Design Phase

These are open points for the design phase to resolve. They are deliberately not decided here.

1. **`position` is a reserved word in the SQL standard.** Using it as a column name forces quoting in
   queries and can trip tooling and ORMs. The design phase should decide between quoting it everywhere
   and renaming it to something like `leg` or `placement_position`. The user's data model is otherwise
   unchanged either way.
2. **Member ID generation strategy.** The `JEE` + six-digit sequence must be collision-free under
   concurrent registration while remaining gapless enough to look orderly. The design phase should
   choose the mechanism (sequence, advisory lock, retry loop) and state its behaviour on rolled-back
   transactions.
3. **Concurrency control for PIN consumption and slot claiming.** The design phase should specify the
   locking or constraint-based mechanism that makes Requirements 12.5, 12.6 and 15.8 hold, and the
   isolation level assumed.
4. **Spillover traversal depth.** Depth-first extreme-leg placement produces long thin legs. The
   design phase should state how deep the recursive descent may go and what happens at that bound.
5. **Where privileged logic runs.** `register_member` creates an auth user, which the browser anon key
   cannot do directly. The design phase should decide between a security-definer database function
   with the appropriate grants and a server-side Edge Function holding the service role key.
6. **Router choice and code organisation.** The app has no router today; the design phase should pick
   one and define how the marketing page, member area and admin area are split and lazily loaded.
7. **Tree rendering library.** `react-d3-tree` and `react-organizational-chart` are both candidates;
   the design phase should choose based on vacant-slot rendering, zoom/pan support and bundle size.
8. **Legal review checkpoint.** Before Phase 2 payout logic is designed, the plan, the PIN-to-product
   mapping and the earning structure need review by a qualified Indian legal advisor against the
   Consumer Protection (Direct Selling) Rules, 2021. This document's compliance framing is engineering
   guidance, not legal advice.
9. **Auth user and member row atomicity.** Supabase Auth user creation is not natively part of a
   Postgres transaction, yet Requirement 4 criterion 2 demands an all-or-nothing unit and criterion 10
   specifies deleting the orphaned auth user on failure. The design must choose between a compensating
   delete inside the RPC, an auth hook that creates the members row, or creating the auth user only
   after the members row is staged.
10. **Revoking a live session on block.** Requirement 4 criterion 11 bounds revocation at 60 seconds.
    The design must state the mechanism, since invalidating refresh tokens does not immediately expire
    an already-issued access token.
11. **Member ID lookup rate limiting.** Requirement 5 criterion 16 caps lookups at 30 per 60 seconds,
    which Postgres row-level security cannot enforce on its own because it cannot count requests per
    caller. The design must place this in an RPC with a counter table, an edge function, or a gateway
    rule.
12. **KYC retention and access logging.** How long `kyc` objects are kept after verification or after
    a member leaves, and whether administrator reads of identity documents are logged, both raised by
    Requirement 6 and unresolved.
13. **Server-side enforcement of KYC file limits.** Requirement 6 criterion 2 requires the 5 MB cap,
    the format allow-list and the 10-file cap to hold independently of browser validation, so the
    design must express them in Storage policies or an upload RPC rather than in the React component
    alone.

---

## Appendix: Intended Data Model

Reproduced as the settled intent for Requirement 3. Ordering note: create `members` and `epins`
first, then add `members.activated_pin → epins(id)` with `ALTER TABLE`.

**members** — `id` uuid PK default `gen_random_uuid()`; `member_code` text UNIQUE NOT NULL;
`auth_user_id` uuid UNIQUE → `auth.users`; `full_name` text NOT NULL; `father_name` text;
`mother_name` text; `gender` text; `dob` date; `marital_status` text; `mobile` text NOT NULL;
`email` text NOT NULL UNIQUE *(changed from the original optional column, because email/password login
requires it)*; `address` text; `city` text; `state` text; `pincode` text; `pan` text; `occupation`
text; `bank_name` text; `bank_account` text; `bank_ifsc` text; `nominee_name` text;
`nominee_relation` text; `nominee_dob` date; `sponsor_id` uuid → `members(id)`; `intended_position`
text CHECK in (`left`,`right`); `placement_parent_id` uuid → `members(id)`; `position` text CHECK in
(`left`,`right`); `status` text NOT NULL default `inactive`; `activated_pin` uuid → `epins(id)`;
`activated_at` timestamptz; `kyc_status` text default `pending`; `created_at` timestamptz default
`now()`.

**epins** — `id` uuid PK default `gen_random_uuid()`; `pin_code` text UNIQUE NOT NULL (random unique
10-digit numeric); `package` text (free text, set per batch); `amount` numeric (₹2,999 per PIN);
`status` text NOT NULL default `unused` (`unused`|`used`|`blocked`|`expired`); `owner_member_id` uuid
→ `members(id)` (NULL = Admin Stock); `used_by` uuid → `members(id)`; `generated_by` uuid →
`auth.users`; `batch_id` uuid; `expiry_date` date (left NULL by default); `created_at` timestamptz
default `now()`; `used_at` timestamptz.

**pin_history** — `id` uuid PK; `pin_id` uuid → `epins(id)`; `action` text
(`generated`|`allocated`|`transferred`|`used`|`blocked`|`expired`); `from_member` uuid →
`members(id)`; `to_member` uuid → `members(id)`; `by_user` uuid → `auth.users`; `note` text;
`created_at` timestamptz default `now()`.

**pin_requests** — `id` uuid PK; `member_id` uuid → `members(id)`; `count` int; `status` text default
`pending` (`pending`|`approved`|`rejected`); `created_at` timestamptz default `now()`; `handled_at`
timestamptz.

**wallet_transactions** — `id` uuid PK; `member_id` uuid → `members(id)`; `type` text; `amount`
numeric; `note` text; `created_at` timestamptz default `now()`.

**admin_users** — `auth_user_id` uuid PK → `auth.users`.
