#!/usr/bin/env node
/**
 * Bootstraps the `jeevon_test` database so the UNMODIFIED Phase 1 migration can
 * be applied to it.
 *
 * A database created with a plain `create database jeevon_test` on a self-hosted
 * Supabase server has none of the things Supabase itself provides: no `auth`
 * schema, no `auth.users`, no `auth.uid()`, no `storage` tables, and none of the
 * roles the migration grants to. The migration would fail on its first reference
 * to any of them.
 *
 * So this script creates minimal stand-ins — same names, same column names, same
 * return types — and nothing else. The migration is never adapted to the test
 * database; the test database is adapted to the migration. That is the only
 * arrangement in which a passing test says anything about production.
 *
 * What the stand-ins are NOT: GoTrue, PostgREST or the Storage API. They are
 * tables and functions, so `jeevon_test` can verify constraints, triggers,
 * concurrency and idempotency. Anything that needs a real JWT, a real signup or a
 * real HTTP request runs against production through `tests/fixtures/sessions.js`.
 *
 * Usage:
 *
 *   node scripts/bootstrap-test-db.mjs                 # TEST_DATABASE_URL
 *   node scripts/bootstrap-test-db.mjs --dry-run       # never connects
 *   node scripts/bootstrap-test-db.mjs --print-sql     # dumps the SQL and exits
 *
 * It refuses outright against any database named `postgres`, and against anything
 * that resolves to the same host/port/database as `DATABASE_URL`.
 */

import process from 'node:process'
import { pathToFileURL } from 'node:url'

import pg from 'pg'

import { parseConnectionString, readEnv, redactConnectionString } from '../tests/fixtures/env.js'
import { FORBIDDEN_DATABASE_NAME } from '../tests/fixtures/guard.js'
import { splitStatements } from './lib/sql.mjs'

const { Client } = pg

const USAGE = `
Usage: node scripts/bootstrap-test-db.mjs [options]

Options:
  --env <NAME>   TEST_DATABASE_URL only (default: TEST_DATABASE_URL)
  --dry-run      Report what would run, do not connect
  --print-sql    Print the bootstrap SQL and exit
  --help         This text
`.trim()

/** The four roles the Phase 1 migration grants to. */
export const REQUIRED_ROLES = Object.freeze([
  'anon',
  'authenticated',
  'service_role',
  'supabase_auth_admin',
])

/**
 * The bootstrap SQL. Idempotent from top to bottom: guarded DDL everywhere,
 * `create or replace` for functions, `add column if not exists` so a database
 * bootstrapped by an older version of this script converges rather than drifting.
 */
