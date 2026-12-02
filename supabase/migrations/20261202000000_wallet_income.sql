-- ############################################################################
-- #                                                                          #
-- #  PHASE 2a — the earnings wallet                                          #
-- #                                                                          #
-- #    Referral bonus, matching (pair) bonus, and the weekly payout run.      #
-- #                                                                          #
-- ############################################################################
--
-- WHAT THIS FILE ADDS, AND WHAT IT DELIBERATELY DOES NOT TOUCH.
--
-- Phase 1 shipped `wallet_transactions` as a real table with no writer. This
-- migration is that writer. It is STRICTLY ADDITIVE: it creates three new
-- tables, adds six nullable columns to `wallet_transactions`, adds one
-- `AFTER UPDATE` trigger to `members`, and creates new functions. It redefines
-- NO Phase 1 function — in particular `activate_member`,
-- `admin_activate_member` and `activate_member_internal` are left exactly as
-- they are, and income is reached through a trigger instead.
--
-- Every statement is guarded (`if not exists`, `create or replace`,
-- `drop trigger if exists`, `on conflict do nothing`, and `do` blocks that
-- consult `pg_constraint`), so APPLYING THIS FILE A SECOND TIME CHANGES
-- NOTHING. That is not a nicety: the back-fill at the end of the file would
-- otherwise double every count in the business ledger.
--
-- ---------------------------------------------------------------------------
-- THE ONE SALE EVENT
--
-- In this phase exactly one thing pays income: an E-PIN activation. One
-- activation is one product sale (BV 2,500). Nothing else — not a registration,
-- not a PIN transfer, not a KYC approval — writes a wallet row.
--
-- Activation is observable as a single column transition: `members.activated_at`
-- going from null to non-null. Both Phase 1 activation paths
-- (`activate_member` for the member, `admin_activate_member` for the console)
-- funnel through `activate_member_internal`, which writes `activated_at` in the
-- same UPDATE as `status`, `placement_parent_id` and `leg`. So a single
-- `after update of activated_at` trigger covers both paths and will cover any
-- future path too, WITHOUT either function being edited. That is the whole
-- reason the trigger is on the column rather than the income being computed
-- inside the activation functions.
--
-- ---------------------------------------------------------------------------
-- THE TWO INCOMES, STATED ONCE
--
-- REFERRAL BONUS. A flat `plan_settings.referral_amount` to the new member's
-- SPONSOR — the member who introduced them — regardless of where in the
-- placement tree the new member actually landed. Spillover changes the
-- placement, never the referral. Not paid when the sponsor is the network root
-- (the single member whose own `sponsor_id` is null) and not paid when the
-- sponsor is `blocked`.
--
-- MATCHING BONUS. `plan_settings.pair_amount` per PAIR, where a pair is one
-- green (active) ID in the left team and one in the right team of the
-- PLACEMENT tree, at unlimited depth. Four rules shape it:
--
--   unlock       an ancestor earns pairs only once they have personally
--                sponsored at least one active member in their left team AND
--                one in their right. Before that, counts and carries still
--                accumulate — nothing is lost, it is simply not yet payable.
--   weekly cap   at most `weekly_pair_cap` PAID pairs per IST week
--                (Monday 00:00 to Sunday 23:59, Asia/Kolkata). Pairs matched
--                beyond the cap are FLUSHED: counted in `pairs_flushed`, never
--                paid, and never carried over as pairs.
--   carry        unmatched green IDs carry forward, capped at
--                `carry_forward_cap` per side.
--   blocked      a blocked ancestor's pairs are flushed rather than paid. The
--                network root earns nothing at all and gets no ledger row.
--
-- ---------------------------------------------------------------------------
-- WHERE THE MONEY LIVES
--
-- Income is credited to the wallet AUTOMATICALLY, inside the activation
-- transaction, and is visible to the member the instant the activation
-- commits. There is no admin step for crediting. The admin step is the weekly
-- PAYOUT, which moves a balance out of the wallet and into a bank transfer:
-- `admin_create_payouts` writes the payout row and, in the same transaction,
-- three DEBIT wallet rows summing to the gross. The wallet therefore drops by
-- the gross at the moment the payout is created, which is what makes a balance
-- impossible to pay twice.
--
-- A member's balance is `sum(credit) - sum(debit)`. `amount` is always
-- positive; `type` carries the direction. Nothing in this file writes a
-- negative amount.
--
-- ---------------------------------------------------------------------------
-- ERROR CODES ADDED HERE (the `JV4xx` family — payouts)
--
--   JV400  the week start given is not a Monday
--   JV401  that week has not finished yet in IST
--   JV402  only a pending payout can be cancelled
--   JV410  mark-as-paid was called with no pending payout, or no reference
--   JV411  there is nothing to retry for that member
--
-- JV002 (administrator privileges required) is re-used unchanged, so the
-- existing `messageFor` mapping and the admin console's authorisation handling
-- apply to every function below without a special case.
-- ============================================================================


-- ############################################################################
-- #  BLOCK B1 — the IST week                                                 #
-- ############################################################################
--
-- EVERY week boundary in this file comes from these three functions and from
-- nowhere else. The plan is written in Indian Standard Time: a week runs Monday
-- 00:00 to Sunday 23:59 Asia/Kolkata, and the payout for a week is made the
-- following week. The database may well be running in UTC — the production
-- instance is — so "this week" computed from `now()` without a timezone
-- conversion would roll over five and a half hours late, which puts every
-- Sunday-evening activation in the wrong week and silently mis-caps somebody's
-- pairs.
--
-- `date_trunc('week', ...)` is Monday-based in PostgreSQL (it follows the ISO
-- week), which is exactly the boundary the plan wants. `at time zone
-- 'Asia/Kolkata'` on a `timestamptz` yields the local wall clock as a plain
-- `timestamp`; truncating that and casting to `date` gives the Monday of the
-- IST week the instant falls in.
--
-- `stable` rather than `immutable`: the result depends on the timezone
-- database, which can be updated under a running server. Immutable would let
-- the planner bake a value into an index, which is the one place that
-- difference would bite.
-- ############################################################################

-- ----------------------------------------------------------------------------
-- ist_week_start — the Monday (as a date) of the IST week containing `p_at`
-- ----------------------------------------------------------------------------
create or replace function public.ist_week_start(p_at timestamptz)
  returns date
  language sql
  stable
  set search_path = ''
as $jv_ist_week_start$
  select (date_trunc('week', p_at at time zone 'Asia/Kolkata'))::date
$jv_ist_week_start$;


-- ----------------------------------------------------------------------------
-- ist_week_end — the Sunday of the week that starts on `p_week_start`
--
-- Trivial, and here anyway so that "a week is seven days and ends on Sunday"
-- is stated in one place rather than as `+ 6` sprinkled through five functions.
-- ----------------------------------------------------------------------------
create or replace function public.ist_week_end(p_week_start date)
  returns date
  language sql
  immutable
  set search_path = ''
as $jv_ist_week_end$
  select p_week_start + 6
$jv_ist_week_end$;


-- ----------------------------------------------------------------------------
-- ist_week_cutoff — the EXCLUSIVE upper bound of an IST week, as a timestamptz
--
-- "Everything earned up to Sunday 23:59:59.999999 IST" is expressed as
-- `created_at < ist_week_cutoff(week_start)`, which is the following Monday at
-- 00:00 IST. A half-open interval rather than a `between`, because
-- `timestamptz` has microsecond resolution and `<= '23:59:59'` quietly drops
-- the last second of every week.
-- ----------------------------------------------------------------------------
create or replace function public.ist_week_cutoff(p_week_start date)
  returns timestamptz
  language sql
  stable
  set search_path = ''
as $jv_ist_week_cutoff$
  select ((p_week_start + 7)::timestamp) at time zone 'Asia/Kolkata'
$jv_ist_week_cutoff$;


-- ----------------------------------------------------------------------------
-- assert_payout_week — the shared validation for every payout entry point
--
-- JV400 for "not a Monday", because a week that starts on a Tuesday would
-- produce overlapping payout windows and the UNIQUE (member_id, week_start)
-- key would not catch it.
-- ----------------------------------------------------------------------------
create or replace function public.assert_payout_week(p_week_start date)
  returns void
  language plpgsql
  stable
  set search_path = ''
as $jv_assert_payout_week$
begin
  if p_week_start is null then
    raise exception 'a payout week start is required'
      using errcode = 'JV400',
            hint    = 'Choose a week. A payout week starts on a Monday.';
  end if;

  if extract(isodow from p_week_start) <> 1 then
    raise exception '% is not a Monday', p_week_start
      using errcode = 'JV400',
            detail  = 'isodow ' || extract(isodow from p_week_start)::text,
            hint    = 'A payout week starts on a Monday.';
  end if;
end
$jv_assert_payout_week$;


-- ############################################################################
-- #  BLOCK B2 — tables                                                       #
-- ############################################################################

-- ----------------------------------------------------------------------------
-- plan_settings — the compensation plan's numbers, in exactly one place
--
-- EVERY amount, cap and percentage in this file is read from this row. Nothing
-- below hard-codes 500, 300, 40, 500, 5 or 2. The reason is not configurability
-- for its own sake: it is that a plan change must not require a code deploy and
-- must not be able to disagree with itself. The engine, the preview and the
-- payout creation all read the same row in the same transaction, so a mid-week
-- change cannot make a preview and the payout it previews differ.
--
-- SINGLE ROW, STRUCTURALLY. `id boolean primary key check (id)` admits exactly
-- one value — true — so a second row is a primary-key violation rather than a
-- silent ambiguity about which settings are live. This is the standard
-- single-row-table idiom and it is worth the moment of surprise on first
-- reading: the alternative, a `check (id = 1)` on an integer, permits a NULL id
-- in some shapes and reads no better.
--
-- No client may write it. `authenticated` is granted SELECT only (block B5), so
-- the Wallet screen can show a member the cap and the pair rate it is being
-- judged against — which it must, or "you earned 40 of 40 pairs" is unverifiable
-- from the member's side. An administrator changes these values in Studio or by
-- migration, deliberately, not through a form.
-- ----------------------------------------------------------------------------
create table if not exists public.plan_settings (
  id                 boolean primary key default true
                       constraint plan_settings_single_row check (id),

  -- Referral bonus, paid once per activation to the new member's sponsor.
  referral_amount    numeric(12, 2) not null default 500
                       constraint plan_settings_referral_amount_nonneg
                         check (referral_amount >= 0),

  -- Matching bonus, per matched pair.
  pair_amount        numeric(12, 2) not null default 300
                       constraint plan_settings_pair_amount_nonneg
                         check (pair_amount >= 0),

  -- Paid pairs allowed per member per IST week. Pairs past this are flushed.
  weekly_pair_cap    int not null default 40
                       constraint plan_settings_weekly_pair_cap_nonneg
                         check (weekly_pair_cap >= 0),

  -- Maximum unmatched green IDs carried forward on one side.
  carry_forward_cap  int not null default 500
                       constraint plan_settings_carry_forward_cap_nonneg
                         check (carry_forward_cap >= 0),

  -- Balances below this wait for a later week rather than being paid.
  min_payout         numeric(12, 2) not null default 500
                       constraint plan_settings_min_payout_nonneg
                         check (min_payout >= 0),

  -- Deductions, as percentages. TDS is charged on (gross - admin charge),
  -- which is why the order of the two is part of the plan and not a detail.
  admin_charge_pct   numeric(5, 2) not null default 5
                       constraint plan_settings_admin_charge_pct_range
                         check (admin_charge_pct >= 0 and admin_charge_pct <= 100),
  tds_pct            numeric(5, 2) not null default 2
                       constraint plan_settings_tds_pct_range
                         check (tds_pct >= 0 and tds_pct <= 100),

  updated_at         timestamptz not null default now(),

  -- The two deductions together must leave something to pay.
  constraint plan_settings_deductions_under_100
    check (admin_charge_pct + tds_pct < 100)
);

