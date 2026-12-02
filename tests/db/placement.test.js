/**
 * 20261201000000_registration_placement.sql ΓÇö the Placement ID, against the live
 * `jeevon_test` database.
 *
 * WHAT THIS FILE IS FOR. The confinement rule ΓÇö "a Placement ID must be the
 * sponsor themself or somebody inside the sponsor's own downline" ΓÇö is the one
 * new invariant in this migration that no CHECK constraint can express, because
 * answering it means walking the tree. It is also the one with real
 * consequences if it is wrong: a placement is written once and then frozen
 * forever by `members_immutable_columns`, so a registrant who lands in the
 * wrong team cannot be moved back out, and the commission follows them.
 *
 * So the assertions below cover the rule from all three layers that enforce it,
 * because they have to agree and a duplicated predicate is exactly the kind of
 * thing that drifts:
 *
 *   placement_is_eligible   the predicate itself
 *   validate_placement      the form's anon-callable pre-check
 *   register_member         the authority, which re-checks before inserting
 *
 * Plus the two things that consume the stored column: `resolve_placement`, which
 * starts its walk at the placement member instead of the sponsor, and
 * `activate_member_internal`, which passes it through.
 *
 * Assertions are on SQLSTATE, not on message text, because the SQLSTATE is the
 * contract the browser layer switches on. JV103 is the new code and it is
 * field-scoped to `intended_placement_id`; JV118 is the new immutability code.
 *
 * ISOLATION. Every test runs inside `withRollback()`, so nothing is committed ΓÇö
 * no `auth.users` row, no `members` row, no `epins` row, and not even the
 * `member_lookup_log` rows `validate_placement` writes through its rate limiter.
 * `withRollback` writes nothing durable and so needs no clearance from the
 * destructive guard, and this file never truncates anything.
 *
 * THE ROLE THIS RUNS AS IS THE POINT. The connection is `postgres`: the owner of
 * `public.members`, with `rolbypassrls`, holding every column privilege there
 * is. Every refusal here is therefore a refusal of the most privileged write
 * path short of a superuser disabling the trigger ΓÇö strictly more privileged
 * than `service_role`, and far more than the `anon` session a registrant has.
 */

import { afterAll, describe, expect, it } from 'vitest'

import { closeDestructivePool, describeTarget, withRollback } from '../fixtures/db.js'

afterAll(async () => {
  await closeDestructivePool()
})

// ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ
// Fixtures
//
// Member codes are `JEE` + a per-run three-digit base + a three-digit counter,
// so two runs of this file cannot collide on `members_member_code_key` even
// though every row is rolled back.
// ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ

const RUN = String(Math.floor(Math.random() * 800) + 150)
let seq = 0

function nextMemberCode() {
  seq += 1
  return `JEE${RUN}${String(seq).padStart(3, '0')}`
}

function nextPinCode() {
  return String(Math.floor(Math.random() * 9_000_000_000) + 1_000_000_000)
}

/** A mobile unique to one member code. Not enforced on this schema; tidy anyway. */
function mobileFor(code) {
  return `9${code.slice(3)}`
}

async function createAuthUser(client) {
  const { rows } = await client.query(
    `insert into auth.users (email, raw_user_meta_data)
     values ($1, '{}'::jsonb) returning id`,
    [`place.${Date.now()}.${Math.random().toString(36).slice(2)}@placement.test`],
  )
  return rows[0].id
}

/** A lead: `status = 'inactive'`, no placement, no E-PIN. */
async function createMember(client, { sponsorId = null, placementId = null, leg = null } = {}) {
  const code = nextMemberCode()
  const { rows } = await client.query(
    `insert into public.members (member_code, auth_user_id, full_name, mobile, email,
            sponsor_id, intended_placement_id, intended_leg, pan)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     returning id, member_code, full_name, status, sponsor_id,
               intended_placement_id, intended_leg, placement_parent_id, leg`,
    [
      code,
      await createAuthUser(client),
      `Member ${code}`,
      mobileFor(code),
      `${code.toLowerCase()}@placement.test`,
      sponsorId,
      placementId,
      leg,
      // A distinct PAN per fixture, because `members_pan_unique` is new in this
      // very migration and a shared one would fail the second insert. Shaped to
      // `members_pan_format` ΓÇö five letters, four digits, one letter ΓÇö with the
      // four digits taken from the tail of the member code so they are unique
      // within a run.
      `AAAAA${code.slice(5)}A`,
    ],
  )
  return rows[0]
}