export const BOOTSTRAP_SQL = `
-- ─────────────────────────────────────────────────────────────────────────────
-- 1. Roles. The migration's GRANT statements name these, so they must exist
--    before it runs. nologin: nothing ever authenticates as them here; the db
--    suite impersonates with set_config + set role.
-- ─────────────────────────────────────────────────────────────────────────────
do $bootstrap_roles$
declare
  role_name text;
begin
  for role_name in select unnest(array['anon', 'authenticated', 'service_role', 'supabase_auth_admin'])
  loop
    if not exists (select 1 from pg_catalog.pg_roles where rolname = role_name) then
      execute format('create role %I nologin noinherit', role_name);
      raise notice 'created role %', role_name;
    end if;
  end loop;
end
$bootstrap_roles$;

-- gen_random_uuid() is built in from PG13, so pgcrypto is best effort only.
do $bootstrap_pgcrypto$
begin
  create extension if not exists pgcrypto;
exception
  when others then
    raise notice 'pgcrypto not installed (%); relying on the built-in gen_random_uuid()', sqlerrm;
end
$bootstrap_pgcrypto$;

-- ─────────────────────────────────────────────────────────────────────────────
-- 2. Schemas.
-- ─────────────────────────────────────────────────────────────────────────────
create schema if not exists auth;
create schema if not exists storage;

grant usage on schema public  to anon, authenticated, service_role;
grant usage on schema auth    to anon, authenticated, service_role, supabase_auth_admin;
grant usage on schema storage to anon, authenticated, service_role;

-- ─────────────────────────────────────────────────────────────────────────────
-- 3. auth.users — the stand-in GoTrue's table. The columns the migration and the
--    on_auth_user_created trigger actually read: id, PHONE, raw_user_meta_data,
--    created_at. The rest mirror real Supabase names so a test row looks like a
--    real one.
--
--    The phone column is the LOGIN IDENTITY and is not optional here. Since the
--    move to phone-number OTP sign-in (20261128000000_phone_auth.sql),
--    on_auth_user_created reads new.phone and register_member derives
--    members.mobile from it. plpgsql resolves that reference when the trigger
--    RUNS, so a stub without the column does not fail at migration time — it
--    fails on the first registration, with a 42703 that looks nothing like the
--    real cause. The email column is kept because it still exists in GoTrue and
--    real rows carry it; nothing in the migration reads it any more.
-- ─────────────────────────────────────────────────────────────────────────────
create table if not exists auth.users (
  id                 uuid primary key default gen_random_uuid(),
  instance_id        uuid,
  aud                text default 'authenticated',
  role               text default 'authenticated',
  email              text unique,
  phone              text,
  encrypted_password text,
  email_confirmed_at timestamptz,
  phone_confirmed_at timestamptz,
  last_sign_in_at    timestamptz,
  raw_app_meta_data  jsonb default '{}'::jsonb,
  raw_user_meta_data jsonb default '{}'::jsonb,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

alter table auth.users add column if not exists email              text;
alter table auth.users add column if not exists phone              text;
alter table auth.users add column if not exists phone_confirmed_at timestamptz;
alter table auth.users add column if not exists raw_user_meta_data jsonb default '{}'::jsonb;
alter table auth.users add column if not exists raw_app_meta_data  jsonb default '{}'::jsonb;
alter table auth.users add column if not exists created_at         timestamptz not null default now();

-- Both are unique in real GoTrue, and both allow any number of nulls — which is
-- what lets phone-only rows coexist (no email) alongside the seeded
-- email-only administrator (no phone).
create unique index if not exists users_email_unique_idx on auth.users (email);
create unique index if not exists users_phone_unique_idx on auth.users (phone);

grant select, insert, update, delete on auth.users to service_role, supabase_auth_admin;
grant select on auth.users to authenticated;

-- ─────────────────────────────────────────────────────────────────────────────
-- 4. auth.uid() and auth.role() — the two functions every RLS policy in the
--    migration calls. They read the same GUC PostgREST sets, so a test
--    impersonates a member exactly the way a real request arrives:
--
--      select set_config('request.jwt.claims',
--                        '{"sub":"<uuid>","role":"authenticated"}', true);
--
--    Unset GUC: uid() is null and role() is 'anon', matching an anonymous request.
-- ─────────────────────────────────────────────────────────────────────────────
create or replace function auth.uid() returns uuid
  language sql stable
as $bootstrap_auth_uid$
  select nullif(
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub',
    ''
  )::uuid
$bootstrap_auth_uid$;

create or replace function auth.role() returns text
  language sql stable
as $bootstrap_auth_role$
  select coalesce(
    nullif(
      nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role',
      ''
    ),
    'anon'
  )
$bootstrap_auth_role$;

revoke all on function auth.uid()  from public;
revoke all on function auth.role() from public;
grant execute on function auth.uid()  to anon, authenticated, service_role, supabase_auth_admin;
grant execute on function auth.role() to anon, authenticated, service_role, supabase_auth_admin;

-- ─────────────────────────────────────────────────────────────────────────────
-- 5. storage.buckets / storage.objects — the columns the task 5.1 KYC policies
--    reference. No Storage API behaviour, just the tables the policies attach to.
-- ─────────────────────────────────────────────────────────────────────────────
create table if not exists storage.buckets (
  id                 text primary key,
  name               text not null,
  public             boolean not null default false,
  file_size_limit    bigint,
  allowed_mime_types text[],
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

alter table storage.buckets add column if not exists public             boolean not null default false;
alter table storage.buckets add column if not exists file_size_limit    bigint;
alter table storage.buckets add column if not exists allowed_mime_types text[];

create unique index if not exists buckets_name_unique_idx on storage.buckets (name);

create table if not exists storage.objects (
  id         uuid primary key default gen_random_uuid(),
  bucket_id  text references storage.buckets (id),
  name       text,
  owner      uuid,
  metadata   jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table storage.objects add column if not exists owner    uuid;
alter table storage.objects add column if not exists metadata jsonb;

create unique index if not exists objects_bucketid_objname_idx on storage.objects (bucket_id, name);

alter table storage.buckets enable row level security;
alter table storage.objects enable row level security;

grant select on storage.buckets to anon, authenticated;
grant all    on storage.buckets to service_role;
grant select, insert, update, delete on storage.objects to anon, authenticated;
grant all    on storage.objects to service_role;
`.trim()