-- The one row. `do nothing` so a re-application never resets a plan that an
-- administrator has since changed — which is the whole difference between a
-- seed and an overwrite.
insert into public.plan_settings (id) values (true)
on conflict (id) do nothing;


-- ----------------------------------------------------------------------------
-- member_business — the binary-tree ledger, one row per earning member
--
-- This is derived state, and that is a deliberate choice rather than a
-- shortcut. The alternative — recomputing every ancestor's left/right counts
-- and carry-forward from `members` on each read — is not merely slower, it is
-- WRONG, because carry-forward and the weekly cap are PATH-DEPENDENT: how many
-- pairs were paid this week depends on the order activations arrived in and on
-- what the cap was at the time. A pure aggregate over the current tree cannot
-- reconstruct that. So the engine maintains this table incrementally, and the
-- back-fill at the end of this file is how it is rebuilt from scratch when it
-- has to be.
--
-- WHAT EACH COLUMN MEANS, because several are easy to misread:
--
--   left_count / right_count    LIFETIME green IDs on that side. Never
--                               decremented. This is the number a member sees
--                               as "left team / right team".
--   left_carry / right_carry    green IDs on that side NOT YET matched into a
--                               pair. Decremented when pairs are matched, and
--                               capped at `carry_forward_cap`.
--   direct_left / direct_right  active members this member PERSONALLY
--                               SPONSORED who sit on that side. Both >= 1 is
--                               the matching unlock.
--   pairs_total                 every pair ever matched, paid or flushed.
--   pairs_paid                  pairs that produced a credit.
--   pairs_flushed               pairs matched but not paid — over the weekly
--                               cap, or matched while blocked.
--   week_start                  the IST week `pairs_week` is counted in.
--   pairs_week                  PAID pairs so far in that week. Compared
--                               against `weekly_pair_cap`.
--
-- `week_start`/`pairs_week` are reset LAZILY, when the next activation arrives
-- and finds the week has changed. A reader must therefore compare `week_start`
-- to the current IST week and treat a stale row as zero — `my_wallet_summary`
-- does exactly that. A scheduled job that reset them at midnight would be a
-- second source of truth for the same fact, and there is no scheduler here.
--
-- ON DELETE CASCADE: this row is bookkeeping about a member, worthless without
-- them. `admin_delete_member` therefore keeps working untouched.
-- ----------------------------------------------------------------------------
create table if not exists public.member_business (
  member_id      uuid primary key
                   constraint member_business_member_id_fkey
                     references public.members (id) on delete cascade,

  left_count     int not null default 0
                   constraint member_business_left_count_nonneg check (left_count >= 0),
  right_count    int not null default 0
                   constraint member_business_right_count_nonneg check (right_count >= 0),

  left_carry     int not null default 0
                   constraint member_business_left_carry_nonneg check (left_carry >= 0),
  right_carry    int not null default 0
                   constraint member_business_right_carry_nonneg check (right_carry >= 0),

  direct_left    int not null default 0
                   constraint member_business_direct_left_nonneg check (direct_left >= 0),
  direct_right   int not null default 0
                   constraint member_business_direct_right_nonneg check (direct_right >= 0),

  pairs_total    int not null default 0
                   constraint member_business_pairs_total_nonneg check (pairs_total >= 0),
  pairs_paid     int not null default 0
                   constraint member_business_pairs_paid_nonneg check (pairs_paid >= 0),
  pairs_flushed  int not null default 0
                   constraint member_business_pairs_flushed_nonneg check (pairs_flushed >= 0),

  week_start     date,
  pairs_week     int not null default 0
                   constraint member_business_pairs_week_nonneg check (pairs_week >= 0),

  updated_at     timestamptz not null default now(),

  -- A pair is either paid or flushed; there is no third outcome.
  constraint member_business_pairs_add_up
    check (pairs_total = pairs_paid + pairs_flushed)
);


-- ----------------------------------------------------------------------------
-- payouts — one row per member per week, the bank transfer's record
--
-- Created by `admin_create_payouts` for a FINISHED week, moved to `paid` by
-- `admin_mark_payouts_paid` once the bank transfer is done, and reversible via
-- `admin_cancel_payout` while still pending.
--
-- THE AMOUNTS ARE SNAPSHOTS AND SO ARE THE BANK DETAILS. `gross`,
-- `admin_charge`, `tds` and `net` are stored rather than recomputed, because
-- `plan_settings` can change and a payout must still say what was actually
-- paid. The three bank columns are copied off `members` for the same reason:
-- a member who edits their account number next month must not retroactively
-- change which account last month's transfer went to. For a bank dispute that
-- snapshot IS the evidence.
--
-- `check (gross = admin_charge + tds + net)` is the arithmetic invariant, and
-- it is a constraint rather than a comment because rounding is involved: the
-- deductions are rounded to paise and `net` is computed as the REMAINDER
-- (gross - admin_charge - tds) rather than as its own rounded percentage. Any
-- other order can leave a stray paisa, and this CHECK is what would catch it.
--
-- UNIQUE (member_id, week_start) is the idempotency mechanism. A second run of
-- `admin_create_payouts` for the same week conflicts and does nothing, so no
-- balance can be paid twice even if the button is pressed twice or two
-- administrators press it at once.
--
-- `reference` is the bank's UTR. Nullable while pending; the UI collects it when
-- marking rows paid. The table is shaped so that Razorpay Payouts (or any bulk
-- bank upload) can be driven straight off it later: one row per transfer,
-- carrying the destination account, the net amount and a stable id.
--
-- ON DELETE CASCADE on `member_id`, for the same reason as `member_business`:
-- `admin_delete_member` must not be blocked by a RESTRICT it has never heard of.
-- ----------------------------------------------------------------------------
create table if not exists public.payouts (
  id                   uuid primary key default gen_random_uuid(),

  member_id            uuid not null
                         constraint payouts_member_id_fkey
                           references public.members (id) on delete cascade,

  -- Monday, enforced below. `week_end` is derived but stored so a report does
  -- not have to know the arithmetic.
  week_start           date not null,
  week_end             date not null,

  gross                numeric(12, 2) not null
                         constraint payouts_gross_positive check (gross > 0),
  admin_charge         numeric(12, 2) not null
                         constraint payouts_admin_charge_nonneg check (admin_charge >= 0),
  tds                  numeric(12, 2) not null
                         constraint payouts_tds_nonneg check (tds >= 0),
  net                  numeric(12, 2) not null
                         constraint payouts_net_positive check (net > 0),

  -- Snapshot of the destination account at the moment the payout was created.
  bank_name            text,
  bank_account_holder  text,
  bank_account         text,
  bank_ifsc            text,

  status               text not null default 'pending'
                         constraint payouts_status_values
                           check (status in ('pending', 'paid', 'cancelled')),

  -- The bank's UTR / transaction reference, once the transfer has been made.
  reference            text,

  created_at           timestamptz not null default now(),
  created_by           uuid
                         constraint payouts_created_by_fkey
                           references auth.users (id) on delete set null,
  handled_at           timestamptz,
  handled_by           uuid
                         constraint payouts_handled_by_fkey
                           references auth.users (id) on delete set null,

  constraint payouts_amounts_add_up
    check (gross = admin_charge + tds + net),

  constraint payouts_week_is_monday
    check (extract(isodow from week_start) = 1),

  constraint payouts_week_end_follows
    check (week_end = week_start + 6),

  constraint payouts_member_week_key unique (member_id, week_start)
);


-- ----------------------------------------------------------------------------
-- wallet_transactions — six new nullable columns
--
-- Phase 1's table had `member_id`, `type`, `amount`, `note`, `created_at`. That
-- is enough to compute a balance and not enough to explain one. These columns
-- are what turn a list of numbers into a statement a member can reconcile:
--
--   income_type       what kind of movement this is. The Wallet screen's type
--                     badge reads this and nothing else — never the `note`
--                     text, which is prose and will be reworded.
--   source_member_id  WHO caused it: the member whose activation paid this
--                     referral, or whose placement completed this pair. This is
--                     the column that answers "why did I get 300 rupees".
--   source_pin_id     the E-PIN consumed by that activation — the sale this
--                     income is attributable to, for an audit.
--   payout_id         links the three debit rows of a payout to the payout.
--   week_start        the IST week this row belongs to, stamped at write time
--                     so a weekly total never has to re-derive a timezone.
--   pairs             how many pairs one matching credit covers. A credit is
--                     ONE row for N pairs, not N rows, so without this column
--                     the pair count could only be inferred by dividing by the
--                     pair amount — which breaks the moment the plan changes.
--
-- ALL NULLABLE, because Phase 1 rows (there are none in practice, since nothing
-- wrote them) and any future manual adjustment must remain valid. The CHECK
-- constraints added below are conditional on `income_type` being present for
-- exactly that reason: they constrain the rows this engine writes without
-- retroactively invalidating a row it did not.
--
-- `add column if not exists` is idempotent; the constraints and foreign keys
-- are not, so each is wrapped in a `do` block that consults `pg_constraint`.
-- ----------------------------------------------------------------------------
alter table public.wallet_transactions
  add column if not exists income_type      text,
  add column if not exists source_member_id uuid,
  add column if not exists source_pin_id    uuid,
  add column if not exists payout_id        uuid,
  add column if not exists week_start       date,
  add column if not exists pairs            int;

