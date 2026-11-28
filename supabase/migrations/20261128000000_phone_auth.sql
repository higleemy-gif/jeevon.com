-- ============================================================================
-- Phase 1 addendum — phone-number authentication
--
-- The login identity moves from the email address to the mobile number. GoTrue
-- sends a six-digit OTP over Twilio SMS, the browser verifies it, and the
-- `auth.users` row GoTrue inserts carries `phone` instead of `email`.
--
-- This file is the SCHEMA half of that change. The BEHAVIOUR half is an edit to
-- `register_member` and `on_auth_user_created` in
-- `20261101000000_mlm_phase_1.sql` — in place, because those two functions are
-- `create or replace` and the Phase 1 file is the single definition of both.
-- Splitting them would leave two definitions of the same function in the
-- migration set and make "which one is live" depend on apply order.
--
-- Apply it with the project's own runner:
--
--   npm run db:migrate -- supabase/migrations/20261128000000_phone_auth.sql
--   npm run db:migrate -- supabase/migrations/20261128000000_phone_auth.sql --dry-run
--
-- Additive and safe to re-run. It adds no column, drops no column, and rewrites
-- no row: one NOT NULL comes off, one unique index goes on.
--
-- THE TWO CHANGES, and why each is the whole of its requirement.
--
--   1. `members.email` becomes NULLABLE. Email is now an optional profile field
--      collected on the registration form, and `register_member` reads it from
--      the payload rather than from the auth user. A registrant who leaves it
--      blank must still get a `members` row, so the NOT NULL has to go — with it
--      in place, every phone registration would die on a 23502 that GoTrue
--      reports as a generic "Database error saving new user".
--
--   2. `members.mobile` becomes UNIQUE. The mobile is the login identity now, so
--      two members holding the same number is the same corruption two members
--      holding the same email address used to be: one number, two accounts, and
--      no way for an OTP to say which one it signed in. `register_member`
--      pre-checks it and raises JV102, but the pre-check is a SELECT followed by
--      an INSERT and under READ COMMITTED two concurrent registrations of the
--      same number both pass it. The index is the mechanism; the pre-check is
--      only the good error message.
--
--      NOT a partial index: `mobile` is NOT NULL, so there are no null rows to
--      exclude and nothing to filter on.
--
-- WHAT IS DELIBERATELY LEFT ALONE.
--
--   * `members_email_key` STAYS. A nullable column with a UNIQUE constraint is
--     exactly the rule we want for an optional email: Postgres treats nulls as
--     distinct, so any number of members may have no email at all, while two
--     members may not share one if both give one.
--
--   * `members_mobile_format` (`^[0-9]{7,15}$`) stays as it is. The stored value
--     is now derived from the E.164 phone GoTrue holds, with the non-digits
--     stripped — `+919876543210` becomes `919876543210`, twelve digits, which is
--     inside the existing range. No constraint needs widening.
--
--   * No RLS policy, column grant, trigger, placement rule or E-PIN object is
--     touched by this file.
--
-- ONE KNOWN PRECONDITION. If the target database already holds two `members`
-- rows with the same `mobile` — test data, most likely — the index cannot be
-- built and this migration fails with Postgres naming the duplicated value. That
-- is the correct outcome: the duplicates have to be resolved by hand, because
-- which of the two accounts owns the number is not a question a migration can
-- answer. Find them first with:
--
--   select mobile, count(*) from public.members group by mobile having count(*) > 1;
-- ============================================================================


-- ----------------------------------------------------------------------------
-- 1. An optional email.
--
-- `drop not null` is idempotent in the only sense that matters here: applying it
-- to an already-nullable column is accepted and changes nothing. No `if exists`
-- guard is needed or available.
-- ----------------------------------------------------------------------------
alter table public.members alter column email drop not null;


-- ----------------------------------------------------------------------------
-- 2. One member per mobile number.
--
-- The name is `members_mobile_unique` rather than `members_mobile_key` because
-- it is an index, not a table constraint, and the Phase 1 file reserves the
-- `_key` suffix for the constraint-backed uniques (`members_email_key`,
-- `members_member_code_key`). `register_member`'s `unique_violation` handler
-- matches on this exact string to raise JV102 — if it is ever renamed, that
-- handler must be renamed with it or a duplicate number starts arriving in the
-- browser as a bare 23505.
-- ----------------------------------------------------------------------------
create unique index if not exists members_mobile_unique on public.members (mobile);


-- ----------------------------------------------------------------------------
-- Documentation, so the next reader of the table does not have to find this file.
-- ----------------------------------------------------------------------------
comment on column public.members.mobile is
  'The login identity. Digits only, derived from auth.users.phone by register_member. Unique (members_mobile_unique).';

comment on column public.members.email is
  'Optional profile field, collected on the registration form. NEVER used for login or OTP. Unique when present (members_email_key).';