/** Post-apply checks. Each row is printed as a pass/fail line. */
const VERIFY_SQL = `
select 'schema auth'            as item, to_regnamespace('auth')        is not null as present
union all select 'schema storage',            to_regnamespace('storage')     is not null
union all select 'table auth.users',          to_regclass('auth.users')      is not null
union all select 'table storage.buckets',     to_regclass('storage.buckets') is not null
union all select 'table storage.objects',     to_regclass('storage.objects') is not null
union all select 'function auth.uid()',       to_regprocedure('auth.uid()')  is not null
union all select 'function auth.role()',      to_regprocedure('auth.role()') is not null
union all select 'role anon',                 exists (select 1 from pg_roles where rolname = 'anon')
union all select 'role authenticated',        exists (select 1 from pg_roles where rolname = 'authenticated')
union all select 'role service_role',         exists (select 1 from pg_roles where rolname = 'service_role')
union all select 'role supabase_auth_admin',  exists (select 1 from pg_roles where rolname = 'supabase_auth_admin')
`

/**
 * Pure: parses argv.
 *
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const options = { envVar: 'TEST_DATABASE_URL', dryRun: false, printSql: false, help: false }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--print-sql') options.printSql = true
    else if (arg === '--env') {
      options.envVar = argv[i + 1]
      i += 1
    } else if (arg.startsWith('--env=')) options.envVar = arg.slice('--env='.length)
    else throw new Error(`Unknown argument ${arg}.\n\n${USAGE}`)
  }

  if (options.help || options.printSql) return options

  if (options.envVar !== 'TEST_DATABASE_URL') {
    throw new Error(
      'REFUSING: bootstrap only ever targets TEST_DATABASE_URL. Production already ' +
        'has the real auth and storage schemas; creating stand-ins there would be ' +
        'destructive nonsense.',
    )
  }

  return options
}

/** Thrown when the bootstrap target looks like production. */
export class UnsafeTargetError extends Error {
  constructor(message) {
    super(message)
    this.name = 'UnsafeTargetError'
    this.code = 'BOOTSTRAP_TARGET_UNSAFE'
  }
}

/**
 * Pure: the two refusals this script enforces.
 *
 * @param {{ targetConnectionString: string, productionConnectionString?: string | null,
 *   targetDatabase: string | null, targetIdentity?: string | null,
 *   productionIdentity?: string | null }} input
 */