do $jv_wallet_income_constraints$
begin
  -- The vocabulary. Anything outside it is a typo in a future function, caught
  -- at write time rather than discovered as an unlabelled badge in the UI.
  if not exists (
    select 1 from pg_constraint
     where conname = 'wallet_transactions_income_type_values'
       and conrelid = 'public.wallet_transactions'::regclass
  ) then
    alter table public.wallet_transactions
      add constraint wallet_transactions_income_type_values
      check (income_type is null or income_type in
             ('referral', 'matching', 'payout', 'admin_charge', 'tds',
              'payout_reversal', 'adjustment'));
  end if;

  -- `amount` is a MAGNITUDE; `type` carries the sign. Phase 1 only forbade
  -- zero, which would have allowed a negative credit — a debit wearing a
  -- credit's label, and an invisible one in any `sum(amount)`. Scoped to rows
  -- that carry an `income_type` so adding it can never fail on legacy data.
  if not exists (
    select 1 from pg_constraint
     where conname = 'wallet_transactions_amount_positive'
       and conrelid = 'public.wallet_transactions'::regclass
  ) then
    alter table public.wallet_transactions
      add constraint wallet_transactions_amount_positive
      check (income_type is null or amount > 0);
  end if;

  -- A pair count belongs to a matching credit and to nothing else.
  if not exists (
    select 1 from pg_constraint
     where conname = 'wallet_transactions_pairs_shape'
       and conrelid = 'public.wallet_transactions'::regclass
  ) then
    alter table public.wallet_transactions
      add constraint wallet_transactions_pairs_shape
      check ((pairs is null and income_type is distinct from 'matching')
             or (income_type = 'matching' and pairs > 0));
  end if;

  -- SET NULL on all three references, never RESTRICT. A wallet row is an
  -- accounting fact about the member it belongs to; it must not be the reason
  -- some OTHER member, or an E-PIN, or a cancelled payout, cannot be deleted.
  -- This is also what keeps `admin_delete_member` working unmodified.
  if not exists (
    select 1 from pg_constraint
     where conname = 'wallet_transactions_source_member_id_fkey'
       and conrelid = 'public.wallet_transactions'::regclass
  ) then
    alter table public.wallet_transactions
      add constraint wallet_transactions_source_member_id_fkey
      foreign key (source_member_id) references public.members (id) on delete set null;
  end if;

  if not exists (
    select 1 from pg_constraint
     where conname = 'wallet_transactions_source_pin_id_fkey'
       and conrelid = 'public.wallet_transactions'::regclass
  ) then
    alter table public.wallet_transactions
      add constraint wallet_transactions_source_pin_id_fkey
      foreign key (source_pin_id) references public.epins (id) on delete set null;
  end if;

  if not exists (
    select 1 from pg_constraint
     where conname = 'wallet_transactions_payout_id_fkey'
       and conrelid = 'public.wallet_transactions'::regclass
  ) then
    alter table public.wallet_transactions
      add constraint wallet_transactions_payout_id_fkey
      foreign key (payout_id) references public.payouts (id) on delete set null;
  end if;
end
$jv_wallet_income_constraints$;


-- ----------------------------------------------------------------------------
-- income_engine_errors — the engine's failures, where somebody will see them
--
-- The activation trigger swallows an engine failure on purpose: a member who
-- cannot spend the E-PIN they paid for is stuck, and a missing commission row
-- is not. But "swallowed" must not mean "lost". A WARNING in the Postgres log
-- is invisible to the person who can actually do something about it, so the
-- failure is also recorded HERE, and the admin Income screen shows every
-- unresolved row with a Retry button.
--
-- THE ROW IS WRITTEN FROM THE EXCEPTION HANDLER, which is what makes it
-- survive. A plpgsql `exception` block is a subtransaction: when the engine
-- raises, every write it made is rolled back, and the handler then runs in the
-- restored outer transaction. So this INSERT commits along with the activation
-- while the engine's partial work does not — the two things that have to be
-- true at once.
--
-- THAT ROLLBACK IS ALSO THE IDEMPOTENCY GUARANTEE for the retry. An unresolved
-- error row means the engine's subtransaction aborted, which means NOTHING was
-- written for that activation: no wallet credit, and no `member_business`
-- increment either. `admin_retry_activation_income` therefore knows it is
-- starting from a clean slate, and the chain of reasoning is why the retry can
-- be a plain re-run rather than a reconciliation.
--
-- `error` holds the message and the SQLSTATE together, because the code is the
-- part that does not move between releases and the message is the part a human
-- reads. One column, as the schema asks for, with both in it.
--
-- ON DELETE CASCADE: a diagnostic about a member is worthless without them,
-- and `admin_delete_member` must not be blocked by a table it has never heard
-- of.
-- ----------------------------------------------------------------------------
create table if not exists public.income_engine_errors (
  id           uuid primary key default gen_random_uuid(),

  member_id    uuid not null
                 constraint income_engine_errors_member_id_fkey
                   references public.members (id) on delete cascade,

  error        text not null,

  created_at   timestamptz not null default now(),

  -- Null until an administrator retries successfully. The retry RPC sets both
  -- of these in the same transaction as the credit it just wrote.
  resolved_at  timestamptz,
  resolved_by  uuid
                 constraint income_engine_errors_resolved_by_fkey
                   references auth.users (id) on delete set null
);


-- ----------------------------------------------------------------------------
-- members.bank_account_holder
--
-- The payout CSV and the bank's bulk-upload format both need the ACCOUNT
-- HOLDER's name, which is not always the member's own name — a joint account,
-- a spouse's account, a name spelt as the bank has it. Phase 1 has
-- `bank_name`, `bank_account` and `bank_ifsc` but not this one.
--
-- Added here, nullable, and granted to `authenticated` for UPDATE alongside
-- the other member-editable profile columns. A transfer keyed on the wrong
-- holder name is a transfer the bank bounces, so collecting it is not optional
-- once payouts are real.
-- ----------------------------------------------------------------------------
alter table public.members
  add column if not exists bank_account_holder text;


-- ----------------------------------------------------------------------------
-- Indexes
--
-- Each one answers a query that this file actually issues:
--
--   wallet income/week      the weekly totals in `my_wallet_summary` and the
--                           per-week gross in `admin_payout_preview`
--   wallet member+created   the member's own statement, newest first
--   wallet payout_id        the reversal, which has to find a payout's debits
--   wallet source_member    "what did this activation pay, and to whom", the
--                           audit direction
--   payouts week/status     the admin payout list, which is always by week
--   member_business week    nothing in this file, but the only way to ask
--                           "whose cap reset" without a sequential scan
-- ----------------------------------------------------------------------------
create index if not exists wallet_transactions_member_created_idx
  on public.wallet_transactions (member_id, created_at desc);
create index if not exists wallet_transactions_income_week_idx
  on public.wallet_transactions (income_type, week_start);
create index if not exists wallet_transactions_payout_idx
  on public.wallet_transactions (payout_id)
  where payout_id is not null;
create index if not exists wallet_transactions_source_member_idx
  on public.wallet_transactions (source_member_id)
  where source_member_id is not null;

create index if not exists payouts_week_idx   on public.payouts (week_start);
create index if not exists payouts_status_idx on public.payouts (status);
create index if not exists payouts_member_idx on public.payouts (member_id);

create index if not exists member_business_week_idx on public.member_business (week_start);

-- Partial, because the admin screen only ever asks for the unresolved ones and
-- a resolved row is history nobody queries by.
create index if not exists income_engine_errors_unresolved_idx
  on public.income_engine_errors (created_at desc)
  where resolved_at is null;
create index if not exists income_engine_errors_member_idx
  on public.income_engine_errors (member_id);


-- ############################################################################
-- #  BLOCK B3 — the income engine                                            #
-- ############################################################################

-- ----------------------------------------------------------------------------
-- apply_activation_business(p_member_id, p_credit) — the whole plan, once
--
-- Called with one argument that matters: the member who has just activated.
-- Everything else is read from the tree and from `plan_settings`.
--
-- `p_credit` separates "update the ledger" from "pay the money", and it exists
-- for exactly one caller: the back-fill at the end of this file. Replaying
-- history has to get every count, carry and cap right — otherwise the first
-- real activation after the migration would pay pairs that were already
-- matched years of activations ago — but it must NOT write wallet rows,
-- because nobody is owed back-pay for income the plan did not exist to
-- promise. So with `p_credit = false` the arithmetic is identical and the two
-- `insert into wallet_transactions` statements are skipped. A consequence
-- worth knowing: after a back-fill, `member_business.pairs_paid` describes what
-- WOULD have been paid, and the wallet starts at zero. That is intentional and
-- it is the only place in this design where the two disagree.
--
-- WHAT IT DOES, in order:
--
--   a) the REFERRAL credit, to the new member's sponsor;
--   b) a WALK UP the placement tree from the new member to the root, updating
--      every non-root ancestor's `member_business` row and paying matching
--      where it is due.
--
-- WHY A WALK AND NOT A RECURSIVE CTE. The per-ancestor computation is
-- sequential by nature: the carry-forward subtraction and the weekly cap
-- consumption both depend on the row's committed state, and each ancestor must
-- be LOCKED while it is read-modify-written. A `with recursive` could find the
-- ancestors in one query but could not do the update safely, so the loop does
-- both and the lock is held per ancestor for the shortest possible window.
--
-- CONCURRENCY. Two activations committing at the same instant will share
-- ancestors. Each iteration takes a `select ... for update` on the ancestor's
-- `member_business` row, so the second transaction blocks on the first and then
-- reads its committed result — never a lost update, never a double-counted leg.
-- DEADLOCK IS RULED OUT BY THE ORDER OF THE WALK: both transactions traverse
-- child-to-root, so the portion of the chain they share is locked in the same
-- sequence by both, and the portions they do not share are disjoint. A walk
-- that went root-downward, or that locked ancestors in id order, would not have
-- this property.
--
-- `security definer` with an empty `search_path`, following the Phase 1
-- convention: it writes `wallet_transactions` and `member_business`, neither of
-- which any client role may write, and it must be reachable from a trigger
-- firing in a member's own session.
--
-- IT RAISES. Honest failure is the right behaviour for a direct call (the
-- back-fill and the tests want to know), and the TRIGGER below is what makes an
-- activation survive a failure here. The two concerns are deliberately split
-- between the two functions rather than merged into one lenient one.
-- ----------------------------------------------------------------------------
create or replace function public.apply_activation_business(
    p_member_id uuid,
    p_credit    boolean default true)
  returns void
  language plpgsql
  security definer
  set search_path = ''
as $jv_apply_activation_business$
declare
  -- The same guard `members_no_placement_cycle` uses. A cycle is impossible by
  -- construction; a bounded loop is what turns "impossible" into "cannot hang".
  c_max_hops constant int := 10000;

  -- The plan, read once so every ancestor in this walk is judged by the same
  -- numbers even if an administrator edits the row mid-transaction.
  v_referral_amount numeric(12, 2);
  v_pair_amount     numeric(12, 2);
  v_weekly_cap      int;
  v_carry_cap       int;

  -- The member who just activated.
  v_code       text;
  v_sponsor_id uuid;
  v_parent_id  uuid;
  v_leg        text;
  v_pin_id     uuid;
  v_at         timestamptz;
  v_week       date;

  -- Their sponsor, for the referral decision.
  v_sp_status  text;
  v_sp_sponsor uuid;

  -- The walk.
  v_node      uuid;
  v_child_leg text;
  v_n_sponsor uuid;
  v_n_status  text;
  v_n_parent  uuid;
  v_n_leg     text;
  v_hops      int := 0;

  -- One ancestor's ledger, read into locals so the arithmetic is readable.
  v_left_count    int;
  v_right_count   int;
  v_left_carry    int;
  v_right_carry   int;
  v_direct_left   int;
  v_direct_right  int;
  v_pairs_total   int;
  v_pairs_paid    int;
  v_pairs_flushed int;
  v_week_start    date;
  v_pairs_week    int;

  v_pairs   int;
  v_paid    int;
  v_flushed int;
