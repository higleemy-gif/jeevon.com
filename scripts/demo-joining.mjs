#!/usr/bin/env node
/**
 * THE JOINING DEMO — registration → PIN activation → tree, against PRODUCTION.
 *
 * This is the Requirement 16.12 end-to-end walk, run for a human to watch rather
 * than for a test runner to assert. It writes real rows to the production
 * database and leaves them there on purpose: the last thing it prints is a
 * sponsor Member ID and two unused E-PIN codes that the reader can go and use.
 *
 *   node scripts/demo-joining.mjs
 *
 * WHICH PATH EACH STEP TAKES, because it is the whole point of the exercise:
 *
 *   - Registration goes through REAL GoTrue `signUp` on the PUBLIC ANON KEY.
 *     Nothing here inserts into `members`. The row appears because the
 *     `on_auth_user_created` trigger calls `register_member` inside GoTrue's own
 *     transaction (task 3.4).
 *   - Activation goes through the member's OWN authenticated session, over
 *     PostgREST, as `rpc('activate_member')`. The member id comes from the JWT
 *     via `current_member_id()`, never from an argument.
 *   - The administrator steps go over a direct `pg` connection that impersonates
 *     the seeded administrator by setting `request.jwt.claims`, which is what
 *     `auth.uid()` and therefore `is_admin()` read. The functions are not called
 *     as a superuser bypass: `admin_generate_pins` and friends check `is_admin()`
 *     and would raise JV002 without the claim.
 *
 * Two deliberate non-features:
 *
 *   - No truncate, no reset, no delete of anything it did not create. This file
 *     imports nothing from `tests/fixtures/db.js` or `tests/fixtures/reset.js`.
 *   - The identities it creates use the `__test_<runid>__N@example.invalid`
 *     convention from `tests/fixtures/identity.js`, so they are recognisable as
 *     demo residue and the `.invalid` TLD guarantees no mail can ever reach a
 *     real person.
 */

import process from 'node:process'

import { createClient } from '@supabase/supabase-js'
import pg from 'pg'

import { createEmailMinter, createRunId } from '../tests/fixtures/identity.js'

process.loadEnvFile('.env')

const ROOT_CODE = 'JEE100001'
const PIN_AMOUNT = 2999
const PIN_COUNT = 5

/** Fixed uuid of the seeded administrator, as written by the migration's seed. */
const ADMIN_EMAIL = 'owner@jeevon.invalid'

const runId = createRunId()
const minter = createEmailMinter(runId)

let step = 0
function heading(text) {
  step += 1
  console.log(`\n${'='.repeat(78)}\n  STEP ${step}. ${text}\n${'='.repeat(78)}`)
}
function line(label, value) {
  console.log(`  ${label.padEnd(26)} ${value}`)
}

/** `pg` client acting as the seeded administrator. */
let admin = null
/** Every anon-key client this run built, so they can be torn down. */
const clients = []

/**
 * Opens the admin connection and makes `auth.uid()` return the administrator.
 *
 * `set_config(..., false)` is session-wide rather than transaction-local, which
 * is what lets the later `admin_*` calls each run in their own implicit
 * transaction and still see the claim.
 */
async function connectAsAdmin() {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
  await client.connect()

  const { rows } = await client.query(
    `select a.auth_user_id, u.email
       from public.admin_users a join auth.users u on u.id = a.auth_user_id
      order by (u.email = $1) desc
      limit 1`,
    [ADMIN_EMAIL],
  )
  if (rows.length === 0) {
    throw new Error(
      'No administrator is seeded: public.admin_users is empty, so is_admin() is ' +
        'false for everybody and no E-PIN can be generated. Re-apply the migration.',
    )
  }

  await client.query(
    `select set_config('request.jwt.claims',
                       json_build_object('sub', $1::text, 'role', 'authenticated')::text,
                       false)`,
    [rows[0].auth_user_id],
  )

  const check = await client.query('select auth.uid() as uid, public.is_admin() as is_admin')
  if (check.rows[0].is_admin !== true) {
    throw new Error(
      `Impersonation failed: auth.uid() is ${check.rows[0].uid} but is_admin() is false.`,
    )
  }

  return { client, authUserId: rows[0].auth_user_id, email: rows[0].email }
}

/**
 * The service-role client, built lazily and used for exactly one thing: the
 * GoTrue admin email confirmation below. It is never handed to a step that is
 * demonstrating what a member can see, because it bypasses every policy.
 */