export function assertBootstrapTargetSafe({
  targetConnectionString,
  productionConnectionString = null,
  targetDatabase,
  targetIdentity = null,
  productionIdentity = null,
}) {
  if (
    typeof targetDatabase !== 'string' ||
    targetDatabase.trim() === '' ||
    targetDatabase.toLowerCase() === FORBIDDEN_DATABASE_NAME
  ) {
    throw new UnsafeTargetError(
      `REFUSING: the bootstrap target database is ${JSON.stringify(targetDatabase)}. It must ` +
        `be a named test database and must never be "${FORBIDDEN_DATABASE_NAME}", which is ` +
        'the production database GoTrue and PostgREST serve.',
    )
  }

  const target = targetConnectionString?.trim() ?? ''
  const production = productionConnectionString?.trim() ?? ''

  if (production !== '' && target === production) {
    throw new UnsafeTargetError(
      'REFUSING: TEST_DATABASE_URL is identical to DATABASE_URL. It looks like a ' +
        'copy-paste of the production URL.',
    )
  }

  if (targetIdentity && productionIdentity && targetIdentity === productionIdentity) {
    throw new UnsafeTargetError(
      `REFUSING: the target resolves to the same host, port and database as DATABASE_URL (${targetIdentity}).`,
    )
  }

  return true
}

/**
 * Runs the bootstrap.
 *
 * @param {{ envVar?: string, dryRun?: boolean }} [options]
 */
export async function bootstrapTestDb({ envVar = 'TEST_DATABASE_URL', dryRun = false } = {}) {
  const env = readEnv([envVar, 'DATABASE_URL'])
  const connectionString = env[envVar]
  const parsed = parseConnectionString(connectionString)

  let productionIdentity = null
  try {
    productionIdentity = parseConnectionString(env.DATABASE_URL).identity
  } catch {
    productionIdentity = null
  }

  assertBootstrapTargetSafe({
    targetConnectionString: connectionString,
    productionConnectionString: env.DATABASE_URL,
    targetDatabase: parsed.database,
    targetIdentity: parsed.identity,
    productionIdentity,
  })

  const statements = splitStatements(BOOTSTRAP_SQL).length
  const target = {
    database: parsed.database,
    host: parsed.host,
    port: parsed.port,
    url: redactConnectionString(connectionString),
  }

  if (dryRun) return { applied: false, statements, target, checks: [] }

  const client = new Client({ connectionString })
  client.on('notice', (notice) => {
    if (notice?.message) console.log(`  notice: ${notice.message}`)
  })

  await client.connect()
  try {
    await client.query('begin')
    try {
      await client.query(BOOTSTRAP_SQL)
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => {})
      throw error
    }
    const { rows } = await client.query(VERIFY_SQL)
    return { applied: true, statements, target, checks: rows }
  } finally {
    await client.end()
  }
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
    return
  }

  if (options.help) {
    console.log(USAGE)
    return
  }

  if (options.printSql) {
    console.log(BOOTSTRAP_SQL)
    return
  }

  try {
    const report = await bootstrapTestDb(options)
    if (!report.applied) {
      console.log(
        `[dry run] ${report.statements} statement(s) would be applied to ` +
          `${report.target.database} at ${report.target.host}:${report.target.port}.`,
      )
      return
    }

    console.log(
      `Bootstrapped ${report.target.database} at ${report.target.host}:${report.target.port} ` +
        `(${report.statements} statements).`,
    )
    const failed = report.checks.filter((check) => !check.present)
    for (const check of report.checks) {
      console.log(`  ${check.present ? 'ok  ' : 'FAIL'} ${check.item}`)
    }
    if (failed.length > 0) {
      console.error(`\n${failed.length} check(s) failed.`)
      process.exitCode = 1
    } else {
      console.log('\nReady for: npm run db:migrate -- supabase/migrations/<file>.sql')
    }
  } catch (error) {
    console.error(`\nBOOTSTRAP FAILED — nothing was applied.\n\n  ${error.message}`)
    if (error.code) console.error(`  code: ${error.code}`)
    if (error.detail) console.error(`  DETAIL: ${error.detail}`)
    console.error('')
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