begin
  select s.referral_amount, s.pair_amount, s.weekly_pair_cap, s.carry_forward_cap
    into v_referral_amount, v_pair_amount, v_weekly_cap, v_carry_cap
    from public.plan_settings s
   where s.id;

  -- No plan, no income. Unreachable in practice (the row is seeded by this
  -- migration) and still not an exception: a missing settings row must not be
  -- able to stop a member activating.
  if not found then
    return;
  end if;

  select m.member_code, m.sponsor_id, m.placement_parent_id, m.leg,
         m.activated_pin, m.activated_at
    into v_code, v_sponsor_id, v_parent_id, v_leg, v_pin_id, v_at
    from public.members m
   where m.id = p_member_id;

  if not found or v_at is null then
    return;
  end if;

  -- The seeded network root. It is permanently `inactive` so it never reaches
  -- here through the trigger, but the back-fill walks every row and this is the
  -- statement that keeps the root out of the ledger entirely.
  if v_sponsor_id is null then
    return;
  end if;

  v_week := public.ist_week_start(v_at);

  -- ══ (a) REFERRAL ════════════════════════════════════════════════════════
  --
  -- To the SPONSOR, not the placement parent. Those are the same member only
  -- when there was a free slot; under spillover the new member can land six
  -- lines down and the referral still belongs to whoever introduced them. This
  -- is the single most commonly mis-implemented rule in a binary plan, so it is
  -- computed from `sponsor_id` and never from `placement_parent_id`.
  if p_credit then
    select m.status, m.sponsor_id
      into v_sp_status, v_sp_sponsor
      from public.members m
     where m.id = v_sponsor_id;

    -- `v_sp_sponsor is not null` is the root test: the root is the one member
    -- with no sponsor of its own. Paying it would credit a seed account nobody
    -- can withdraw from.
    if found
       and v_sp_sponsor is not null
       and v_sp_status is distinct from 'blocked'
       and v_referral_amount > 0
    then
      insert into public.wallet_transactions
        (member_id, type, amount, note, income_type,
         source_member_id, source_pin_id, week_start)
      values
        (v_sponsor_id, 'credit', v_referral_amount,
         'Referral bonus — ' || v_code || ' joined on your invitation',
         'referral', p_member_id, v_pin_id, v_week);
    end if;
  end if;

  -- ══ (b) THE WALK UP ═════════════════════════════════════════════════════
  --
  -- `v_child_leg` is the side of the CURRENT node that the new member sits
  -- under. It starts as the new member's own `leg` (their side under their
  -- placement parent) and, at each step up, becomes the leg of the node we are
  -- leaving. Tracking it this way is what makes the depth unlimited: an
  -- ancestor nine levels up learns that the new ID landed in its left team
  -- because the ninth-level child was on its left, not because of anything
  -- about the new member's own leg.
  if v_leg is null or v_parent_id is null then
    return;
  end if;

  v_child_leg := v_leg;
  v_node      := v_parent_id;

  loop
    exit when v_node is null;

    v_hops := v_hops + 1;
    exit when v_hops > c_max_hops;

    select m.sponsor_id, m.status, m.placement_parent_id, m.leg
      into v_n_sponsor, v_n_status, v_n_parent, v_n_leg
      from public.members m
     where m.id = v_node;

    exit when not found;

    -- The root is skipped, not stopped at: it has no parent either, so the loop
    -- ends on the next iteration anyway. Written as a skip so that "the root
    -- earns nothing" is one condition rather than an emergent property of the
    -- loop's shape.
    if v_n_sponsor is not null then

      -- Create the ledger row if this is the ancestor's first downline ID, then
      -- LOCK it. Two statements rather than one `insert ... on conflict do
      -- update ... returning`, because the row has to be locked for the whole
      -- read-modify-write and not merely at the moment of the upsert.
      insert into public.member_business (member_id)
      values (v_node)
      on conflict (member_id) do nothing;

      select b.left_count, b.right_count, b.left_carry, b.right_carry,
             b.direct_left, b.direct_right,
             b.pairs_total, b.pairs_paid, b.pairs_flushed,
             b.week_start, b.pairs_week
        into v_left_count, v_right_count, v_left_carry, v_right_carry,
             v_direct_left, v_direct_right,
             v_pairs_total, v_pairs_paid, v_pairs_flushed,
             v_week_start, v_pairs_week
        from public.member_business b
       where b.member_id = v_node
         for update;

      -- The weekly cap is reset LAZILY, here, when an activation arrives in a
      -- different IST week from the one the counter belongs to. `is distinct
      -- from` and not `<>`, because `week_start` is null on a brand-new row and
      -- `null <> date` is null, which would leave the counter untouched.
      if v_week_start is distinct from v_week then
        v_pairs_week := 0;
      end if;

      -- One new green ID on one side. `left_count`/`right_count` are lifetime
      -- totals and never go down; the carry is the matchable pool.
      if v_child_leg = 'left' then
        v_left_count := v_left_count + 1;
        v_left_carry := v_left_carry + 1;
        if v_node = v_sponsor_id then
          v_direct_left := v_direct_left + 1;
        end if;
      else
        v_right_count := v_right_count + 1;
        v_right_carry := v_right_carry + 1;
        if v_node = v_sponsor_id then
          v_direct_right := v_direct_right + 1;
        end if;
      end if;

      v_pairs   := 0;
      v_paid    := 0;
      v_flushed := 0;

      -- THE UNLOCK. Personally sponsored, one active member on each side. Note
      -- it is evaluated AFTER the increment above, so the activation that
      -- completes the unlock also gets to match on the same pass — which is
      -- what a member expects when their second direct joins the empty side.
      if v_direct_left >= 1 and v_direct_right >= 1 then
        v_pairs := least(v_left_carry, v_right_carry);

        if v_pairs > 0 then
          if v_n_status = 'blocked' then
            -- Matched and flushed. The carry is still consumed: a block is not
            -- a pause that banks pairs for later.
            v_paid := 0;
          else
            -- The cap applies to PAID pairs only. `greatest(..., 0)` guards the
            -- case where the cap was lowered below a week's already-paid count.
            v_paid := least(v_pairs, greatest(v_weekly_cap - v_pairs_week, 0));
          end if;

          v_flushed := v_pairs - v_paid;

          v_left_carry  := v_left_carry  - v_pairs;
          v_right_carry := v_right_carry - v_pairs;

          v_pairs_total   := v_pairs_total   + v_pairs;
          v_pairs_paid    := v_pairs_paid    + v_paid;
          v_pairs_flushed := v_pairs_flushed + v_flushed;
          v_pairs_week    := v_pairs_week    + v_paid;
        end if;
      end if;

      -- The carry cap, applied LAST — after matching, not before. Capping first
      -- would discard IDs that this very activation was about to pair off,
      -- which is the difference between "your weak leg caught up" and "your
      -- strong leg silently stopped counting".
      v_left_carry  := least(v_left_carry,  v_carry_cap);
      v_right_carry := least(v_right_carry, v_carry_cap);

      update public.member_business b
         set left_count    = v_left_count,
             right_count   = v_right_count,
             left_carry    = v_left_carry,
             right_carry   = v_right_carry,
             direct_left   = v_direct_left,
             direct_right  = v_direct_right,
             pairs_total   = v_pairs_total,
             pairs_paid    = v_pairs_paid,
             pairs_flushed = v_pairs_flushed,
             week_start    = v_week,
             pairs_week    = v_pairs_week,
             updated_at    = now()
       where b.member_id = v_node;

      -- ONE row for N pairs, carrying the count in `pairs`. A row per pair
      -- would make a 40-pair week forty near-identical lines in a member's
      -- statement and would make the weekly total a row count — which breaks
      -- the moment a pair is worth something other than the current rate.
      if p_credit and v_paid > 0 and v_pair_amount > 0 then
        insert into public.wallet_transactions
          (member_id, type, amount, note, income_type,
           source_member_id, source_pin_id, week_start, pairs)
        values
          (v_node, 'credit', v_pair_amount * v_paid,
           'Matching bonus — ' || v_paid::text || ' pair'
             || case when v_paid = 1 then '' else 's' end
             || ' (' || v_code || ' joined your ' || v_child_leg || ' team)',
           'matching', p_member_id, v_pin_id, v_week, v_paid);
      end if;
    end if;

    -- Step up. The side we are on relative to the NEXT node is the leg of the
    -- node we are leaving.
    v_child_leg := v_n_leg;
    v_node      := v_n_parent;
  end loop;
end
$jv_apply_activation_business$;


-- ----------------------------------------------------------------------------
-- members_activation_business — the trigger body
--
-- Thin on purpose. It does two things: it calls the engine, and it REFUSES TO
-- LET THE ENGINE BREAK AN ACTIVATION.
--
-- WHY THE EXCEPTION BLOCK IS NOT COWARDICE. An activation spends a real E-PIN
-- that a member paid for. If a bug in the income engine — a constraint it
-- trips, an arithmetic overflow, a tree shape nobody anticipated — raised
-- inside the trigger, the whole activation transaction would roll back and the
-- member would be told their E-PIN could not be used, with no way to proceed
-- and nothing they could do about it. Losing a commission row is recoverable:
-- it can be retried from the admin console. Losing the ability to activate is
-- not.
--
-- So the engine's failure is downgraded to a WARNING, which lands in the
-- Postgres log with the SQLSTATE, the message and the member's id. A plpgsql
-- `exception` block is a subtransaction, so the engine's partial writes are
-- rolled back cleanly while the activation's own writes survive — which is
-- precisely the behaviour wanted and the reason this is a handler rather than
-- an `if` over some pre-check.
--
-- AND IT IS RECORDED, not only logged. A WARNING in a Postgres log is invisible
-- to the person who can fix it, so the handler also writes an
-- `income_engine_errors` row, which the admin Income screen lists with a Retry
-- button. That INSERT runs after the subtransaction has aborted, so it commits
-- with the activation while the engine's partial work stays rolled back.
--
-- THE LOGGING INSERT HAS ITS OWN HANDLER, which is not paranoia for its own
-- sake: this whole function exists so that nothing about income can stop an
-- activation, and an un-guarded INSERT here would be a new way for exactly
-- that to happen — a full disk, a constraint added later, a permission
-- changed. If even the record-keeping fails, the WARNING above has already
-- been emitted and the activation still goes through.
--
-- AFTER, not BEFORE: the engine reads `placement_parent_id` and `leg` off the
-- row being activated, and those are written by the same UPDATE. A BEFORE
-- trigger would see them, but it would also run before the row's CHECK
-- constraints, so an activation that was about to be rejected would still have
-- paid a commission.
--
-- `returns null` because the return value of an AFTER FOR EACH ROW trigger is
-- ignored; returning `new` would merely suggest otherwise.
-- ----------------------------------------------------------------------------
create or replace function public.members_activation_business()
  returns trigger
  language plpgsql
  security definer
  set search_path = ''
as $jv_members_activation_business$
declare
  v_error text;