let service = null
function serviceClient() {
  if (!service) {
    service = createClient(process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        storageKey: `jeevon-demo-${runId}-service`,
      },
    })
  }
  return service
}

/** A fresh anon-key client with its own storage slot. */
function anonClient(label) {
  const client = createClient(process.env.VITE_SUPABASE_URL, process.env.VITE_SUPABASE_ANON_KEY, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      storageKey: `jeevon-demo-${runId}-${label}`,
    },
  })
  clients.push(client)
  return client
}

/**
 * Registers one member through real GoTrue signup and returns its row.
 *
 * Everything the member row needs travels in `options.data`, which GoTrue stores
 * as `raw_user_meta_data` and the trigger hands to `register_member` as its
 * payload. `full_name` and `mobile` are not optional here even though the
 * requirements call them optional on the form, because `members.full_name` is NOT
 * NULL with a length CHECK and `members.mobile` is NOT NULL with a digits CHECK.
 */
async function registerMember({ label, sponsorCode, intendedLeg, fullName }) {
  const client = anonClient(label)
  const email = minter.next()
  const password = `Jv-demo-${runId}-${label}!9`

  const { data, error } = await client.auth.signUp({
    email,
    password,
    options: {
      data: {
        sponsor_code: sponsorCode,
        intended_leg: intendedLeg,
        full_name: fullName,
        mobile: `9${String(Date.now()).slice(-9)}`,
        city: 'Chennai',
        state: 'Tamil Nadu',
      },
    },
  })

  if (error) {
    throw new Error(
      `GoTrue signUp refused ${email}: ${error.message}` +
        (error.status ? ` (HTTP ${error.status})` : ''),
    )
  }
  if (!data?.user?.id) throw new Error(`signUp returned no auth user for ${email}.`)

  // The row the TRIGGER wrote. Read through the admin connection because an
  // `inactive` member can read its own row but we want the ids RLS hides.
  const { rows } = await admin.client.query(
    `select m.id, m.member_code, m.status, m.placement_parent_id, m.leg,
            m.activated_pin, m.activated_at, m.intended_leg,
            s.member_code as sponsor_code
       from public.members m
       left join public.members s on s.id = m.sponsor_id
      where m.auth_user_id = $1`,
    [data.user.id],
  )
  if (rows.length !== 1) {
    throw new Error(
      `register_member did not produce exactly one members row for ${email} ` +
        `(found ${rows.length}). The auth user exists, so the trigger did not fire.`,
    )
  }

  // R4.12 says signUp hands back a session because email confirmation is
  // disabled at launch. On this deployment it is still ENABLED, so signUp
  // returns a user and no session, and signInWithPassword answers "Email not
  // confirmed". That is a GoTrue setting, not something the migration can fix.
  //
  // Rather than inserting a session or poking auth.users with raw SQL, the demo
  // confirms the address through the GoTrue ADMIN API — the same call the
  // Admin_Console would make — and then performs a real password sign-in. The
  // signup path under test is unchanged; only the confirmation gate is opened.
  let session = data.session
  let confirmedByAdmin = false

  if (!session) {
    const { error: confirmError } = await serviceClient().auth.admin.updateUserById(data.user.id, {
      email_confirm: true,
    })
    if (confirmError) {
      throw new Error(
        `signUp issued no session (email confirmation is enabled) and the admin ` +
          `confirmation of ${email} failed: ${confirmError.message}`,
      )
    }
    confirmedByAdmin = true

    const signedIn = await client.auth.signInWithPassword({ email, password })
    if (signedIn.error) {
      throw new Error(
        `sign-in failed for ${email} after admin confirmation: ${signedIn.error.message}`,
      )
    }
    session = signedIn.data.session
  }

  return { client, email, password, authUserId: data.user.id, session, confirmedByAdmin, ...rows[0] }
}

/** Allocates one unused E-PIN from Admin Stock into a member's wallet. */
async function allocateOnePin(pin, memberCode) {
  const { rows } = await admin.client.query(
    'select * from public.admin_allocate_pins(p_pin_ids => $1::uuid[], p_owner_code => $2)',
    [[pin.id], memberCode],
  )
  return rows[0]
}