/** An E-PIN, optionally already consumed, optionally sitting in a wallet. */
async function createPin(client, { consumedBy = null, ownedBy = null } = {}) {
  const { rows } = await client.query(
    `insert into public.epins (pin_code, batch_id, owner_member_id)
     values ($1, gen_random_uuid(), $2) returning id`,
    [nextPinCode(), ownedBy],
  )
  const id = rows[0].id

  if (consumedBy) {
    await client.query(
      `update public.epins set status = 'used', used_by = $1, used_at = now() where id = $2`,
      [consumedBy, id],
    )
  }

  return id
}

/**
 * Runs `fn` with `jeevon.status_write` set, which is what
 * `members_immutable_columns` requires of anyone changing `members.status`.
 */
async function withStatusWriteFlag(client, fn) {
  await client.query(`select set_config('jeevon.status_write', 'on', true)`)
  const result = await fn()
  await client.query(`select set_config('jeevon.status_write', '', true)`)
  return result
}

/** Turns a lead into a placed, active member by hand. */
async function place(client, member, parentId, leg) {
  const pinId = await createPin(client, { consumedBy: member.id })

  await withStatusWriteFlag(client, () =>
    client.query(
      `update public.members
          set status = 'active', placement_parent_id = $1, leg = $2,
              activated_pin = $3, activated_at = now()
        where id = $4`,
      [parentId, leg, pinId, member.id],
    ),
  )

  return { ...member, status: 'active', placement_parent_id: parentId, leg, activated_pin: pinId }
}

/** The seeded network root: permanently `inactive`, the only member with no sponsor. */
async function rootMember(client) {
  const { rows } = await client.query(
    `select id, member_code, full_name from public.members where sponsor_id is null limit 1`,
  )
  return rows[0]
}

/**
 * The tree every test below works against.
 *
 *            root (JEE100001, inactive seed)
 *            /                    \
 *      sponsor (S)             outsider (O)
 *        /
 *      childA
 *      /
 *   childB
 *
 * `sponsor` is the active sponsor a registrant names. `childA` and `childB` are
 * inside its downline; `outsider` is in the tree but NOT beneath `sponsor`,
 * which is the case the confinement rule exists to refuse. `lead` is an
 * inactive registration under `sponsor` ΓÇö in its downline by sponsorship but
 * not in the tree at all, which is the case rule (b) refuses.
 */
async function buildTree(client) {
  const root = await rootMember(client)

  const sponsor = await place(client, await createMember(client, { sponsorId: root.id }), root.id, 'left')
  const outsider = await place(
    client,
    await createMember(client, { sponsorId: root.id }),
    root.id,
    'right',
  )
  const childA = await place(
    client,
    await createMember(client, { sponsorId: sponsor.id }),
    sponsor.id,
    'left',
  )
  const childB = await place(
    client,
    await createMember(client, { sponsorId: sponsor.id }),
    childA.id,
    'left',
  )
  const lead = await createMember(client, { sponsorId: sponsor.id })

  return { root, sponsor, outsider, childA, childB, lead }
}

/** Runs a statement and reports the failure rather than throwing. */
async function attempt(client, run) {
  await client.query('savepoint attempt')
  try {
    const value = await run()
    await client.query('release savepoint attempt')
    return { ok: true, value }
  } catch (error) {
    await client.query('rollback to savepoint attempt')
    return { ok: false, error }
  }
}

/**
 * Calls `register_member` with a payload, as the `auth.users` trigger would.
 *
 * THE SECOND ARGUMENT IS AN EMAIL, which is where this file departs from the
 * phone-auth branch it was ported from. There the signature is
 * `register_member(uuid, p_phone text, jsonb)` and the mobile is the login;
 * here the login is still email + password, so the signature is
 * `register_member(uuid, p_email text, jsonb)` and the mobile travels in the
 * payload like any other profile field.
 *
 * A unique address per call, because `members_email_key` is UNIQUE and
 * `members.email` is NOT NULL on the schema this ships against.
 */
async function register(client, payload, { email } = {}) {
  const authUserId = await createAuthUser(client)
  const address =
    email ?? `reg.${Date.now()}.${Math.random().toString(36).slice(2)}@placement.test`

  const { rows } = await client.query(
    `select * from public.register_member($1, $2, $3::jsonb)`,
    [authUserId, address, JSON.stringify(payload)],
  )
  return rows[0]
}

/**
 * A minimal valid registration payload, overridable per test.
 *
 * Carries a `mobile`, which the phone-auth version did not need: there the
 * number came from the function's own argument. Unique per call, so these tests
 * cannot collide with each other on it.
 */