begin
  begin
    perform public.apply_activation_business(new.id, true);
  exception
    when others then
      -- Captured before anything else runs: `sqlerrm` and `sqlstate` describe
      -- the most recent error, and the INSERT below is itself a statement.
      v_error := sqlerrm || ' [' || sqlstate || ']';

      raise warning 'income engine failed for member % (%): %',
                    new.id, coalesce(new.member_code, '?'), v_error;

      begin
        insert into public.income_engine_errors (member_id, error)
        values (new.id, v_error);
      exception
        when others then
          raise warning 'could not record the income engine failure for member %: % [%]',
                        new.id, sqlerrm, sqlstate;
      end;
  end;

  return null;
end
$jv_members_activation_business$;


-- ----------------------------------------------------------------------------
-- The trigger itself.
--
-- `of activated_at` plus the `when` clause is what makes this fire EXACTLY
-- ONCE per member, on the transition from "never activated" to "activated", and
-- for both `activate_member` and `admin_activate_member` without either being
-- touched. A later UPDATE that rewrites `activated_at` with the same value does
-- not satisfy `old.activated_at is null`, and `members_immutable_columns`
-- would refuse a change to it anyway.
--
-- `drop trigger if exists` first, so re-applying this file replaces the trigger
-- rather than failing on a duplicate name.
-- ----------------------------------------------------------------------------
drop trigger if exists members_activation_business on public.members;
create trigger members_activation_business
  after update of activated_at on public.members
  for each row
  when (old.activated_at is null and new.activated_at is not null)
  execute function public.members_activation_business();


-- ############################################################################
-- #  BLOCK B4 — the API: one function per question                           #
-- ############################################################################

-- ----------------------------------------------------------------------------
-- assert_admin — the JV002 gate, written once
--
-- Phase 1 repeats this three-line check at the top of every `admin_*` function,
-- which was right when there were nine of them and is nine copies of a security
-- decision when there are sixteen. The wording and the SQLSTATE are identical;
-- only the duplication is gone. INTERNAL — revoked from every role, reachable
-- only from inside the `security definer` functions below.
-- ----------------------------------------------------------------------------
create or replace function public.assert_admin()
  returns void
  language plpgsql
  set search_path = ''
as $jv_assert_admin$
begin
  if not public.is_admin() then
    raise exception 'administrator privileges are required'
      using errcode = 'JV002',
            hint    = 'You need administrator privileges to do that.';
  end if;
end
$jv_assert_admin$;


-- ----------------------------------------------------------------------------
-- payout_split — the deduction arithmetic, in exactly one place
--
-- THE ORDER MATTERS AND IS PART OF THE PLAN: the admin charge is a percentage
-- of the GROSS, and TDS is a percentage of what is left AFTER it. Charging
-- both on the gross, or TDS first, gives a different number, and "5% then 2%"
-- is what the plan says.
--
-- `net` is the REMAINDER, not a third rounded percentage. Each deduction is
-- rounded to paise independently, so computing net as its own expression could
-- leave gross ≠ admin + tds + net by a paisa — which the
-- `payouts_amounts_add_up` CHECK would then reject, turning a rounding
-- subtlety into a failed payout run. Taking the remainder makes the invariant
-- true by construction.
--
-- Both the preview and the creation call this, so the number an administrator
-- approves is arithmetically the number that gets written.
-- ----------------------------------------------------------------------------
create or replace function public.payout_split(
    p_gross     numeric,
    p_admin_pct numeric,
    p_tds_pct   numeric)
  returns table (admin_charge numeric, tds numeric, net numeric)
  language sql
  immutable
  set search_path = ''
as $jv_payout_split$
  select x.admin_charge,
         x.tds,
         p_gross - x.admin_charge - x.tds
    from (
      select round(p_gross * p_admin_pct / 100.0, 2) as admin_charge,
             round((p_gross - round(p_gross * p_admin_pct / 100.0, 2))
                   * p_tds_pct / 100.0, 2)           as tds
    ) x
$jv_payout_split$;


-- ----------------------------------------------------------------------------
-- my_wallet_summary() — everything the member's Wallet screen shows, in one row
--
-- One round trip, deliberately. The screen needs a balance, two income totals,
-- a weekly subtotal, a pair count against a cap, four tree counts, two carry
-- figures and an unlock flag; fetching those as nine queries would be nine
-- chances for them to disagree with each other mid-render.
--
-- THE ACTOR IS NEVER AN ARGUMENT. It is `current_member_id()`, as with every
-- member-facing function in Phase 1: there is no parameter to tamper with, so
-- reading someone else's wallet is not a thing that can be attempted.
--
-- `week_pairs` is NOT read straight off `member_business.pairs_week`. That
-- counter is reset lazily by the engine, so in a week where the member's
-- downline has not yet activated anything it still holds LAST week's number.
-- Comparing `week_start` to the live IST week and reporting zero on a mismatch
-- is what makes "0 / 40 pairs this week" true on a Monday morning.
-- ----------------------------------------------------------------------------
create or replace function public.my_wallet_summary()
  returns table (
    member_code        text,
    balance            numeric,
    total_earned       numeric,
    referral_total     numeric,
    matching_total     numeric,
    total_paid_out     numeric,
    week_start         date,
    week_referral      numeric,
    week_matching      numeric,
    week_pairs         int,
    weekly_pair_cap    int,
    left_count         int,
    right_count        int,
    left_carry         int,
    right_carry        int,
    carry_forward_cap  int,
    direct_left        int,
    direct_right       int,
    pairs_total        int,
    pairs_paid         int,
    pairs_flushed      int,
    matching_unlocked  boolean,
    referral_amount    numeric,
    pair_amount        numeric,
    min_payout         numeric,
    bank_ready         boolean)
  language plpgsql
  security definer
  set search_path = ''
as $jv_my_wallet_summary$
declare
  v_me   uuid;
  v_week date := public.ist_week_start(now());
begin
  perform public.assert_member_not_blocked();

  v_me := public.current_member_id();

  if v_me is null then
    raise exception 'this session has no member account'
      using errcode = 'JV004',
            hint    = 'This session has no member account.';
  end if;

  return query
  select
    m.member_code,

    -- A balance is sum(credit) - sum(debit). Both halves are over ALL time:
    -- the payout debits are what keep this from growing without bound.
    (w.credits - w.debits)::numeric,

    (w.referral + w.matching)::numeric,
    w.referral::numeric,
    w.matching::numeric,

    -- Money that actually reached a bank, from the payout record rather than
    -- from the debit rows: a cancelled payout's debits are reversed, and a
    -- pending one has not been transferred yet.
    coalesce(po.paid_net, 0)::numeric,

    v_week,
    w.week_referral::numeric,
    w.week_matching::numeric,

    -- Stale-week guard. See the note above.
    (case when b.week_start = v_week then coalesce(b.pairs_week, 0) else 0 end)::int,
    s.weekly_pair_cap,

    coalesce(b.left_count, 0)::int,
    coalesce(b.right_count, 0)::int,
    coalesce(b.left_carry, 0)::int,
    coalesce(b.right_carry, 0)::int,
    s.carry_forward_cap,
    coalesce(b.direct_left, 0)::int,
    coalesce(b.direct_right, 0)::int,
    coalesce(b.pairs_total, 0)::int,
    coalesce(b.pairs_paid, 0)::int,
    coalesce(b.pairs_flushed, 0)::int,

    -- The unlock, recomputed from the same two counters the engine uses rather
    -- than stored, so the two can never drift apart.
    (coalesce(b.direct_left, 0) >= 1 and coalesce(b.direct_right, 0) >= 1),

    s.referral_amount,
    s.pair_amount,
    s.min_payout,

    -- What the payout run will check. Shown to the member so "add your bank
    -- details in Profile" is advice they can see the need for.
    (m.bank_account is not null and btrim(m.bank_account) <> ''
     and m.bank_ifsc is not null and btrim(m.bank_ifsc) <> '')

  from public.members m
  cross join public.plan_settings s
  left join public.member_business b on b.member_id = m.id
  left join lateral (
    select
      coalesce(sum(case when t.type = 'credit' then t.amount end), 0) as credits,
      coalesce(sum(case when t.type = 'debit'  then t.amount end), 0) as debits,
      coalesce(sum(case when t.income_type = 'referral' then t.amount end), 0) as referral,
      coalesce(sum(case when t.income_type = 'matching' then t.amount end), 0) as matching,
      coalesce(sum(case when t.income_type = 'referral' and t.week_start = v_week
                        then t.amount end), 0) as week_referral,
      coalesce(sum(case when t.income_type = 'matching' and t.week_start = v_week
                        then t.amount end), 0) as week_matching
      from public.wallet_transactions t
     where t.member_id = m.id
  ) w on true
  left join lateral (
    select coalesce(sum(p.net), 0) as paid_net
      from public.payouts p
     where p.member_id = m.id and p.status = 'paid'
  ) po on true
  where m.id = v_me
    and s.id;
end
$jv_my_wallet_summary$;


-- ----------------------------------------------------------------------------
-- admin_payout_preview(p_week_start) — what next week's bank run would look like
--
-- THE DEFINITION OF GROSS, which is the one thing in this file worth reading
-- twice: credits dated BEFORE the week's cutoff, minus EVERY debit regardless
-- of date.
--
-- The asymmetry is the point. Capping credits at Sunday 23:59 IST is what the
-- plan means by "balance earned up to Sunday night, paid the following week" —
-- income earned on Monday belongs to next week's run. But the debits must not
-- be date-filtered, because a debit is always LATER than the credits it
-- settles: last week's payout was created this week, and excluding it by date
-- would make last week's balance look unpaid and pay it again. Counting all
-- debits makes "already paid out" permanent.
--
-- Rows are returned for any member with a positive gross OR an existing payout
-- for the week, so the console can show both what is about to be paid and what
-- already was. `eligible` is the AND of the three conditions the creation run
-- applies, so the preview and the run cannot disagree about who gets paid.
-- ----------------------------------------------------------------------------
create or replace function public.admin_payout_preview(p_week_start date)
  returns table (
    member_id           uuid,
    member_code         text,
    full_name           text,
    mobile              text,
    status              text,
    gross               numeric,
    admin_charge        numeric,
    tds                 numeric,
    net                 numeric,
    bank_name           text,
    bank_account_holder text,
    bank_account        text,
    bank_ifsc           text,
    bank_ready          boolean,
    meets_minimum       boolean,
    already_created     boolean,
    eligible            boolean)
  language plpgsql
  security definer
  set search_path = ''
as $jv_admin_payout_preview$
declare
  v_cutoff timestamptz;
begin
  perform public.assert_admin();
  perform public.assert_payout_week(p_week_start);

  v_cutoff := public.ist_week_cutoff(p_week_start);

  return query
  with agg as (
    select t.member_id,
           coalesce(sum(case when t.type = 'credit' and t.created_at < v_cutoff
                             then t.amount end), 0)
         - coalesce(sum(case when t.type = 'debit' then t.amount end), 0) as gross
      from public.wallet_transactions t
     group by t.member_id
  )
  select
    m.id,
    m.member_code,
    m.full_name,
    m.mobile,
    m.status,
    a.gross,
    sp.admin_charge,
    sp.tds,
    sp.net,
    m.bank_name,
    m.bank_account_holder,
    m.bank_account,
    m.bank_ifsc,
    r.bank_ready,
    (a.gross >= s.min_payout) as meets_minimum,
    r.already_created,
    (a.gross >= s.min_payout and r.bank_ready and not r.already_created) as eligible
  from agg a
  join public.members m on m.id = a.member_id
  cross join public.plan_settings s
  cross join lateral (
    select
      (m.bank_account is not null and btrim(m.bank_account) <> ''
       and m.bank_ifsc is not null and btrim(m.bank_ifsc) <> '') as bank_ready,
      exists (select 1 from public.payouts p
               where p.member_id = m.id and p.week_start = p_week_start) as already_created
  ) r
  cross join lateral public.payout_split(a.gross, s.admin_charge_pct, s.tds_pct) sp
  where s.id
    and (a.gross > 0 or r.already_created)
  order by m.member_code;