/** Activates a member through their own authenticated session. */
async function activate(member, pin) {
  const { data, error } = await member.client.rpc('activate_member', { p_pin_id: pin.id })
  if (error) {
    throw new Error(
      `activate_member refused ${member.member_code}: ${error.code ?? '?'} ${error.message}` +
        (error.hint ? ` [hint: ${error.hint}]` : ''),
    )
  }
  const result = Array.isArray(data) ? data[0] : data
  if (!result) throw new Error(`activate_member returned no row for ${member.member_code}.`)

  const { rows } = await admin.client.query(
    `select m.status, m.leg, m.activated_at, m.activated_pin,
            p.member_code as placement_parent_code, m.placement_parent_id,
            e.status as pin_status, e.used_by, e.pin_code
       from public.members m
       left join public.members p on p.id = m.placement_parent_id
       left join public.epins e on e.id = m.activated_pin
      where m.id = $1`,
    [member.id],
  )
  return { rpc: result, row: rows[0] }
}

async function main() {
  console.log(`\nJEEVON PHASE 1 - JOINING DEMO    run ${runId}`)
  console.log(`target: ${new URL(process.env.VITE_SUPABASE_URL).host} (PRODUCTION)`)
  console.log('This script WRITES to production and leaves its rows in place.')

  admin = await connectAsAdmin()

  // ── 1 ────────────────────────────────────────────────────────────────────
  heading('The seeded network root and administrator')

  const rootQuery = await admin.client.query(
    `select m.id, m.member_code, m.full_name, m.status, m.sponsor_id,
            m.placement_parent_id, m.leg,
            public.sponsor_is_eligible(m.status, m.sponsor_id) as may_sponsor
       from public.members m
      where m.member_code = $1`,
    [ROOT_CODE],
  )
  if (rootQuery.rows.length !== 1) {
    throw new Error(`The seeded root ${ROOT_CODE} is missing. Re-apply the migration.`)
  }
  const root = rootQuery.rows[0]

  const adminCount = await admin.client.query('select count(*)::int as n from public.admin_users')

  line('root Member ID', root.member_code)
  line('root full_name', root.full_name)
  line('root status', `${root.status}  (permanently inactive, by design)`)
  line('root placement', `parent ${root.placement_parent_id ?? 'null'}, leg ${root.leg ?? 'null'}`)
  line('root may sponsor', String(root.may_sponsor))
  line('admin_users rows', String(adminCount.rows[0].n))
  line('acting administrator', `${admin.email}  (${admin.authUserId})`)

  if (root.may_sponsor !== true) {
    throw new Error('sponsor_is_eligible says the root cannot sponsor; nobody could register.')
  }

  // ── 2 ────────────────────────────────────────────────────────────────────
  heading(`admin_generate_pins - ${PIN_COUNT} E-PINs at INR ${PIN_AMOUNT}`)

  const generated = await admin.client.query(
    'select * from public.admin_generate_pins($1::int, $2::numeric, $3, null, null)',
    [PIN_COUNT, PIN_AMOUNT, 'Demo Starter Pack'],
  )
  const batchId = generated.rows[0].batch_id

  line('batch id', batchId)
  line('rows created', String(generated.rows[0].created))

  const batch = await admin.client.query(
    `select id, pin_code, amount, status, owner_member_id, package
       from public.epins where batch_id = $1 order by pin_code`,
    [batchId],
  )
  for (const pin of batch.rows) {
    line(`  pin ${pin.pin_code}`, `INR ${pin.amount}  ${pin.status}  owner ${pin.owner_member_id ?? 'Admin Stock'}`)
  }

  const history = await admin.client.query(
    `select action, count(*)::int as n from public.pin_history
      where pin_id in (select id from public.epins where batch_id = $1)
      group by action order by action`,
    [batchId],
  )
  line('pin_history written', history.rows.map((r) => `${r.n}x ${r.action}`).join(', '))

  const stock = batch.rows.slice()

  // ── 3 ────────────────────────────────────────────────────────────────────
  heading('Registration through real GoTrue signUp on the anon key')

  const m1 = await registerMember({
    label: 'm1',
    sponsorCode: root.member_code,
    intendedLeg: 'left',
    fullName: 'Demo Member One',
  })

  line('email', m1.email)
  line('issued Member ID', m1.member_code)
  line('status', m1.status)
  line('sponsor', m1.sponsor_code)
  line('intended_leg', m1.intended_leg)
  line('placement_parent_id', String(m1.placement_parent_id))
  line('leg', String(m1.leg))
  line('activated_pin', String(m1.activated_pin))
  line('activated_at', String(m1.activated_at))
  line('session from signUp', m1.confirmedByAdmin ? 'no - see note below' : 'yes')
  console.log(
    '\n  Placement is null and status is inactive: registration issued a Member ID\n' +
      '  and nothing else. No tree position exists yet (R16.4, R16.9).',
  )
  if (m1.confirmedByAdmin) {
    console.log(
      '\n  NOTE: GoTrue on this deployment still has email confirmation ENABLED, so\n' +
        '  signUp returned a user and no session and sign-in answered "Email not\n' +
        '  confirmed". R4.12 expects it disabled. The demo confirms each address\n' +
        '  through the GoTrue admin API and then signs in with the password, so the\n' +
        '  activation below really does run in the member\'s own session. Turn\n' +
        '  GOTRUE_MAILER_AUTOCONFIRM on (or disable confirmations in the dashboard)\n' +
        '  before the registration screen ships, or every new joiner is stuck.',
    )
  }

  // ── 4 ────────────────────────────────────────────────────────────────────
  heading('Allocate one E-PIN, then activate_member as that member')

  const pin1 = stock.shift()
  const alloc1 = await allocateOnePin(pin1, m1.member_code)
  line('allocated', `${alloc1.allocated} E-PIN -> ${alloc1.owner_code} (${alloc1.owner_name})`)
  line('pin code', pin1.pin_code)

  const wallet = await m1.client.from('epins').select('pin_code, amount, status').order('pin_code')
  if (wallet.error) throw new Error(`wallet read failed: ${wallet.error.message}`)
  line('wallet seen by member', JSON.stringify(wallet.data))

  const act1 = await activate(m1, pin1)
  line('rpc member_code', act1.rpc.member_code)
  line('rpc parent code', act1.rpc.placement_parent_code)
  line('rpc leg', act1.rpc.leg)
  line('placement_parent_id', act1.row.placement_parent_id)
  line('placement parent code', act1.row.placement_parent_code)
  line('leg', act1.row.leg)
  line('status', act1.row.status)
  line('activated_at', act1.row.activated_at.toISOString())
  line('E-PIN now', `${act1.row.pin_code} -> ${act1.row.pin_status}, used_by ${act1.row.used_by}`)

  // ── 5 ────────────────────────────────────────────────────────────────────
  heading('Two more joinings, one of which must spill over')

  // Same sponsor, same leg as member 1. The root's left slot is taken, so
  // depth-first extreme-leg spillover has to seat this one under member 1.
  const m2 = await registerMember({
    label: 'm2',
    sponsorCode: root.member_code,
    intendedLeg: 'left',
    fullName: 'Demo Member Two',
  })
  const pin2 = stock.shift()
  await allocateOnePin(pin2, m2.member_code)
  const act2 = await activate(m2, pin2)

  console.log(`\n  ${m2.member_code} - sponsor ${m2.sponsor_code}, intended leg ${m2.intended_leg}`)
  line('placement parent', `${act2.row.placement_parent_code} (${act2.row.placement_parent_id})`)
  line('leg', act2.row.leg)
  line('status', act2.row.status)
  line('activated_at', act2.row.activated_at.toISOString())
  const spilled = act2.row.placement_parent_code !== m2.sponsor_code
  line('SPILLOVER', spilled
    ? `yes: sponsored by ${m2.sponsor_code}, placed under ${act2.row.placement_parent_code}`
    : 'no')
  if (!spilled) throw new Error('Expected member 2 to spill over below the sponsor; it did not.')

  const m3 = await registerMember({
    label: 'm3',
    sponsorCode: root.member_code,
    intendedLeg: 'right',
    fullName: 'Demo Member Three',
  })
  const pin3 = stock.shift()
  await allocateOnePin(pin3, m3.member_code)
  const act3 = await activate(m3, pin3)

  console.log(`\n  ${m3.member_code} - sponsor ${m3.sponsor_code}, intended leg ${m3.intended_leg}`)
  line('placement parent', `${act3.row.placement_parent_code} (${act3.row.placement_parent_id})`)
  line('leg', act3.row.leg)
  line('status', act3.row.status)
  line('activated_at', act3.row.activated_at.toISOString())

  // ── 6 ────────────────────────────────────────────────────────────────────
  heading('get_downline and get_leg_counts from the root')

  const downline = await admin.client.query('select * from public.get_downline($1, 20)', [root.id])
  console.log('  depth  Member ID   leg     status    full name')
  console.log('  -----  ----------  ------  --------  ---------------------------')
  for (const r of downline.rows) {
    console.log(
      `  ${String(r.depth).padEnd(5)}  ${r.member_code.padEnd(10)}  ` +
        `${(r.leg ?? '-').padEnd(6)}  ${r.status.padEnd(8)}  ${r.full_name}`,
    )
  }

  const legs = await admin.client.query('select * from public.get_leg_counts($1)', [root.id])
  line('left_count', String(legs.rows[0].left_count))
  line('right_count', String(legs.rows[0].right_count))

  const audit = await admin.client.query(
    `select (select count(*)::int from public.members
              where placement_parent_id is not null and leg is not null) as placed,
            (select count(*)::int from public.epins where status = 'used') as used_pins,
            (select count(*)::int from public.pin_history where action = 'used') as used_events`,
  )
  line('placed members', String(audit.rows[0].placed))
  line('used E-PINs', String(audit.rows[0].used_pins))
  line('`used` history rows', String(audit.rows[0].used_events))

  // ── 7 ────────────────────────────────────────────────────────────────────
  heading('WHAT YOU CAN USE - these rows are real and they survive this script')

  const leftover = await admin.client.query(
    `select id, pin_code, amount, status, owner_member_id
       from public.epins
      where batch_id = $1 and status = 'unused'
      order by pin_code`,
    [batchId],
  )

  const sponsors = await admin.client.query(
    `select member_code, full_name, status from public.members
      where status = 'active' order by member_code`,
  )

  const rule = '  +----------------------------------------------------------------------+'
  console.log('')
  console.log(rule)
  console.log('  |  REGISTER UNDER THIS SPONSOR                                         |')
  console.log(rule)
  console.log(`\n      SPONSOR MEMBER ID:   ${m1.member_code}        (Demo Member One, active)\n`)
  console.log('      Other active members you could use instead:')
  for (const s of sponsors.rows) {
    console.log(`        ${s.member_code}  ${s.full_name}  [${s.status}]`)
  }
  console.log(`\n      The seeded root ${root.member_code} also works, even though it is inactive:`)
  console.log('      sponsor_is_eligible() exempts exactly that one row.')

  console.log('')
  console.log(rule)
  console.log('  |  ACTIVATE WITH ONE OF THESE UNUSED E-PINS                            |')
  console.log(rule)
  console.log('')
  for (const pin of leftover.rows) {
    console.log(`      PIN CODE: ${pin.pin_code}   INR ${pin.amount}   ${pin.status}   ` +
      `${pin.owner_member_id ? 'in a wallet' : 'Admin Stock'}`)
    console.log(`                id ${pin.id}`)
  }
  console.log(`\n      batch id ${batchId}`)

  if (leftover.rows.length < 2) {
    throw new Error(`Expected at least 2 unused E-PINs to hand over, found ${leftover.rows.length}.`)
  }

  console.log('\n      Both sit in Admin Stock, so move one into the new member\'s wallet first.')
  console.log('      As the administrator:')
  console.log('')
  console.log(`        select * from public.admin_allocate_pins(`)
  console.log(`                 p_pin_ids   => array['${leftover.rows[0].id}']::uuid[],`)
  console.log(`                 p_owner_code => '<the new Member ID>');`)
  console.log('')
  console.log('      then, signed in as that new member:')
  console.log('')
  console.log(`        select * from public.activate_member('${leftover.rows[0].id}');`)

  console.log(`\n\n  Demo identities created this run (tagged __test_${runId}__):`)
  for (const m of [m1, m2, m3]) line(`  ${m.member_code}`, m.email)

  console.log('\nDEMO COMPLETE - registration, activation, spillover and the tree all green.\n')
}

try {
  await main()
} catch (error) {
  console.error('\n\nDEMO FAILED\n')
  console.error(`  ${error.message}`)
  if (error.code) console.error(`  SQLSTATE: ${error.code}`)
  if (error.detail) console.error(`  DETAIL:   ${error.detail}`)
  if (error.hint) console.error(`  HINT:     ${error.hint}`)
  if (error.where) console.error(`  WHERE:    ${error.where}`)
  if (error.stack) console.error(`\n${error.stack}`)
  process.exitCode = 1
} finally {
  for (const client of clients) {
    await client.auth.signOut({ scope: 'local' }).catch(() => {})
  }
  if (admin) await admin.client.end().catch(() => {})
}

// PowerShell hangs on a live `pg` socket, and supabase-js keeps timers alive.
process.exit(process.exitCode ?? 0)