function payloadFor(sponsorCode, overrides = {}) {
  return {
    sponsor_code: sponsorCode,
    intended_leg: 'left',
    full_name: 'Placement Test',
    mobile: `9${String(Math.floor(Math.random() * 900_000_000) + 100_000_000)}`,
    ...overrides,
  }
}

describe(`placement (${describeTarget().database})`, () => {
  // ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ
  // The migration landed
  // ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ
  describe('the migration', () => {
    it('added the three columns, both indexes and both new functions', async () => {
      await withRollback(async (client) => {
        const { rows: columns } = await client.query(
          `select column_name, is_nullable, data_type
             from information_schema.columns
            where table_schema = 'public' and table_name = 'members'
              and column_name in ('intended_placement_id', 'declarations_accepted_at',
                                  'terms_version', 'bank_account_holder')
            order by column_name`,
        )

        // All four nullable, which is what makes the migration safe to apply to a
        // table that already holds rows.
        expect(columns.map((c) => c.column_name)).toEqual([
          'bank_account_holder',
          'declarations_accepted_at',
          'intended_placement_id',
          'terms_version',
        ])
        expect(columns.every((c) => c.is_nullable === 'YES')).toBe(true)

        const { rows: indexes } = await client.query(
          `select indexname from pg_indexes
            where schemaname = 'public'
              and indexname in ('members_pan_unique', 'members_intended_placement_idx')
            order by indexname`,
        )
        expect(indexes.map((i) => i.indexname)).toEqual([
          'members_intended_placement_idx',
          'members_pan_unique',
        ])

        // Two `resolve_placement` overloads, not one replaced by the other: the
        // 2-argument version is still granted to `authenticated` and still used
        // by the tree view's vacant-slot preview.
        const { rows: functions } = await client.query(
          `select p.proname, pg_get_function_identity_arguments(p.oid) as args
             from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public'
              and p.proname in ('resolve_placement', 'validate_placement',
                                'placement_is_eligible')
            order by p.proname, args`,
        )

        expect(functions).toEqual([
          { proname: 'placement_is_eligible', args: 'p_placement_id uuid, p_sponsor_id uuid' },
          { proname: 'resolve_placement', args: 'p_sponsor_id uuid, p_leg text' },
          {
            proname: 'resolve_placement',
            args: 'p_sponsor_id uuid, p_leg text, p_placement_id uuid',
          },
          { proname: 'validate_placement', args: 'p_sponsor_code text, p_placement_code text' },
        ])
      })
    })

    it('grants validate_placement to anon and keeps the helpers internal', async () => {
      await withRollback(async (client) => {
        const can = async (role, signature) => {
          const { rows } = await client.query(
            `select has_function_privilege($1, $2, 'execute') as yes`,
            [role, signature],
          )
          return rows[0].yes
        }

        // The form calls this with no session, so `anon` must reach it.
        expect(await can('anon', 'public.validate_placement(text, text)')).toBe(true)
        expect(await can('authenticated', 'public.validate_placement(text, text)')).toBe(true)

        // `placement_is_eligible` answers a question about the tree's shape for
        // an arbitrary pair of members, which is the oracle the confinement rule
        // exists to withhold. Nobody gets it.
        expect(await can('anon', 'public.placement_is_eligible(uuid, uuid)')).toBe(false)
        expect(await can('authenticated', 'public.placement_is_eligible(uuid, uuid)')).toBe(false)

        // Unchanged from before this migration, and re-asserted because the file
        // touches both functions.
        expect(await can('anon', 'public.register_member(uuid, text, jsonb)')).toBe(false)
        expect(await can('authenticated', 'public.register_member(uuid, text, jsonb)')).toBe(false)
        expect(await can('authenticated', 'public.resolve_placement(uuid, text, uuid)')).toBe(true)
      })
    })
  })

  // ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ
  // placement_is_eligible ΓÇö the predicate
  // ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ
  describe('placement_is_eligible', () => {
    it('accepts the sponsor themself and anybody inside their downline', async () => {
      await withRollback(async (client) => {
        const { sponsor, childA, childB } = await buildTree(client)

        const eligible = async (placementId) => {
          const { rows } = await client.query(
            `select public.placement_is_eligible($1, $2) as yes`,
            [placementId, sponsor.id],
          )
          return rows[0].yes
        }

        expect(await eligible(sponsor.id)).toBe(true)
        expect(await eligible(childA.id)).toBe(true)
        expect(await eligible(childB.id)).toBe(true)
      })
    })

    it('refuses a member outside the sponsorΓÇÖs downline', async () => {
      await withRollback(async (client) => {
        const { sponsor, outsider, root } = await buildTree(client)

        const { rows } = await client.query(
          `select public.placement_is_eligible($1, $2) as yes`,
          [outsider.id, sponsor.id],
        )
        expect(rows[0].yes).toBe(false)

        // The root is ABOVE the sponsor, not below it. Upward is not downline.
        const { rows: upward } = await client.query(
          `select public.placement_is_eligible($1, $2) as yes`,
          [root.id, sponsor.id],
        )
        expect(upward[0].yes).toBe(false)
      })
    })

    it('refuses an inactive member, who holds no slot to sit under', async () => {
      await withRollback(async (client) => {
        const { sponsor, lead } = await buildTree(client)

        // `lead` is sponsored BY `sponsor`, so it is in their referral downline ΓÇö
        // and still refused, because it is not in the TREE. An inactive member
        // has no placement_parent_id and no leg, so there is no slot beneath
        // them for anybody to occupy.
        const { rows } = await client.query(
          `select public.placement_is_eligible($1, $2) as yes`,
          [lead.id, sponsor.id],
        )
        expect(rows[0].yes).toBe(false)
      })
    })

    it('accepts the seeded network root as a placement when it is the sponsor', async () => {
      await withRollback(async (client) => {
        const root = await rootMember(client)

        // The root is permanently `inactive` by construction, and it is the
        // sponsor of every first joining on a new network. Were this false,
        // naming the root explicitly would be refused while leaving the field
        // blank ΓÇö which defaults to the sponsor, the root ΓÇö would be accepted,
        // for the same resulting placement.
        const { rows } = await client.query(
          `select public.placement_is_eligible($1, $2) as yes`,
          [root.id, root.id],
        )
        expect(rows[0].yes).toBe(true)
      })
    })

    it('answers false rather than erroring for a null argument', async () => {
      await withRollback(async (client) => {
        const { sponsor } = await buildTree(client)

        const { rows } = await client.query(
          `select public.placement_is_eligible(null, $1) as a,
                  public.placement_is_eligible($1, null) as b`,
          [sponsor.id],
        )
        // A blank field is "not named", not "rejected". The caller decides what
        // that means; answering false here keeps it from erroring.
        expect(rows[0]).toEqual({ a: false, b: false })
      })
    })
  })

  // ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ
  // validate_placement ΓÇö the form's pre-check
  // ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ
  describe('validate_placement', () => {
    it('returns exactly four columns and leaks nothing else', async () => {
      await withRollback(async (client) => {
        const { sponsor, childA } = await buildTree(client)

        const { rows, fields } = await client.query(
          `select * from public.validate_placement($1, $2)`,
          [sponsor.member_code, childA.member_code],
        )

        // THE PRIVACY BOUNDARY. There is no SELECT grant on `members` for `anon`,
        // so this return type IS the entire public surface. No id, no phone, no
        // email, no status, no sponsor, no depth.
        expect(fields.map((f) => f.name)).toEqual([
          'member_code',
          'full_name',
          'left_free',
          'right_free',
        ])

        expect(rows).toHaveLength(1)
        expect(rows[0].member_code).toBe(childA.member_code)
        expect(rows[0].full_name).toBe(childA.full_name)
        expect(Object.keys(rows[0])).toHaveLength(4)
      })
    })

    it('reports which of the two slots are free', async () => {
      await withRollback(async (client) => {
        const { sponsor, childA } = await buildTree(client)

        // childA holds childB on its LEFT and nothing on its right.
        const { rows } = await client.query(
          `select left_free, right_free from public.validate_placement($1, $2)`,
          [sponsor.member_code, childA.member_code],
        )
        expect(rows[0]).toEqual({ left_free: false, right_free: true })

        // The sponsor holds childA on its left, nothing on its right.
        const { rows: atSponsor } = await client.query(
          `select left_free, right_free from public.validate_placement($1, $2)`,
          [sponsor.member_code, sponsor.member_code],
        )
        expect(atSponsor[0]).toEqual({ left_free: false, right_free: true })

        // childB is a leaf: both sides open.
        const { rows: atLeaf } = await client.query(
          `select left_free, right_free from public.validate_placement($1, $2)`,
          [sponsor.member_code, (await buildLeafCode(client, sponsor)).code],
        )
        expect(atLeaf[0]).toEqual({ left_free: true, right_free: true })
      })
    })

    it('returns zero rows for every kind of refusal, indistinguishably', async () => {
      await withRollback(async (client) => {
        const { sponsor, outsider, lead } = await buildTree(client)

        const call = async (sponsorCode, placementCode) => {
          const { rows } = await client.query(
            `select * from public.validate_placement($1, $2)`,
            [sponsorCode, placementCode],
          )
          return rows
        }

        // Outside the sponsor's downline.
        expect(await call(sponsor.member_code, outsider.member_code)).toEqual([])
        // In the downline by sponsorship, but not in the tree.
        expect(await call(sponsor.member_code, lead.member_code)).toEqual([])
        // No such placement.
        expect(await call(sponsor.member_code, 'JEE999999')).toEqual([])
        // No such sponsor.
        expect(await call('JEE999999', sponsor.member_code)).toEqual([])
        // Null and blank.
        expect(await call(sponsor.member_code, null)).toEqual([])
        expect(await call(sponsor.member_code, '')).toEqual([])
      })
    })

    it('matches both codes on the full string only, and case-insensitively', async () => {
      await withRollback(async (client) => {
        const { sponsor, childA } = await buildTree(client)

        const call = async (sponsorCode, placementCode) => {
          const { rows } = await client.query(
            `select member_code from public.validate_placement($1, $2)`,
            [sponsorCode, placementCode],
          )
          return rows
        }

        // Lower case and surrounding whitespace are normalised, because a Member
        // ID copied out of running prose arrives that way.
        expect(await call(sponsor.member_code, childA.member_code.toLowerCase())).toHaveLength(1)
        expect(await call(sponsor.member_code, `  ${childA.member_code}  `)).toHaveLength(1)

        // A prefix is not a match. R15.2 enumerates the forms that must not
        // work, and equality on the whole string is how that is guaranteed.
        expect(await call(sponsor.member_code, childA.member_code.slice(0, 6))).toEqual([])
        expect(await call(sponsor.member_code, `${childA.member_code}%`)).toEqual([])
      })
    })
  })

  // ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ
  // resolve_placement ΓÇö the walk, from the placement member
  // ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ
  describe('resolve_placement', () => {
    it('places exactly in the named slot when it is free', async () => {
      await withRollback(async (client) => {
        const { sponsor, childA } = await buildTree(client)

        // childA's right is empty, so the walk's first iteration finds no child
        // and returns that slot untouched. No spillover at all.
        const { rows } = await client.query(
          `select parent_id, leg from public.resolve_placement($1, 'right', $2)`,
          [sponsor.id, childA.id],
        )
        expect(rows[0]).toEqual({ parent_id: childA.id, leg: 'right' })
      })
    })

    it('walks down the same side to the first free spot when the named slot is taken', async () => {
      await withRollback(async (client) => {
        const { sponsor, childB } = await buildTree(client)

        // Starting at the sponsor on the LEFT: sponsor.left is childA,
        // childA.left is childB, childB.left is empty. So the walk descends two
        // hops and lands under childB ΓÇö the outer edge, not the nearest vacancy.
        const { rows } = await client.query(
          `select parent_id, leg from public.resolve_placement($1, 'left', $2)`,
          [sponsor.id, sponsor.id],
        )
        expect(rows[0]).toEqual({ parent_id: childB.id, leg: 'left' })
      })
    })

    it('starts at the sponsor when no placement is named', async () => {
      await withRollback(async (client) => {
        const { sponsor, childB } = await buildTree(client)

        // A null placement must behave exactly as the pre-migration function
        // did, because that is what every already-registered member was
        // promised. Asserted by equality with the explicit-sponsor case above.
        const { rows: implicit } = await client.query(
          `select parent_id, leg from public.resolve_placement($1, 'left', null)`,
          [sponsor.id],
        )
        expect(implicit[0]).toEqual({ parent_id: childB.id, leg: 'left' })

        // And the 2-argument overload, which is what the UI still calls, must
        // agree with it.
        const { rows: twoArg } = await client.query(
          `select parent_id, leg from public.resolve_placement($1, 'left')`,
          [sponsor.id],
        )
        expect(twoArg[0]).toEqual({ parent_id: childB.id, leg: 'left' })
      })
    })

    it('still refuses a bad leg and a null sponsor', async () => {
      await withRollback(async (client) => {
        const { sponsor, childA } = await buildTree(client)

        const badLeg = await attempt(client, () =>
          client.query(`select * from public.resolve_placement($1, 'sideways', $2)`, [
            sponsor.id,
            childA.id,
          ]),
        )
        expect(badLeg.ok).toBe(false)
        expect(badLeg.error.code).toBe('JV300')
        expect(badLeg.error.column).toBe('leg')

        // The sponsor is no longer the START of the walk, but it is still
        // required: it is who earns the referral bonus, and a row that reached
        // activation without one is corrupt rather than merely unplaced.
        const noSponsor = await attempt(client, () =>
          client.query(`select * from public.resolve_placement(null, 'left', $1)`, [childA.id]),
        )
        expect(noSponsor.ok).toBe(false)
        expect(noSponsor.error.code).toBe('JV301')
      })
    })
  })

  // ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ
  // register_member ΓÇö the authority
  // ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ
  describe('register_member', () => {
    it('stores a valid placement, and leaves it null when none is named', async () => {
      await withRollback(async (client) => {
        const { sponsor, childA } = await buildTree(client)

        const withPlacement = await register(
          client,
          payloadFor(sponsor.member_code, { placement_code: childA.member_code }),
        )

        const { rows: stored } = await client.query(
          `select intended_placement_id, intended_leg, status from public.members
            where member_code = $1`,
          [withPlacement.member_code],
        )
        expect(stored[0].intended_placement_id).toBe(childA.id)
        expect(stored[0].intended_leg).toBe('left')
        // Registration writes a LEAD. It never places and never activates.
        expect(stored[0].status).toBe('inactive')

        const without = await register(client, payloadFor(sponsor.member_code))
        const { rows: blank } = await client.query(
          `select intended_placement_id from public.members where member_code = $1`,
          [without.member_code],
        )
        // NULL, not the sponsor's id. The two resolve identically, but they are
        // different facts and the column is evidence of which one happened.
        expect(blank[0].intended_placement_id).toBeNull()
      })
    })

    it('accepts the sponsor named explicitly as the placement', async () => {
      await withRollback(async (client) => {
        const { sponsor } = await buildTree(client)

        const result = await register(
          client,
          payloadFor(sponsor.member_code, { placement_code: sponsor.member_code }),
        )

        const { rows } = await client.query(
          `select intended_placement_id from public.members where member_code = $1`,
          [result.member_code],
        )
        expect(rows[0].intended_placement_id).toBe(sponsor.id)
      })
    })

    it('refuses a placement outside the sponsorΓÇÖs team with a field-scoped JV103', async () => {
      await withRollback(async (client) => {
        const { sponsor, outsider } = await buildTree(client)

        const refused = await attempt(client, () =>
          register(client, payloadFor(sponsor.member_code, { placement_code: outsider.member_code })),
        )

        expect(refused.ok).toBe(false)
        expect(refused.error.code).toBe('JV103')
        // `column` is what makes the error field-scoped, so the browser layer can
        // put the message against the Placement ID control.
        expect(refused.error.column).toBe('intended_placement_id')
      })
    })

    it('refuses an inactive placement member, and an unknown one', async () => {
      await withRollback(async (client) => {
        const { sponsor, lead } = await buildTree(client)

        const inactive = await attempt(client, () =>
          register(client, payloadFor(sponsor.member_code, { placement_code: lead.member_code })),
        )
        expect(inactive.ok).toBe(false)
        expect(inactive.error.code).toBe('JV103')

        const unknown = await attempt(client, () =>
          register(client, payloadFor(sponsor.member_code, { placement_code: 'JEE999999' })),
        )
        expect(unknown.ok).toBe(false)
        expect(unknown.error.code).toBe('JV103')
      })
    })

    it('refuses before it inserts, so nothing is half-written', async () => {
      await withRollback(async (client) => {
        const { sponsor, outsider } = await buildTree(client)

        const { rows: before } = await client.query(`select count(*)::int as n from public.members`)

        const refused = await attempt(client, () =>
          register(client, payloadFor(sponsor.member_code, { placement_code: outsider.member_code })),
        )
        expect(refused.ok).toBe(false)

        const { rows: after } = await client.query(`select count(*)::int as n from public.members`)

        // The whole point of raising inside the trigger: GoTrue's insert into
        // `auth.users` is rolled back with it, so no member row, no Member ID and
        // no SMS. The registrant is still on the form with their answers intact.
        expect(after[0].n).toBe(before[0].n)
      })
    })

    it('records the declarations and the terms version it was sent', async () => {
      await withRollback(async (client) => {
        const { sponsor } = await buildTree(client)

        const accepted = await register(
          client,
          payloadFor(sponsor.member_code, {
            declarations_accepted: 'true',
            terms_version: '2026-12-01',
          }),
        )
        const { rows } = await client.query(
          `select declarations_accepted_at, terms_version from public.members
            where member_code = $1`,
          [accepted.member_code],
        )
        // The timestamp is the SERVER's `now()`, not the browser's ΓÇö a clock the
        // registrant can set is not evidence.
        expect(rows[0].declarations_accepted_at).toBeInstanceOf(Date)
        expect(rows[0].terms_version).toBe('2026-12-01')

        const silent = await register(client, payloadFor(sponsor.member_code))
        const { rows: none } = await client.query(
          `select declarations_accepted_at, terms_version from public.members
            where member_code = $1`,
          [silent.member_code],
        )
        // A payload that says nothing leaves them null rather than claiming an
        // acceptance that did not happen.
        expect(none[0].declarations_accepted_at).toBeNull()
        expect(none[0].terms_version).toBeNull()
      })
    })

    it('refuses a second registration on the same PAN with JV105', async () => {
      await withRollback(async (client) => {
        const { sponsor } = await buildTree(client)

        const first = await register(
          client,
          payloadFor(sponsor.member_code, { pan: 'ABCDE1234F' }),
        )
        expect(first.member_code).toMatch(/^JEE\d{6}$/)

        const second = await attempt(client, () =>
          register(client, payloadFor(sponsor.member_code, { pan: 'ABCDE1234F' })),
        )

        expect(second.ok).toBe(false)
        // Not a bare 23505 naming an index: the handler turns the unique
        // violation into a field-scoped code with a sentence behind it.
        expect(second.error.code).toBe('JV105')
        expect(second.error.column).toBe('pan')
      })
    })

    it('still accepts the fields the form stopped collecting', async () => {
      await withRollback(async (client) => {
        const { sponsor } = await buildTree(client)

        // `mother_name`, `marital_status` and `occupation` were removed from the
        // FORM, not from the table. An older client that still sends them must
        // not be refused, and the stored answers of members who gave them must
        // not have become unreachable.
        const result = await register(
          client,
          payloadFor(sponsor.member_code, {
            mother_name: 'Sunita Devi',
            marital_status: 'married',
            occupation: 'Teacher',
          }),
        )

        const { rows } = await client.query(
          `select mother_name, marital_status, occupation from public.members
            where member_code = $1`,
          [result.member_code],
        )
        expect(rows[0]).toEqual({
          mother_name: 'Sunita Devi',
          marital_status: 'married',
          occupation: 'Teacher',
        })
      })
    })
  })

  // ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ
  // activate_member_internal ΓÇö the stored placement is actually used
  // ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ
  describe('activation honours the stored placement', () => {
    it('places the member under their intended placement member', async () => {
      await withRollback(async (client) => {
        const { sponsor, childA } = await buildTree(client)

        // Registered asking for childA's RIGHT, which is free.
        const joiner = await createMember(client, {
          sponsorId: sponsor.id,
          placementId: childA.id,
          leg: 'right',
        })
        const pinId = await createPin(client, { ownedBy: joiner.id })

        const { rows } = await client.query(
          `select member_code, placement_parent_code, leg
             from public.activate_member_internal($1, $2)`,
          [joiner.id, pinId],
        )

        expect(rows[0].placement_parent_code).toBe(childA.member_code)
        expect(rows[0].leg).toBe('right')

        const { rows: stored } = await client.query(
          `select placement_parent_id, leg, status from public.members where id = $1`,
          [joiner.id],
        )
        expect(stored[0]).toEqual({
          placement_parent_id: childA.id,
          leg: 'right',
          status: 'active',
        })
      })
    })

    it('spills down the chosen side when the intended slot has filled up', async () => {
      await withRollback(async (client) => {
        const { sponsor, childB } = await buildTree(client)

        // Asking for the SPONSOR's left, which is occupied by childA, whose left
        // is occupied by childB. So the walk lands under childB.
        const joiner = await createMember(client, {
          sponsorId: sponsor.id,
          placementId: sponsor.id,
          leg: 'left',
        })
        const pinId = await createPin(client, { ownedBy: joiner.id })

        const { rows } = await client.query(
          `select placement_parent_code, leg from public.activate_member_internal($1, $2)`,
          [joiner.id, pinId],
        )
        expect(rows[0]).toEqual({ placement_parent_code: childB.member_code, leg: 'left' })
      })
    })

    it('falls back to the sponsor when no placement was stored', async () => {
      await withRollback(async (client) => {
        const { sponsor } = await buildTree(client)

        // The sponsor's RIGHT is free, so a null placement lands exactly there ΓÇö
        // the pre-migration behaviour, unchanged.
        const joiner = await createMember(client, { sponsorId: sponsor.id, leg: 'right' })
        const pinId = await createPin(client, { ownedBy: joiner.id })

        const { rows } = await client.query(
          `select placement_parent_code, leg from public.activate_member_internal($1, $2)`,
          [joiner.id, pinId],
        )
        expect(rows[0]).toEqual({ placement_parent_code: sponsor.member_code, leg: 'right' })
      })
    })
  })

  // ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ
  // Immutability (JV118), and the member-writable whitelist
  // ΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇΓöÇ
  describe('immutability after activation', () => {
    it('freezes intended_placement_id once the member is placed, with JV118', async () => {
      await withRollback(async (client) => {
        const { sponsor, childA } = await buildTree(client)

        const joiner = await place(
          client,
          await createMember(client, {
            sponsorId: sponsor.id,
            placementId: childA.id,
            leg: 'right',
          }),
          childA.id,
          'right',
        )

        const refused = await attempt(client, () =>
          client.query(`update public.members set intended_placement_id = $1 where id = $2`, [
            sponsor.id,
            joiner.id,
          ]),
        )

        expect(refused.ok).toBe(false)
        expect(refused.error.code).toBe('JV118')
        expect(refused.error.column).toBe('intended_placement_id')
      })
    })

    it('still allows it to be corrected before activation', async () => {
      await withRollback(async (client) => {
        const { sponsor, childA } = await buildTree(client)

        // Before activation the column is an unused preference: nothing has been
        // resolved from it, so correcting a mis-keyed Placement ID for a member
        // who has not activated is a feature rather than a hole.
        const lead = await createMember(client, { sponsorId: sponsor.id, placementId: sponsor.id })

        await client.query(`update public.members set intended_placement_id = $1 where id = $2`, [
          childA.id,
          lead.id,
        ])

        const { rows } = await client.query(
          `select intended_placement_id from public.members where id = $1`,
          [lead.id],
        )
        expect(rows[0].intended_placement_id).toBe(childA.id)
      })
    })

    it('keeps sponsor_id, placement_parent_id and leg frozen as before', async () => {
      await withRollback(async (client) => {
        const { sponsor, childA, outsider } = await buildTree(client)

        const joiner = await place(
          client,
          await createMember(client, { sponsorId: sponsor.id }),
          childA.id,
          'right',
        )

        for (const [column, value, code] of [
          ['sponsor_id', outsider.id, 'JV110'],
          ['placement_parent_id', sponsor.id, 'JV111'],
          ['leg', 'left', 'JV112'],
        ]) {
          const refused = await attempt(client, () =>
            client.query(`update public.members set ${column} = $1 where id = $2`, [
              value,
              joiner.id,
            ]),
          )
          expect(refused.ok, `${column} should be frozen`).toBe(false)
          expect(refused.error.code).toBe(code)
        }
      })
    })

    it('denies a member session UPDATE on the three new columns', async () => {
      await withRollback(async (client) => {
        const granted = async (column) => {
          const { rows } = await client.query(
            `select has_column_privilege('authenticated', 'public.members', $1, 'update') as yes`,
            [column],
          )
          return rows[0].yes
        }

        // The column-level grant is a WHITELIST, so a column nobody granted is a
        // column nobody can write ΓÇö it fails closed without this migration
        // naming it.
        expect(await granted('intended_placement_id')).toBe(false)
        expect(await granted('declarations_accepted_at')).toBe(false)
        expect(await granted('terms_version')).toBe(false)

        // The bank account holder's name IS a member-editable profile field, and
        // the migration grants it explicitly.
        expect(await granted('bank_account_holder')).toBe(true)
      })
    })
  })
})

/**
 * A leaf under `sponsor` with both sides open, for the free/taken assertions.
 *
 * Built on demand rather than in `buildTree`, because only one test needs a node
 * with two empty slots and adding it to the shared fixture would change the
 * spillover answers every other test depends on.
 */
async function buildLeafCode(client, sponsor) {
  const leaf = await createMember(client, { sponsorId: sponsor.id })
  const placed = await place(client, leaf, sponsor.id, 'right')
  return { code: placed.member_code, id: placed.id }
}