end
$jv_admin_payout_preview$;


-- ----------------------------------------------------------------------------
-- admin_create_payouts(p_week_start) — the weekly run
--
-- Creates one `payouts` row per eligible member AND, in the same transaction,
-- the three DEBIT wallet rows that take the gross out of their wallet. That
-- pairing is the heart of the design: the wallet drops the instant the payout
-- exists, so the same balance cannot be included in next week's run, and an
-- administrator who creates the payouts twice produces nothing the second time.
--
-- THREE DEBIT ROWS, NOT ONE, because a member is entitled to see what was
-- deducted and why. `payout` carries the net, `admin_charge` and `tds` carry
-- the deductions, all three link back by `payout_id`, and together they sum to
-- exactly the gross. A single net debit would make the wallet balance correct
-- and the statement unexplainable.
--
-- ONLY FOR A FINISHED WEEK (JV401). Running it mid-week would pay a balance
-- that is still growing and would permanently mis-date the remainder.
--
-- THE ADVISORY LOCK is belt to the UNIQUE constraint's braces. The constraint
-- already makes a double payout impossible; the lock makes two simultaneous
-- runs for the same week SERIAL rather than racing, so the counts this function
-- returns are honest instead of each run reporting rows the other created.
-- Transaction-scoped, so it is released by commit or rollback without a
-- cleanup path.
--
-- Members without a bank account and IFSC are SKIPPED, not failed: their
-- balance stays in the wallet and is picked up by a later week's run once they
-- have filled the details in. Same for a balance below `min_payout`.
-- ----------------------------------------------------------------------------
create or replace function public.admin_create_payouts(p_week_start date)
  returns table (
    created           int,
    total_gross       numeric,
    total_net         numeric,
    skipped_no_bank   int,
    skipped_below_min int,
    already_existing  int)
  language plpgsql
  security definer
  set search_path = ''
as $jv_admin_create_payouts$
declare
  v_cutoff    timestamptz;
  v_week_end  date;
  v_min       numeric;
  v_admin_pct numeric;
  v_tds_pct   numeric;
  v_uid       uuid;

  v_created     int := 0;
  v_gross_total numeric := 0;
  v_net_total   numeric := 0;
  v_no_bank     int := 0;
  v_below_min   int := 0;
  v_existing    int := 0;

  v_payout_id uuid;
  v_split     record;
  r           record;
begin
  perform public.assert_admin();
  perform public.assert_payout_week(p_week_start);

  v_cutoff   := public.ist_week_cutoff(p_week_start);
  v_week_end := public.ist_week_end(p_week_start);

  -- The cutoff is the following Monday 00:00 IST. Still in the future means the
  -- week is still running.
  if v_cutoff > now() then
    raise exception 'the week beginning % has not finished yet', p_week_start
      using errcode = 'JV401',
            detail  = 'the week closes at ' || v_cutoff::text,
            hint    = 'Payouts can only be created for a week that has finished.';
  end if;

  -- Two-key form: one key names the subsystem, the other the week, so runs for
  -- different weeks do not block each other.
  perform pg_advisory_xact_lock(hashtext('jeevon.payouts'), hashtext(p_week_start::text));

  select s.min_payout, s.admin_charge_pct, s.tds_pct
    into v_min, v_admin_pct, v_tds_pct
    from public.plan_settings s
   where s.id;

  -- `auth.uid()` survives `security definer` unchanged, so this records the
  -- administrator who pressed the button and not the function's owner.
  v_uid := (select auth.uid());

  for r in
    with agg as (
      select t.member_id,
             coalesce(sum(case when t.type = 'credit' and t.created_at < v_cutoff
                               then t.amount end), 0)
           - coalesce(sum(case when t.type = 'debit' then t.amount end), 0) as gross
        from public.wallet_transactions t
       group by t.member_id
    )
    select m.id as member_id,
           m.member_code,
           a.gross,
           m.bank_name,
           m.bank_account_holder,
           m.bank_account,
           m.bank_ifsc,
           (m.bank_account is not null and btrim(m.bank_account) <> ''
            and m.bank_ifsc is not null and btrim(m.bank_ifsc) <> '') as bank_ready,
           exists (select 1 from public.payouts p
                    where p.member_id = m.id and p.week_start = p_week_start) as already_created
      from agg a
      join public.members m on m.id = a.member_id
     where a.gross > 0
     order by m.member_code
  loop
    if r.already_created then
      v_existing := v_existing + 1;
      continue;
    end if;

    if r.gross < v_min then
      v_below_min := v_below_min + 1;
      continue;
    end if;

    if not r.bank_ready then
      v_no_bank := v_no_bank + 1;
      continue;
    end if;

    select sp.admin_charge, sp.tds, sp.net
      into v_split
      from public.payout_split(r.gross, v_admin_pct, v_tds_pct) sp;

    -- Nothing left to transfer after deductions. Unreachable while
    -- `plan_settings_deductions_under_100` holds and `min_payout` is positive,
    -- and `payouts_net_positive` would reject the row anyway, so it is checked
    -- here rather than raised from a constraint the administrator cannot read.
    if v_split.net <= 0 then
      v_below_min := v_below_min + 1;
      continue;
    end if;

    -- Reset before the insert. `returning ... into` does NOT clear the variable
    -- when `on conflict do nothing` inserts no row, so without this line a
    -- conflict would silently re-use the previous iteration's payout id and
    -- attach this member's debits to another member's payout.
    v_payout_id := null;

    insert into public.payouts
      (member_id, week_start, week_end, gross, admin_charge, tds, net,
       bank_name, bank_account_holder, bank_account, bank_ifsc, status, created_by)
    values
      (r.member_id, p_week_start, v_week_end, r.gross,
       v_split.admin_charge, v_split.tds, v_split.net,
       r.bank_name, r.bank_account_holder, r.bank_account, r.bank_ifsc,
       'pending', v_uid)
    on conflict (member_id, week_start) do nothing
    returning id into v_payout_id;

    if v_payout_id is null then
      -- Another transaction got there first, despite the lock (a run started
      -- before this one took it). Counted, not failed.
      v_existing := v_existing + 1;
      continue;
    end if;

    -- The net: what the bank transfer will carry.
    insert into public.wallet_transactions
      (member_id, type, amount, note, income_type, payout_id, week_start)
    values
      (r.member_id, 'debit', v_split.net,
       'Weekly payout for ' || to_char(p_week_start, 'DD Mon YYYY')
         || ' to ' || to_char(v_week_end, 'DD Mon YYYY'),
       'payout', v_payout_id, p_week_start);

    if v_split.admin_charge > 0 then
      insert into public.wallet_transactions
        (member_id, type, amount, note, income_type, payout_id, week_start)
      values
        (r.member_id, 'debit', v_split.admin_charge,
         'Administration charge (' || v_admin_pct::text || '%) on '
           || to_char(p_week_start, 'DD Mon YYYY') || ' payout',
         'admin_charge', v_payout_id, p_week_start);
    end if;

    if v_split.tds > 0 then
      insert into public.wallet_transactions
        (member_id, type, amount, note, income_type, payout_id, week_start)
      values
        (r.member_id, 'debit', v_split.tds,
         'TDS (' || v_tds_pct::text || '%) on '
           || to_char(p_week_start, 'DD Mon YYYY') || ' payout',
         'tds', v_payout_id, p_week_start);
    end if;

    v_created     := v_created + 1;
    v_gross_total := v_gross_total + r.gross;
    v_net_total   := v_net_total + v_split.net;
  end loop;

  return query
    select v_created, v_gross_total, v_net_total,
           v_no_bank, v_below_min, v_existing;
end
$jv_admin_create_payouts$;


-- ----------------------------------------------------------------------------
-- admin_list_payouts(p_week_start) — the week's payout rows, or all of them
--
-- `null` means every week, newest first, which is the "payout history" view.
-- The member columns are joined here rather than embedded by the client so the
-- CSV export has one shape to read and the bank file cannot be built from a
-- half-loaded embed.
-- ----------------------------------------------------------------------------
create or replace function public.admin_list_payouts(p_week_start date default null)
  returns table (
    id                  uuid,
    member_id           uuid,
    member_code         text,
    full_name           text,
    mobile              text,
    week_start          date,
    week_end            date,
    gross               numeric,
    admin_charge        numeric,
    tds                 numeric,
    net                 numeric,
    bank_name           text,
    bank_account_holder text,
    bank_account        text,
    bank_ifsc           text,
    status              text,
    reference           text,
    created_at          timestamptz,
    handled_at          timestamptz)
  language plpgsql
  security definer
  set search_path = ''
as $jv_admin_list_payouts$
begin
  perform public.assert_admin();

  return query
  select p.id, p.member_id, m.member_code, m.full_name, m.mobile,
         p.week_start, p.week_end, p.gross, p.admin_charge, p.tds, p.net,
         p.bank_name, p.bank_account_holder, p.bank_account, p.bank_ifsc,
         p.status, p.reference, p.created_at, p.handled_at
    from public.payouts p
    join public.members m on m.id = p.member_id
   where p_week_start is null or p.week_start = p_week_start
   order by p.week_start desc, m.member_code;
end
$jv_admin_list_payouts$;


-- ----------------------------------------------------------------------------
-- admin_mark_payouts_paid(p_ids, p_reference) — the transfer has been made
--
-- `and status = 'pending'` in the WHERE is the idempotency: re-submitting the
-- same selection marks nothing a second time and cannot overwrite the UTR of a
-- payout that is already settled.
--
-- The reference is REQUIRED (JV410). A payout marked paid with no UTR is a row
-- that cannot be reconciled against a bank statement, which defeats the point
-- of recording it at all.
-- ----------------------------------------------------------------------------
create or replace function public.admin_mark_payouts_paid(
    p_ids       uuid[],
    p_reference text)
  returns table (marked int)
  language plpgsql
  security definer
  set search_path = ''
as $jv_admin_mark_payouts_paid$
declare
  v_marked int;
begin
  perform public.assert_admin();

  if p_ids is null
     or array_length(p_ids, 1) is null
     or btrim(coalesce(p_reference, '')) = ''
  then
    raise exception 'a payout selection and a payment reference are both required'
      using errcode = 'JV410',
            hint    = 'Select at least one pending payout and enter the bank reference (UTR).';
  end if;

  update public.payouts p
     set status     = 'paid',
         reference  = btrim(p_reference),
         handled_at = now(),
         handled_by = (select auth.uid())
   where p.id = any (p_ids)
     and p.status = 'pending';

  get diagnostics v_marked = row_count;

  if v_marked = 0 then
    raise exception 'none of the % selected payout(s) were pending',
                    coalesce(array_length(p_ids, 1), 0)
      using errcode = 'JV410',
            hint    = 'Select at least one pending payout and enter the bank reference (UTR).';
  end if;

  return query select v_marked;
end
$jv_admin_mark_payouts_paid$;


-- ----------------------------------------------------------------------------
-- admin_cancel_payout(p_id) — undo a payout that has not been transferred
--
-- PENDING ONLY (JV402). Cancelling a `paid` payout would claim money back into
-- a wallet that has already left the bank, and cancelling a cancelled one would
-- credit the gross twice.
--
-- The reversal is ONE credit for the full GROSS, not three mirror-image
-- credits. The three debits summed to the gross, so one credit of the gross
-- restores the balance exactly, and it reads as the single event it was: the
-- payout was called off. `payout_id` links it to the cancelled row, so the
-- statement explains itself.
--
-- `for update` on the payout row, so two administrators pressing Cancel at the
-- same moment cannot both pass the pending check and both credit the gross.
-- ----------------------------------------------------------------------------
create or replace function public.admin_cancel_payout(p_id uuid)
  returns table (
    id          uuid,
    member_id   uuid,
    week_start  date,
    gross       numeric,
    status      text)
  language plpgsql
  security definer
  set search_path = ''
as $jv_admin_cancel_payout$
declare
  v_member uuid;
  v_week   date;
  v_gross  numeric;
  v_status text;
begin
  perform public.assert_admin();

  select p.member_id, p.week_start, p.gross, p.status
    into v_member, v_week, v_gross, v_status
    from public.payouts p
   where p.id = p_id
     for update;

  if not found then
    raise exception 'no payout with id %', p_id
      using errcode = 'JV402',
            hint    = 'Only a pending payout can be cancelled.';
  end if;

  if v_status <> 'pending' then
    raise exception 'payout % is % and cannot be cancelled', p_id, v_status
      using errcode = 'JV402',
            detail  = 'status ' || v_status,
            hint    = 'Only a pending payout can be cancelled.';
  end if;

  update public.payouts p
     set status     = 'cancelled',
         handled_at = now(),
         handled_by = (select auth.uid())
   where p.id = p_id;

  insert into public.wallet_transactions
    (member_id, type, amount, note, income_type, payout_id, week_start)
  values
    (v_member, 'credit', v_gross,
     'Payout for ' || to_char(v_week, 'DD Mon YYYY') || ' cancelled — balance restored',
     'payout_reversal', p_id, v_week);

  return query select p_id, v_member, v_week, v_gross, 'cancelled'::text;
end
$jv_admin_cancel_payout$;


-- ----------------------------------------------------------------------------
-- admin_list_income_errors(p_include_resolved) — activations that earned nothing
--
-- The admin Income screen's alert list. Unresolved by default, because an
-- unresolved row is a member who is owed money and has not been paid it, and
-- that is the only reason this screen exists. The resolved ones are available
-- for an audit but are not the thing anybody needs to act on.
--
-- Joined to `members` here rather than embedded by the client, so the Retry
-- button has the member's code to show and their id to send in one row.
-- ----------------------------------------------------------------------------
create or replace function public.admin_list_income_errors(
    p_include_resolved boolean default false)
  returns table (
    id           uuid,
    member_id    uuid,
    member_code  text,
    full_name    text,
    error        text,
    created_at   timestamptz,
    resolved_at  timestamptz,
    activated_at timestamptz)
  language plpgsql
  security definer
  set search_path = ''
as $jv_admin_list_income_errors$
begin
  perform public.assert_admin();

  return query
  select e.id, e.member_id, m.member_code, m.full_name, e.error,
         e.created_at, e.resolved_at, m.activated_at
    from public.income_engine_errors e
    join public.members m on m.id = e.member_id
   where coalesce(p_include_resolved, false) or e.resolved_at is null
   order by e.created_at desc;
end
$jv_admin_list_income_errors$;


-- ----------------------------------------------------------------------------
-- admin_retry_activation_income(p_member_id) — run the engine again, once
--
-- WHY THIS CANNOT DOUBLE-PAY, stated as the chain of facts it rests on, because
-- "it checks first" is not a good enough answer for a function that mints money:
--
--   1. IT ONLY RUNS WHILE AN UNRESOLVED ERROR ROW EXISTS. No unresolved row,
--      JV411, nothing happens. The rows are taken `for update` and the whole
--      call is behind an advisory lock on the member, so two administrators
--      clicking Retry at the same instant are serialised: the first resolves
--      the rows, the second finds none and is refused.
--   2. AN UNRESOLVED ROW MEANS NOTHING WAS WRITTEN. The trigger's handler is a
--      subtransaction, so when the engine raised, its referral credit, its
--      matching credits AND its `member_business` increments were all rolled
--      back together. There is no partial state to reconcile — which is what
--      lets this be a plain re-run instead of a diff.
--   3. AND IT STILL CHECKS THE WALLET ANYWAY. If a credit for this activation
--      already exists, the engine is not re-run at all; the error rows are
--      simply marked resolved. That covers the one case (2) does not: a stale
--      error row left behind by a run that actually succeeded.
--
--   Point 3 alone would NOT be sufficient, and it is worth saying why, because
--   it is the obvious implementation. A member whose sponsor is the network
--   root and whose only ancestor is the root earns no wallet row at all on a
--   successful run, while their ancestors' `member_business` counts DO move. A
--   wallet-only check would read that as "never ran" and re-run it, double
--   counting a leg. Point 1 is what rules that out.
--
-- `p_credit = true`: this is a retry of real income, not a replay of history.
-- And it RAISES if the engine fails again — the whole transaction rolls back,
-- the error rows stay unresolved, and the administrator sees why rather than a
-- row that silently marks itself fixed.
-- ----------------------------------------------------------------------------
create or replace function public.admin_retry_activation_income(p_member_id uuid)
  returns table (
    member_id        uuid,
    member_code      text,
    credited         boolean,
    already_credited boolean,
    errors_resolved  int)
  language plpgsql
  security definer
  set search_path = ''
as $jv_admin_retry_activation_income$
declare
  v_code       text;
  v_activated  timestamptz;
  v_unresolved int;
  v_already    boolean;
  v_resolved   int;
begin
  perform public.assert_admin();

  if p_member_id is null then
    raise exception 'a member is required'
      using errcode = 'JV411',
            hint    = 'There is nothing to retry for that member.';
  end if;

  perform pg_advisory_xact_lock(hashtext('jeevon.income_retry'), hashtext(p_member_id::text));

  select m.member_code, m.activated_at
    into v_code, v_activated
    from public.members m
   where m.id = p_member_id;

  if not found or v_activated is null then
    raise exception 'member % has no activation to retry income for', p_member_id
      using errcode = 'JV411',
            hint    = 'There is nothing to retry for that member.';
  end if;

  -- Step 1. `for update` holds the rows for the rest of the transaction, so the
  -- count and the resolve below cannot straddle another administrator's retry.
  --
  -- The locking SELECT is wrapped in a subquery with the aggregate OUTSIDE it,
  -- because `select count(*) … for update` is rejected outright: PostgreSQL
  -- will not lock rows for a query that does not return them.
  select count(*)::int
    into v_unresolved
    from (
      select e.id
        from public.income_engine_errors e
       where e.member_id = p_member_id
         and e.resolved_at is null
         for update
    ) locked;

  if v_unresolved = 0 then
    raise exception 'no unresolved income error for member %', v_code
      using errcode = 'JV411',
            hint    = 'There is nothing to retry for that member.';
  end if;

  -- Step 3. The belt to step 2's braces.
  v_already := exists (
    select 1
      from public.wallet_transactions t
     where t.source_member_id = p_member_id
       and t.income_type in ('referral', 'matching')
  );

  if not v_already then
    perform public.apply_activation_business(p_member_id, true);
  end if;

  update public.income_engine_errors e
     set resolved_at = now(),
         resolved_by = (select auth.uid())
   where e.member_id = p_member_id
     and e.resolved_at is null;

  get diagnostics v_resolved = row_count;

  return query select p_member_id, v_code, (not v_already), v_already, v_resolved;
end
$jv_admin_retry_activation_income$;


-- ----------------------------------------------------------------------------
-- admin_income_summary() — the whole plan's state, as one row
--
-- The admin Income screen's tiles. `pairs_total`/`paid`/`flushed` come from
-- `member_business` rather than from counting wallet rows, because a flushed
-- pair has no wallet row by definition — it is precisely the pair that was not
-- paid — and "how much are we flushing" is the number that tells an operator
-- whether the weekly cap is set sensibly.
--
-- `wallet_balance` is the system's total liability to its members: every credit
-- ever written minus every debit. It should equal the sum of what the Wallet
-- screens show, and if it ever does not, one of the two is wrong.
-- ----------------------------------------------------------------------------
create or replace function public.admin_income_summary()
  returns table (
    members_total       int,
    members_active      int,
    activations         int,
    referral_paid       numeric,
    matching_paid       numeric,
    pairs_total         int,
    pairs_paid          int,
    pairs_flushed       int,
    wallet_balance      numeric,
    payouts_pending     int,
    payouts_pending_net numeric,
    payouts_paid        int,
    payouts_paid_net    numeric,
    admin_charges       numeric,
    tds_total           numeric)
  language plpgsql
  security definer
  set search_path = ''
as $jv_admin_income_summary$
begin
  perform public.assert_admin();

  return query
  select
    mm.members_total,
    mm.members_active,
    mm.activations,
    ww.referral_paid,
    ww.matching_paid,
    bb.pairs_total,
    bb.pairs_paid,
    bb.pairs_flushed,
    ww.wallet_balance,
    pp.payouts_pending,
    pp.payouts_pending_net,
    pp.payouts_paid,
    pp.payouts_paid_net,
    ww.admin_charges,
    ww.tds_total
  from (
    select count(*)::int                                                as members_total,
           count(*) filter (where m.status = 'active')::int             as members_active,
           count(*) filter (where m.activated_at is not null)::int      as activations
      from public.members m
  ) mm
  cross join (
    select coalesce(sum(case when t.income_type = 'referral' then t.amount end), 0) as referral_paid,
           coalesce(sum(case when t.income_type = 'matching' then t.amount end), 0) as matching_paid,
           coalesce(sum(case when t.income_type = 'admin_charge' then t.amount end), 0) as admin_charges,
           coalesce(sum(case when t.income_type = 'tds' then t.amount end), 0) as tds_total,
           coalesce(sum(case when t.type = 'credit' then t.amount
                             else -t.amount end), 0)                    as wallet_balance
      from public.wallet_transactions t
  ) ww
  cross join (
    select coalesce(sum(b.pairs_total), 0)::int   as pairs_total,
           coalesce(sum(b.pairs_paid), 0)::int    as pairs_paid,
           coalesce(sum(b.pairs_flushed), 0)::int as pairs_flushed
      from public.member_business b
  ) bb
  cross join (
    select count(*) filter (where p.status = 'pending')::int                       as payouts_pending,
           coalesce(sum(p.net) filter (where p.status = 'pending'), 0)             as payouts_pending_net,
           count(*) filter (where p.status = 'paid')::int                          as payouts_paid,
           coalesce(sum(p.net) filter (where p.status = 'paid'), 0)                as payouts_paid_net
      from public.payouts p
  ) pp;
end
$jv_admin_income_summary$;


-- ############################################################################
-- #  BLOCK B5 — row level security, table grants, execute grants             #
-- ############################################################################
--
-- The same two-layer shape Phase 1 establishes: the PRIVILEGE layer decides
-- what a role may attempt, the POLICY layer decides which rows it sees, and RLS
-- with no matching policy denies everything.
--
-- WHAT IS DIFFERENT HERE, AND DELIBERATELY SO: Phase 1 granted `authenticated`
-- UPDATE and DELETE on `wallet_transactions` so that a member's write would be
-- refused by the absent POLICY — "modify zero rows" rather than a privilege
-- error. The three tables added by this file go the stricter way: no write
-- privilege at all, so a client write is refused by Postgres with 42501 before
-- any row is considered. These are money tables. An error an administrator can
-- find in a log is better than a silent no-op, and `42501` already maps to
-- "That change is not allowed from your account." in `src/lib/errors.js`.
--
-- `anon` gets nothing on any of the three. There is no anonymous view of
-- anybody's earnings, not even an empty one.
-- ############################################################################

alter table public.plan_settings         enable row level security;
alter table public.member_business       enable row level security;
alter table public.payouts               enable row level security;
alter table public.income_engine_errors  enable row level security;


-- ----------------------------------------------------------------------------
-- plan_settings — readable by any signed-in member, writable by nobody
--
-- A member has to be able to see the pair rate and the weekly cap, or the
-- Wallet screen's "12 / 40 pairs this week" is a number they have to take on
-- faith. `using (true)` over one row of plan constants is not a leak; the plan
-- is published to every distributor on paper.
-- ----------------------------------------------------------------------------
drop policy if exists plan_settings_select_authenticated on public.plan_settings;
create policy plan_settings_select_authenticated
  on public.plan_settings
  for select
  to authenticated
  using (true);


-- ----------------------------------------------------------------------------
-- member_business — own row, or an administrator's view of all of them
--
-- `not public.is_blocked()` matches the Phase 1 pattern on every member-owned
-- table: a blocked member reads zero rows rather than an error, and the
-- revocation design does the rest.
-- ----------------------------------------------------------------------------
drop policy if exists member_business_select_own on public.member_business;
create policy member_business_select_own
  on public.member_business
  for select
  to authenticated
  using (member_id = public.current_member_id() and not public.is_blocked());

drop policy if exists member_business_select_admin on public.member_business;
create policy member_business_select_admin
  on public.member_business
  for select
  to authenticated
  using (public.is_admin());


-- ----------------------------------------------------------------------------
-- payouts — own rows, or an administrator's view of all of them
-- ----------------------------------------------------------------------------
drop policy if exists payouts_select_own on public.payouts;
create policy payouts_select_own
  on public.payouts
  for select
  to authenticated
  using (member_id = public.current_member_id() and not public.is_blocked());

drop policy if exists payouts_select_admin on public.payouts;
create policy payouts_select_admin
  on public.payouts
  for select
  to authenticated
  using (public.is_admin());


-- ----------------------------------------------------------------------------
-- income_engine_errors — administrators only
--
-- NO member-facing policy, deliberately, and this is the one table in the file
-- where that asymmetry is worth justifying. The row is a stack trace: it holds
-- a SQLSTATE and whatever text the engine raised. Showing a member "23514:
-- member_business_pairs_add_up" tells them nothing they can act on and invites
-- a support call about a bug they cannot see. What they SHOULD see is the
-- credit, once an administrator has retried it — and until then their wallet
-- honestly shows the balance they have.
-- ----------------------------------------------------------------------------
drop policy if exists income_engine_errors_select_admin on public.income_engine_errors;
create policy income_engine_errors_select_admin
  on public.income_engine_errors
  for select
  to authenticated
  using (public.is_admin());


-- ----------------------------------------------------------------------------
-- Table privileges
--
--   table                  anon   authenticated   service_role
--   plan_settings          —      select          all
--   member_business        —      select          all
--   payouts                —      select          all
--   income_engine_errors   —      select          all
--
-- `service_role` is granted explicitly rather than inherited from Supabase's
-- default privileges, for the reason Phase 1's block A3 documents at length:
-- those defaults exist on production and not on `jeevon_test`, so relying on
-- them would make the ACL a property of the instance rather than of this file.
--
-- Every `revoke` precedes its `grant`, so the result is the same whether or not
-- the privilege was already held.
-- ----------------------------------------------------------------------------
revoke all on public.plan_settings        from anon, authenticated, public;
revoke all on public.member_business      from anon, authenticated, public;
revoke all on public.payouts              from anon, authenticated, public;
revoke all on public.income_engine_errors from anon, authenticated, public;

grant select on public.plan_settings        to authenticated;
grant select on public.member_business      to authenticated;
grant select on public.payouts              to authenticated;
grant select on public.income_engine_errors to authenticated;

grant select, insert, update, delete on public.plan_settings        to service_role;
grant select, insert, update, delete on public.member_business      to service_role;
grant select, insert, update, delete on public.payouts              to service_role;
grant select, insert, update, delete on public.income_engine_errors to service_role;


-- ----------------------------------------------------------------------------
-- members.bank_account_holder joins the member-editable whitelist
--
-- Additive: Phase 1's `grant update (…19 columns…)` is untouched, and this adds
-- the twentieth. The column grant IS the whitelist — `revoke all` in Phase 1
-- removed UPDATE entirely, so anything not explicitly granted stays unwritable,
-- which is why a new column has to be named here to become editable and fails
-- closed otherwise.
-- ----------------------------------------------------------------------------
grant update (bank_account_holder) on public.members to authenticated;


-- ----------------------------------------------------------------------------
-- Execute privileges
--
-- The Phase 1 pattern exactly: REVOKE FROM EVERY ROLE BY NAME, then grant the
-- intended list. `revoke … from public` alone is not enough on a real Supabase
-- instance, because `pg_default_acl` carries per-role EXECUTE grants that are
-- written into `proacl` at CREATE time and are not touched by revoking the
-- PUBLIC pseudo-role. Without the named revokes every function in this file
-- would come out callable by `anon` on production and correctly restricted on
-- `jeevon_test` — and the two databases would disagree about who may create a
-- payout.
--
-- THE INTERNAL LIST, and why each member of it is there:
--
--   apply_activation_business   takes the member as an argument and WRITES the
--                               wallet. A client that could call it could mint
--                               itself a referral bonus, or replay an
--                               activation and double every ancestor's counts.
--                               The only legitimate callers are the trigger and
--                               the back-fill.
--   members_activation_business a trigger function; not callable from SQL anyway.
--   assert_admin                a guard, not a feature.
--   assert_payout_week          the same.
--   payout_split                pure arithmetic over three numbers, useful only
--                               to something that already has the gross.
--   ist_week_*                  date helpers. Harmless, and granting them would
--                               invite the frontend to compute week boundaries
--                               in SQL instead of letting the RPCs do it, which
--                               is how two definitions of "this week" appear.
-- ----------------------------------------------------------------------------

-- MEMBER
revoke execute on function public.my_wallet_summary()
  from public, anon, authenticated, service_role, supabase_auth_admin;
grant  execute on function public.my_wallet_summary() to authenticated;

-- ADMIN — granted to `authenticated`, gated internally by is_admin()
revoke execute on function public.admin_payout_preview(date)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.admin_create_payouts(date)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.admin_list_payouts(date)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.admin_mark_payouts_paid(uuid[], text)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.admin_cancel_payout(uuid)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.admin_income_summary()
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.admin_list_income_errors(boolean)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.admin_retry_activation_income(uuid)
  from public, anon, authenticated, service_role, supabase_auth_admin;

grant execute on function public.admin_payout_preview(date)              to authenticated;
grant execute on function public.admin_create_payouts(date)              to authenticated;
grant execute on function public.admin_list_payouts(date)                to authenticated;
grant execute on function public.admin_mark_payouts_paid(uuid[], text)   to authenticated;
grant execute on function public.admin_cancel_payout(uuid)               to authenticated;
grant execute on function public.admin_income_summary()                  to authenticated;
grant execute on function public.admin_list_income_errors(boolean)       to authenticated;
grant execute on function public.admin_retry_activation_income(uuid)     to authenticated;

-- INTERNAL — reachable only from inside another security-definer function
revoke execute on function public.apply_activation_business(uuid, boolean)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.members_activation_business()
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.assert_admin()
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.assert_payout_week(date)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.payout_split(numeric, numeric, numeric)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.ist_week_start(timestamptz)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.ist_week_end(date)
  from public, anon, authenticated, service_role, supabase_auth_admin;
revoke execute on function public.ist_week_cutoff(date)
  from public, anon, authenticated, service_role, supabase_auth_admin;


-- ############################################################################
-- #  BLOCK B6 — the back-fill                                               #
-- ############################################################################
--
-- Replays every activation that already happened, in `activated_at` order,
-- with `p_credit = false`.
--
-- WHY IT IS NEEDED. Without it, `member_business` would start empty and the
-- first activation after this migration would see every ancestor with
-- `direct_left = 0`, `direct_right = 0` and empty carries. Members with a full
-- tree would be locked out of matching until they happened to sponsor two more
-- people, and the carry-forward of everything built before today would be lost.
--
-- WHY IT PAYS NOTHING. `p_credit = false` skips both wallet inserts. Nobody is
-- owed back-pay for income the plan was not yet promising, and crediting
-- months of history in one transaction would create a payout run nobody
-- budgeted for. The counts come out right; the wallet starts at zero.
--
-- WHY THE EMPTINESS GUARD. This is the one statement in the file that is not
-- naturally idempotent — replaying the history twice would double every count.
-- `if not exists (select 1 from member_business)` makes a second application of
-- this migration a no-op. The corollary is the documented way to REBUILD the
-- ledger if it is ever found to be wrong:
--
--     truncate public.member_business;
--     -- then re-run just this block, or re-apply the whole file
--
-- `activated_at` order with `id` as a tiebreak, because path dependence is real
-- here: which pairs were matched in which week depends on the sequence, and two
-- members activated in the same transaction share a timestamp to the
-- microsecond.
-- ############################################################################

do $jv_wallet_income_backfill$
declare
  v_row     record;
  v_replayed int := 0;
begin
  if exists (select 1 from public.member_business) then
    raise notice 'member_business already populated; back-fill skipped';
    return;
  end if;

  for v_row in
    select m.id
      from public.members m
     where m.activated_at is not null
     order by m.activated_at, m.id
  loop
    perform public.apply_activation_business(v_row.id, false);
    v_replayed := v_replayed + 1;
  end loop;

  raise notice 'back-filled the business ledger from % activation(s), no back-pay', v_replayed;
end
$jv_wallet_income_backfill$;


-- ---------------------------------------------------------------- END PHASE 2a
