/**
 * Task 3.2 — the three `members` invariant triggers, against the live
 * `jeevon_test` database.
 *
 * WHAT THIS FILE IS FOR. Block A1's CHECK constraints can only look at one row
 * at a time. The three triggers added in task 3.2 are exactly the invariants
 * that need more than that, and each needs a real database to demonstrate:
 *
 *   members_immutable_columns     compares a row against its own COMMITTED value
 *   members_require_consumed_pin  reads `epins`, another table
 *   members_no_placement_cycle    follows a chain of rows upward
 *
 * The assertions below are all on SQLSTATE, not on message text, because the
 * SQLSTATE is the contract the browser layer switches on (the design's error
 * taxonomy) and because one code per column is the whole point of the `JV11x`
 * family: a rejection has to say WHICH column it refused.
 *
 *   JV110 sponsor_id   JV111 placement_parent_id   JV112 leg      JV113 status
 *   JV114 activated_pin  JV115 member_code   JV116 auth_user_id   JV117 mobile
 *   JV123 placement cycle          JV124 missing or wrong consumed E-PIN
 *
 * ISOLATION. Every test runs inside `withRollback()`, so nothing is committed —
 * no `auth.users` row, no `members` row, no `epins` row, and not even the
 * `grant` the service-role test issues. `withRollback` writes nothing durable
 * and so needs no clearance from the destructive guard, and this file never
 * truncates anything.
 *
 * WHY THE ROLE THIS RUNS AS IS THE POINT, NOT AN ACCIDENT (R1.15). The
 * connection is `postgres`: the owner of `public.members`, with `rolbypassrls`,
 * holding every column privilege there is. It is the most privileged write path
 * that exists short of a superuser disabling the trigger outright — strictly
 * more privileged than `service_role`, which R1.15 names. So every rejection in
 * this file is already a rejection of a service-role write, and the last
 * describe block states that explicitly rather than leaving it implied.
 */

import { afterAll, describe, expect, it } from 'vitest'

import {
  closeDestructivePool,
  describeTarget,
  withDestructiveClient,
  withRollback,
} from '../fixtures/db.js'

afterAll(async () => {
  await closeDestructivePool()
})

// ───────────────────────────────────────────────────────────────────────────────
// Fixtures
//
// Member codes are `JEE` + a per-run three-digit base + a three-digit counter,
// so two runs of this file cannot collide on `members_member_code_key` even
// though every row is rolled back. The 500–550 band of each base is reserved for
// the 51-node chain, which is built inside the database (see `buildChain`).
// ───────────────────────────────────────────────────────────────────────────────

const RUN = String(Math.floor(Math.random() * 900) + 100)
let seq = 0

function nextMemberCode() {
  seq += 1
  if (seq >= 500) throw new Error('nextMemberCode: ran past the chain band')
  return `JEE${RUN}${String(seq).padStart(3, '0')}`
}

function nextPinCode() {
  return String(Math.floor(Math.random() * 9_000_000_000) + 1_000_000_000)
}

/**
 * A mobile number unique to one member code.
 *
 * Every fixture row used to share `9876543210`, which was fine while the column
 * was merely formatted. `members_mobile_unique` (20261128000000_phone_auth.sql)
 * made the mobile the login identity and therefore unique, so a shared number
 * now fails the second insert.
 *
 * Derived from the member code rather than randomised, so a number in a failure
 * message identifies the row it belongs to. Seven digits, which is the floor
 * `members_mobile_format` allows.
 */
function mobileFor(code) {
  return `9${code.slice(3)}`
}

/** An `auth.users` row — the thing `members.auth_user_id` must point at. */
async function createAuthUser(client) {
  const { rows } = await client.query(
    `insert into auth.users (email, raw_user_meta_data)
     values ($1, '{}'::jsonb) returning id`,
    [`trig.${Date.now()}.${Math.random().toString(36).slice(2)}@invariant.test`],
  )
  return rows[0].id
}

/**
 * A lead: `status = 'inactive'`, no placement, no E-PIN. This is the shape
 * `register_member` will insert (R16.4, R16.9), and the fact that it inserts
 * without argument from any of the three triggers is itself one of the
 * assertions below.
 */
async function createMember(client, { sponsorId = null } = {}) {
  const code = nextMemberCode()
  const { rows } = await client.query(
    `insert into public.members (member_code, auth_user_id, full_name, mobile, email, sponsor_id)
     values ($1, $2, $3, $4, $5, $6)
     returning id, member_code, auth_user_id, email, sponsor_id, status,
               placement_parent_id, leg, activated_pin`,
    [
      code,
      await createAuthUser(client),
      `Member ${code}`,
      mobileFor(code),
      `${code.toLowerCase()}@invariant.test`,
      sponsorId,
    ],
  )
  return rows[0]
}

/**
 * A node that HOLDS a placement and can still be MOVED — the vehicle every
 * cycle test needs.
 *
 * It has to be `blocked` with a null `leg`, and that is forced from three sides:
 * `members_inactive_shape` forbids an `inactive` row from holding a parent at
 * all; an `active` row's parent is frozen by `members_immutable_columns` the
 * moment it exists, so no cycle could ever be attempted; and a `blocked` row
 * WITH a leg would need a consumed E-PIN. `blocked` with a parent and no leg is
 * legal under both shape CHECKs, exempt from the consumed-PIN rule, and not yet
 * "activated" in R1.7's sense, so its parent is still writable.
 */
async function createNode(client, parentId = null) {
  const code = nextMemberCode()
  const { rows } = await client.query(
    `insert into public.members (member_code, auth_user_id, full_name, mobile, email,
            status, placement_parent_id)
     values ($1, $2, $3, $4, $5, 'blocked', $6)
     returning id, member_code`,
    [
      code,
      await createAuthUser(client),
      `Node ${code}`,
      mobileFor(code),
      `${code.toLowerCase()}@invariant.test`,
      parentId,
    ],
  )
  return rows[0]
}

/** An E-PIN. `consumedBy` moves it to `used` with that member as the consumer. */
async function createPin(client, { consumedBy = null } = {}) {
  const { rows } = await client.query(
    `insert into public.epins (pin_code, batch_id) values ($1, gen_random_uuid())
     returning id`,
    [nextPinCode()],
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
 * Runs `fn` with `jeevon.status_write` set, exactly as `activate_member` and
 * `admin_set_member_status` will (settled ruling 3), and clears it afterwards so
 * a later statement in the same test cannot ride on it by accident.
 */
async function withStatusWriteFlag(client, fn) {
  await client.query(`select set_config('jeevon.status_write', 'on', true)`)
  // Deliberately NOT a `finally`. When `fn` fails the transaction is in state
  // 25P02 and the clearing statement would fail too, replacing the error under
  // test with `in_failed_sql_transaction`. Every caller that can fail runs
  // inside `attempt`, whose `rollback to savepoint` reverts the GUC along with
  // everything else — a `set_config(..., true)` made after a savepoint is undone
  // by rolling back to it, which the "flag is permission" test asserts outright.
  const result = await fn()
  await client.query(`select set_config('jeevon.status_write', '', true)`)
  return result
}

/** Takes a lead all the way to `active`, honestly: used E-PIN, placement, flag. */
async function activate(client, member, { parentId, leg = 'left' }) {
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

/**
 * Runs one statement that is expected to fail, inside a savepoint, and leaves
 * the transaction usable so the test can then assert the committed row is
 * untouched.
 *
 * `ms` times `fn` alone — the savepoint round trip is taken before the clock
 * starts, which matters because the database is remote at ~107ms a hop and the
 * R1.10 budget is one second for the REJECTION, not for the test harness.
 */
async function attempt(client, fn) {
  await client.query('savepoint attempt')
  const started = performance.now()
  try {
    const result = await fn()
    const ms = performance.now() - started
    await client.query('release savepoint attempt')
    return { ok: true, error: null, ms, result }
  } catch (error) {
    const ms = performance.now() - started
    await client.query('rollback to savepoint attempt')
    return { ok: false, error, ms }
  }
}

/** Reads one member back, so "the committed value is unchanged" can be asserted. */
async function readMember(client, id) {
  const { rows } = await client.query(
    `select member_code, auth_user_id, email, sponsor_id, status, placement_parent_id,
            leg, activated_pin, city
       from public.members where id = $1`,
    [id],
  )
  return rows[0]
}

// ───────────────────────────────────────────────────────────────────────────────

describe('task 3.2 members invariant triggers', () => {
  it('runs against jeevon_test and not production', () => {
    const target = describeTarget()
    expect(target.database).toBe('jeevon_test')
    expect(target.database).not.toBe('postgres')
  })

  it('created all three triggers with the right timing and events', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(
        `select t.tgname, pg_get_triggerdef(t.oid) as def
           from pg_trigger t
          where t.tgrelid = 'public.members'::regclass and not t.tgisinternal
          order by t.tgname`,
      )
      const byName = Object.fromEntries(rows.map((r) => [r.tgname, r.def]))

      expect(Object.keys(byName)).toEqual([
        'members_immutable_columns',
        'members_no_placement_cycle',
        'members_require_consumed_pin',
      ])

      // Immutability is an UPDATE-only question: there is no OLD row to compare
      // an INSERT against, which is why `register_member` can set `sponsor_id`
      // and `status` at all.
      expect(byName.members_immutable_columns).toContain('BEFORE UPDATE ON public.members')
      expect(byName.members_immutable_columns).not.toContain('INSERT')

      // The other two have to see inserts: an administrator could otherwise
      // INSERT a fully-formed `active` row and skip both guards entirely.
      expect(byName.members_no_placement_cycle).toContain('BEFORE INSERT OR UPDATE ON public.members')
      expect(byName.members_require_consumed_pin).toContain('BEFORE INSERT OR UPDATE ON public.members')

      for (const def of Object.values(byName)) expect(def).toContain('FOR EACH ROW')
    })
  })

  it('declared all three functions security definer with a locked search_path', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(
        `select p.proname, p.prosecdef, p.proconfig::text as config,
                coalesce(p.proacl::text, '(default)') as acl
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public'
            and p.proname in ('members_immutable_columns', 'members_require_consumed_pin',
                              'members_no_placement_cycle')
          order by p.proname`,
      )
      expect(rows).toHaveLength(3)
      for (const row of rows) {
        // Definer, because two of the three read rows the caller cannot see.
        expect(row.prosecdef).toBe(true)
        // An empty search_path, so a caller cannot shadow `public.members` with
        // a table of their own and have a function running as the owner read it.
        // The doubled quotes are how Postgres stores `set search_path = ''`:
        // the array element is the text `search_path=""`.
        expect(row.config).toBe('{"search_path=\\"\\""}')
        // No grant to `public`, `anon`, `authenticated` or `service_role`.
        expect(row.acl).not.toMatch(/(^|,)=X/)
        for (const role of ['anon', 'authenticated', 'service_role']) {
          expect(row.acl).not.toContain(`${role}=X`)
        }
      }
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // status — the transaction-local flag (R16.10, settled ruling 3)
  // ───────────────────────────────────────────────────────────────────────────
  describe('members_immutable_columns: status is frozen without the flag (JV113)', () => {
    it('rejects a direct status change and leaves the committed value', async () => {
      await withRollback(async (client) => {
        const member = await createMember(client)

        const refused = await attempt(client, () =>
          client.query(`update public.members set status = 'active' where id = $1`, [member.id]),
        )

        expect(refused.ok).toBe(false)
        expect(refused.error.code).toBe('JV113')
        expect(refused.error.column).toBe('status')
        expect((await readMember(client, member.id)).status).toBe('inactive')
      })
    })

    it('rejects every other direction too — blocked, and back to inactive', async () => {
      await withRollback(async (client) => {
        const member = await createMember(client)

        for (const target of ['blocked', 'inactive']) {
          const refused = await attempt(client, () =>
            client.query(`update public.members set status = $1 where id = $2`, [target, member.id]),
          )
          // `inactive` -> `inactive` is a no-op and must NOT be refused; it is
          // the one case where nothing changed.
          if (target === 'inactive') expect(refused.ok).toBe(true)
          else expect(refused.error.code).toBe('JV113')
        }
      })
    })

    it('accepts the change when the flag is set and the row satisfies its shape', async () => {
      await withRollback(async (client) => {
        const parent = await createMember(client)
        const member = await createMember(client)
        const pinId = await createPin(client, { consumedBy: member.id })

        await withStatusWriteFlag(client, () =>
          client.query(
            `update public.members
                set status = 'active', placement_parent_id = $1, leg = 'left',
                    activated_pin = $2, activated_at = now()
              where id = $3`,
            [parent.id, pinId, member.id],
          ),
        )

        const row = await readMember(client, member.id)
        expect(row.status).toBe('active')
        expect(row.placement_parent_id).toBe(parent.id)
        expect(row.activated_pin).toBe(pinId)
      })
    })

    it('the flag is permission, not exemption — the shape rules still apply', async () => {
      await withRollback(async (client) => {
        const member = await createMember(client)

        // Flag set, but `active` with no placement and no E-PIN. R1.1 stays
        // strict: the flag says "a status write was intended", never "skip the
        // invariants".
        const refused = await attempt(client, () =>
          withStatusWriteFlag(client, () =>
            client.query(`update public.members set status = 'active' where id = $1`, [member.id]),
          ),
        )

        expect(refused.ok).toBe(false)
        // `members_require_consumed_pin` fires before CHECK evaluation, so JV124
        // is what a caller sees; 23514 would mean the CHECK got there first.
        expect(['JV124', '23514']).toContain(refused.error.code)
        expect((await readMember(client, member.id)).status).toBe('inactive')

        // And the flag went back with the savepoint: a GUC set inside a
        // subtransaction is restored when that subtransaction aborts, so the
        // next status write in this same transaction is refused again.
        const { rows } = await client.query(
          `select current_setting('jeevon.status_write', true) as flag`,
        )
        expect(rows[0].flag).not.toBe('on')

        const refusedAgain = await attempt(client, () =>
          client.query(`update public.members set status = 'blocked' where id = $1`, [member.id]),
        )
        expect(refusedAgain.error.code).toBe('JV113')
      })
    })

    it('is transaction-local: the flag does not survive a rollback on the same connection', async () => {
      // Two real transactions on ONE physical connection, which is the thing
      // worth proving — `set_config(..., true)` is what stops the flag leaking
      // to the next user of a pooled connection, and nothing about that is
      // observable from two separate pooled checkouts. Both transactions roll
      // back, so this writes nothing durable and needs no guard clearance.
      await withDestructiveClient(
        async (client) => {
          await client.query('begin')
          const first = await createMember(client)
          await client.query(`select set_config('jeevon.status_write', 'on', true)`)
          await client.query(`update public.members set status = 'blocked' where id = $1`, [
            first.id,
          ])
          expect((await readMember(client, first.id)).status).toBe('blocked')
          const { rows: inside } = await client.query(
            `select current_setting('jeevon.status_write', true) as flag`,
          )
          expect(inside[0].flag).toBe('on')
          await client.query('rollback')

          await client.query('begin')
          try {
            const { rows: after } = await client.query(
              `select current_setting('jeevon.status_write', true) as flag`,
            )
            // Not 'on' — which is the whole claim. It reads as the EMPTY STRING
            // rather than null, and that is worth recording: setting a custom
            // GUC defines a session placeholder, and a transaction-local set is
            // rolled back to that placeholder's reset value, which is ''. Null
            // only appears before the name has ever been set in the session
            // (the `current_setting` missing_ok argument is what makes that a
            // value instead of a 42704). The trigger therefore has to treat ''
            // and null alike, which is why it reads
            // `coalesce(current_setting(...), '') <> 'on'` and not
            // `is not null`.
            expect(after[0].flag).not.toBe('on')
            expect(['', null]).toContain(after[0].flag)

            const second = await createMember(client)
            const refused = await attempt(client, () =>
              client.query(`update public.members set status = 'blocked' where id = $1`, [
                second.id,
              ]),
            )
            expect(refused.ok).toBe(false)
            expect(refused.error.code).toBe('JV113')
          } finally {
            await client.query('rollback')
          }
        },
        { destructive: false },
      )
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // The always-frozen columns
  // ───────────────────────────────────────────────────────────────────────────
  describe('members_immutable_columns: the always-frozen columns', () => {
    it('gives sponsor_id, member_code, auth_user_id and mobile one distinct code each', async () => {
      await withRollback(async (client) => {
        const other = await createMember(client)
        const member = await createMember(client)
        const before = await readMember(client, member.id)

        const cases = [
          {
            column: 'sponsor_id',
            code: 'JV110',
            sql: `update public.members set sponsor_id = $1 where id = $2`,
            value: other.id,
          },
          {
            column: 'member_code',
            code: 'JV115',
            sql: `update public.members set member_code = $1 where id = $2`,
            value: nextMemberCode(),
          },
          {
            column: 'auth_user_id',
            code: 'JV116',
            sql: `update public.members set auth_user_id = $1 where id = $2`,
            value: await createAuthUser(client),
          },
          {
            // JV117 named `email` until 20261128010000_identity_fixes.sql. The
            // mobile number became the login identity and took both the freeze
            // and the code; the email became an editable profile field, which
            // the next test asserts positively.
            column: 'mobile',
            code: 'JV117',
            sql: `update public.members set mobile = $1 where id = $2`,
            value: '911111100000',
          },
        ]

        const observed = []
        for (const testCase of cases) {
          const refused = await attempt(client, () =>
            client.query(testCase.sql, [testCase.value, member.id]),
          )
          expect(refused.ok, `${testCase.column} must be refused`).toBe(false)
          expect(refused.error.code, testCase.column).toBe(testCase.code)
          expect(refused.error.column).toBe(testCase.column)
          observed.push(refused.error.code)
        }

        // "One code per column" only means something if the codes differ.
        expect(new Set(observed).size).toBe(4)

        // R1.14: nothing was partially written.
        expect(await readMember(client, member.id)).toEqual(before)
      })
    })

    it('rejects clearing a frozen nullable column to null', async () => {
      await withRollback(async (client) => {
        const sponsor = await createMember(client)
        const member = await createMember(client, { sponsorId: sponsor.id })

        // `is distinct from` and not `<>`: with `<>` this comparison would be
        // null, `if null then` would not fire, and a sponsor could be erased.
        const refused = await attempt(client, () =>
          client.query(`update public.members set sponsor_id = null where id = $1`, [member.id]),
        )

        expect(refused.error.code).toBe('JV110')
        expect((await readMember(client, member.id)).sponsor_id).toBe(sponsor.id)
      })
    })

    it('permits an ordinary profile update, and a no-op rewrite of every frozen column', async () => {
      await withRollback(async (client) => {
        const member = await createMember(client)

        // The shape PostgREST and every ORM actually send: the whole row,
        // frozen columns included, with only one value different. If this were
        // refused, no member could ever edit their address.
        await client.query(
          `update public.members
              set city = 'Chennai',
                  sponsor_id = sponsor_id, member_code = member_code,
                  auth_user_id = auth_user_id, mobile = mobile, status = status,
                  placement_parent_id = placement_parent_id, leg = leg,
                  activated_pin = activated_pin
            where id = $1`,
          [member.id],
        )

        expect((await readMember(client, member.id)).city).toBe('Chennai')
      })
    })

    // ─────────────────────────────────────────────────────────────────────────
    // email, the column that came OUT of the frozen set
    // (20261128010000_identity_fixes.sql, fix 1)
    //
    // The negative assertions above are only half the story: "mobile is frozen"
    // and "email is not" are two separate claims, and the second one is the one
    // a member depends on. Email is an optional profile field now — a registrant
    // may leave it blank — so if it were still frozen, nobody who registered
    // without one could ever add one.
    // ─────────────────────────────────────────────────────────────────────────
    it('lets email be set from null, changed, and cleared again', async () => {
      await withRollback(async (client) => {
        const member = await createMember(client)

        // Start from the state a phone registration with no email produces.
        await client.query(`update public.members set email = null where id = $1`, [member.id])
        expect((await readMember(client, member.id)).email).toBeNull()

        const added = `added.${RUN}@invariant.test`
        await client.query(`update public.members set email = $1 where id = $2`, [
          added,
          member.id,
        ])
        expect((await readMember(client, member.id)).email).toBe(added)

        const corrected = `corrected.${RUN}@invariant.test`
        await client.query(`update public.members set email = $1 where id = $2`, [
          corrected,
          member.id,
        ])
        expect((await readMember(client, member.id)).email).toBe(corrected)

        await client.query(`update public.members set email = null where id = $1`, [member.id])
        expect((await readMember(client, member.id)).email).toBeNull()
      })
    })

    it('still refuses an email another member already holds', async () => {
      await withRollback(async (client) => {
        const other = await createMember(client)
        const member = await createMember(client)
        const taken = (await readMember(client, other.id)).email

        // Editable is not the same as unconstrained: `members_email_key` is
        // what stops "I may change my address" becoming "I may take yours".
        const refused = await attempt(client, () =>
          client.query(`update public.members set email = $1 where id = $2`, [taken, member.id]),
        )

        expect(refused.ok).toBe(false)
        expect(refused.error.code).toBe('23505')
        expect(refused.error.constraint).toBe('members_email_key')
      })
    })

    it('allows any number of members to hold no email at all', async () => {
      await withRollback(async (client) => {
        const a = await createMember(client)
        const b = await createMember(client)

        // Nulls are distinct in a unique index, which is the whole reason an
        // optional-but-unique column works.
        await client.query(`update public.members set email = null where id = any($1)`, [
          [a.id, b.id],
        ])

        const { rows } = await client.query(
          `select count(*)::int as n from public.members where id = any($1) and email is null`,
          [[a.id, b.id]],
        )
        expect(rows[0].n).toBe(2)
      })
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Placement, frozen once activated (R1.7)
  // ───────────────────────────────────────────────────────────────────────────
  describe('members_immutable_columns: placement is frozen once activated', () => {
    it('rejects a changed placement_parent_id, leg or activated_pin with its own code', async () => {
      await withRollback(async (client) => {
        const parent = await createMember(client)
        const elsewhere = await createMember(client)
        const member = await activate(client, await createMember(client), { parentId: parent.id })
        const before = await readMember(client, member.id)

        const cases = [
          {
            column: 'placement_parent_id',
            code: 'JV111',
            sql: `update public.members set placement_parent_id = $1 where id = $2`,
            value: elsewhere.id,
          },
          {
            column: 'leg',
            code: 'JV112',
            sql: `update public.members set leg = $1 where id = $2`,
            value: 'right',
          },
          {
            column: 'activated_pin',
            code: 'JV114',
            sql: `update public.members set activated_pin = $1 where id = $2`,
            value: await createPin(client, { consumedBy: member.id }),
          },
        ]

        const observed = []
        for (const testCase of cases) {
          const refused = await attempt(client, () =>
            client.query(testCase.sql, [testCase.value, member.id]),
          )
          expect(refused.ok, `${testCase.column} must be refused`).toBe(false)
          expect(refused.error.code, testCase.column).toBe(testCase.code)
          expect(refused.error.column).toBe(testCase.column)
          observed.push(refused.error.code)
        }

        expect(new Set(observed).size).toBe(3)
        expect(await readMember(client, member.id)).toEqual(before)
      })
    })

    it('accepts a rewrite of the identical committed placement value', async () => {
      // The half an implementation gets wrong (design's property 7 row): a
      // trigger that asked "was this column in the SET list" would refuse this,
      // and every full-row update of an active member would fail.
      await withRollback(async (client) => {
        const parent = await createMember(client)
        const member = await activate(client, await createMember(client), {
          parentId: parent.id,
          leg: 'right',
        })

        await client.query(
          `update public.members
              set placement_parent_id = $1, leg = $2, activated_pin = $3, city = 'Madurai'
            where id = $4`,
          [member.placement_parent_id, member.leg, member.activated_pin, member.id],
        )
        await client.query(
          `update public.members
              set placement_parent_id = placement_parent_id, leg = leg,
                  activated_pin = activated_pin
            where id = $1`,
          [member.id],
        )

        const row = await readMember(client, member.id)
        expect(row.placement_parent_id).toBe(parent.id)
        expect(row.leg).toBe('right')
        expect(row.city).toBe('Madurai')
      })
    })

    it('leaves placement writable before activation, which is how activation works at all', async () => {
      await withRollback(async (client) => {
        const parent = await createMember(client)
        const member = await createNode(client) // blocked, parent null, leg null

        // Not activated: no `activated_pin`, and `blocked` with a null leg. So
        // the parent can still be set — this is the state `activate_member`
        // writes from.
        await client.query(`update public.members set placement_parent_id = $1 where id = $2`, [
          parent.id,
          member.id,
        ])
        expect((await readMember(client, member.id)).placement_parent_id).toBe(parent.id)
      })
    })

    it('treats a blocked row that holds a leg as activated (R1.7, second arm)', async () => {
      await withRollback(async (client) => {
        const parent = await createMember(client)
        const member = await activate(client, await createMember(client), { parentId: parent.id })
        await withStatusWriteFlag(client, () =>
          client.query(`update public.members set status = 'blocked' where id = $1`, [member.id]),
        )
        expect((await readMember(client, member.id)).status).toBe('blocked')

        // R1.3: a blocked member keeps the slot, so the slot stays frozen.
        const refused = await attempt(client, () =>
          client.query(`update public.members set leg = 'right' where id = $1`, [member.id]),
        )
        expect(refused.error.code).toBe('JV112')
      })
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // members_require_consumed_pin (JV124)
  // ───────────────────────────────────────────────────────────────────────────
  describe('members_require_consumed_pin (JV124)', () => {
    it('accepts an inactive insert with no placement and no E-PIN', async () => {
      // `register_member`'s shape. If this were refused, nobody could register.
      await withRollback(async (client) => {
        const member = await createMember(client)
        const row = await readMember(client, member.id)
        expect(row.status).toBe('inactive')
        expect(row.placement_parent_id).toBeNull()
        expect(row.leg).toBeNull()
        expect(row.activated_pin).toBeNull()
      })
    })

    it('rejects an active row with no activated_pin, on both the insert and the update path', async () => {
      await withRollback(async (client) => {
        const parent = await createMember(client)

        const insertCode = nextMemberCode()
        const insertRefused = await attempt(client, async () =>
          client.query(
            `insert into public.members (member_code, auth_user_id, full_name, mobile, email,
                    status, placement_parent_id, leg, activated_at)
             values ($1, $2, $3, $4, $5, 'active', $6, 'left', now())`,
            [
              insertCode,
              await createAuthUser(client),
              `Member ${insertCode}`,
              mobileFor(insertCode),
              `${insertCode.toLowerCase()}@invariant.test`,
              parent.id,
            ],
          ),
        )
        expect(insertRefused.ok).toBe(false)
        expect(insertRefused.error.code).toBe('JV124')
        expect(insertRefused.error.column).toBe('activated_pin')

        const member = await createMember(client)
        const updateRefused = await attempt(client, () =>
          withStatusWriteFlag(client, () =>
            client.query(
              `update public.members
                  set status = 'active', placement_parent_id = $1, leg = 'left',
                      activated_at = now()
                where id = $2`,
              [parent.id, member.id],
            ),
          ),
        )
        expect(updateRefused.ok).toBe(false)
        expect(['JV124', '23514']).toContain(updateRefused.error.code)
      })
    })

    it('rejects an active row whose E-PIN is still unused', async () => {
      await withRollback(async (client) => {
        const parent = await createMember(client)
        const member = await createMember(client)
        const pinId = await createPin(client) // generated, never consumed

        const refused = await attempt(client, () =>
          withStatusWriteFlag(client, () =>
            client.query(
              `update public.members
                  set status = 'active', placement_parent_id = $1, leg = 'left',
                      activated_pin = $2, activated_at = now()
                where id = $3`,
              [parent.id, pinId, member.id],
            ),
          ),
        )

        expect(refused.ok).toBe(false)
        expect(refused.error.code).toBe('JV124')
        expect(refused.error.detail).toContain('is status unused')
        expect((await readMember(client, member.id)).status).toBe('inactive')
      })
    })

    it('rejects an active row whose E-PIN was consumed by a different member', async () => {
      await withRollback(async (client) => {
        const parent = await createMember(client)
        const consumer = await createMember(client)
        const thief = await createMember(client)
        const pinId = await createPin(client, { consumedBy: consumer.id })

        const refused = await attempt(client, () =>
          withStatusWriteFlag(client, () =>
            client.query(
              `update public.members
                  set status = 'active', placement_parent_id = $1, leg = 'right',
                      activated_pin = $2, activated_at = now()
                where id = $3`,
              [parent.id, pinId, thief.id],
            ),
          ),
        )

        expect(refused.ok).toBe(false)
        expect(refused.error.code).toBe('JV124')
        expect(refused.error.detail).toContain('used_by')
        expect((await readMember(client, thief.id)).status).toBe('inactive')
      })
    })

    it('accepts the valid case: status used, used_by this member', async () => {
      await withRollback(async (client) => {
        const parent = await createMember(client)
        const member = await activate(client, await createMember(client), { parentId: parent.id })

        const row = await readMember(client, member.id)
        expect(row.status).toBe('active')
        const { rows: pin } = await client.query(
          `select status, used_by from public.epins where id = $1`,
          [row.activated_pin],
        )
        expect(pin[0]).toEqual({ status: 'used', used_by: member.id })
      })
    })

    it('keeps the requirement for a blocked row that still holds a leg', async () => {
      await withRollback(async (client) => {
        const parent = await createMember(client)
        const member = await createMember(client)

        const refused = await attempt(client, () =>
          withStatusWriteFlag(client, () =>
            client.query(
              `update public.members
                  set status = 'blocked', placement_parent_id = $1, leg = 'left'
                where id = $2`,
              [parent.id, member.id],
            ),
          ),
        )

        expect(refused.ok).toBe(false)
        expect(refused.error.code).toBe('JV124')
      })
    })

    it('exempts a blocked row with no leg, so a lead can still be blocked', async () => {
      await withRollback(async (client) => {
        const member = await createMember(client)
        await withStatusWriteFlag(client, () =>
          client.query(`update public.members set status = 'blocked' where id = $1`, [member.id]),
        )
        expect((await readMember(client, member.id)).status).toBe('blocked')
      })
    })

    it('still accepts blocking an ACTIVE member, which keeps its E-PIN', async () => {
      await withRollback(async (client) => {
        const parent = await createMember(client)
        const member = await activate(client, await createMember(client), { parentId: parent.id })

        await withStatusWriteFlag(client, () =>
          client.query(`update public.members set status = 'blocked' where id = $1`, [member.id]),
        )

        const row = await readMember(client, member.id)
        expect(row.status).toBe('blocked')
        expect(row.leg).toBe('left')
        expect(row.activated_pin).toBe(member.activated_pin)
      })
    })

    it('rejects a later update of an active row that breaks the E-PIN link', async () => {
      // The trigger fires on EVERY update of an active row, not only the
      // activating one, because the E-PIN it points at lives in another table
      // that the same transaction may have moved.
      await withRollback(async (client) => {
        const parent = await createMember(client)
        const member = await activate(client, await createMember(client), { parentId: parent.id })

        const refused = await attempt(client, async () => {
          // Re-point the E-PIN at somebody else, then touch the member row.
          await client.query(
            `update public.epins set used_by = $1 where id = $2`,
            [parent.id, member.activated_pin],
          )
          return client.query(`update public.members set city = 'Trichy' where id = $1`, [
            member.id,
          ])
        })

        expect(refused.ok).toBe(false)
        // JV121 would mean task 3.3's `epins` guard already exists and refused
        // the `used_by` rewrite first — also a correct outcome, and the one that
        // will hold once 3.3 lands.
        expect(['JV124', 'JV121']).toContain(refused.error.code)
      })
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // members_no_placement_cycle (JV123)
  // ───────────────────────────────────────────────────────────────────────────
  describe('members_no_placement_cycle (JV123)', () => {
    it('rejects a self-parent on both the update and the insert path', async () => {
      await withRollback(async (client) => {
        const node = await createNode(client)

        const updateRefused = await attempt(client, () =>
          client.query(`update public.members set placement_parent_id = id where id = $1`, [
            node.id,
          ]),
        )
        expect(updateRefused.ok).toBe(false)
        // The BEFORE trigger runs ahead of CHECK evaluation, so JV123 is what a
        // caller sees; `members_not_own_parent` (23514) is the backstop for a
        // database where somebody has disabled the trigger.
        expect(updateRefused.error.code).toBe('JV123')
        expect(updateRefused.error.column).toBe('placement_parent_id')

        const { rows: generated } = await client.query('select gen_random_uuid() as id')
        const code = nextMemberCode()
        const insertRefused = await attempt(client, async () =>
          client.query(
            `insert into public.members (id, member_code, auth_user_id, full_name, mobile,
                    email, status, placement_parent_id)
             values ($1, $2, $3, $4, $5, $6, 'blocked', $1)`,
            [
              generated[0].id,
              code,
              await createAuthUser(client),
              `Member ${code}`,
              mobileFor(code),
              `${code.toLowerCase()}@invariant.test`,
            ],
          ),
        )
        expect(insertRefused.ok).toBe(false)
        expect(insertRefused.error.code).toBe('JV123')
      })
    })

    it('rejects a two-cycle', async () => {
      await withRollback(async (client) => {
        const a = await createNode(client)
        const b = await createNode(client, a.id)

        const refused = await attempt(client, () =>
          client.query(`update public.members set placement_parent_id = $1 where id = $2`, [
            b.id,
            a.id,
          ]),
        )

        expect(refused.ok).toBe(false)
        expect(refused.error.code).toBe('JV123')
        expect((await readMember(client, a.id)).placement_parent_id).toBeNull()
      })
    })

    it('rejects a three-cycle', async () => {
      await withRollback(async (client) => {
        const x = await createNode(client)
        const y = await createNode(client, x.id)
        const z = await createNode(client, y.id)

        const refused = await attempt(client, () =>
          client.query(`update public.members set placement_parent_id = $1 where id = $2`, [
            z.id,
            x.id,
          ]),
        )

        expect(refused.ok).toBe(false)
        expect(refused.error.code).toBe('JV123')
        expect((await readMember(client, x.id)).placement_parent_id).toBeNull()
      })
    })

    it('accepts a legitimate 50-deep chain and rejects closing it in under a second', async () => {
      await withRollback(async (client) => {
        const chain = await buildChain(client, 51)
        expect(chain).toHaveLength(51)

        const tip = chain[chain.length - 1]
        const root = chain[0]

        // 51 levels built, so a 52nd under the tip is the legitimate case the
        // bound must not refuse.
        const accepted = await attempt(client, () => createNode(client, tip.id))
        expect(accepted.ok, accepted.error?.message).toBe(true)

        // Now close the loop: the root's parent becomes the tip, 50 hops above.
        const refused = await attempt(client, () =>
          client.query(`update public.members set placement_parent_id = $1 where id = $2`, [
            tip.id,
            root.id,
          ]),
        )

        expect(refused.ok).toBe(false)
        expect(refused.error.code).toBe('JV123')
        expect(refused.error.detail).toMatch(/after 5[01] hop/)
        // R1.10's budget. One network round trip is ~107ms against this host, so
        // a passing number here is almost entirely latency and the walk itself
        // is noise.
        expect(refused.ms).toBeLessThan(1000)
      })
    })

    it('does not hang on a cycle that already exists above the proposed parent', async () => {
      // The design's property 5 test deliberately plants a cycle with the
      // trigger disabled. The trigger has to survive meeting one, or the next
      // ordinary write underneath it would spin for ever holding row locks.
      await withRollback(async (client) => {
        const p = await createNode(client)
        const q = await createNode(client, p.id)

        await client.query('alter table public.members disable trigger members_no_placement_cycle')
        await client.query(`update public.members set placement_parent_id = $1 where id = $2`, [
          q.id,
          p.id,
        ])
        await client.query('alter table public.members enable trigger members_no_placement_cycle')

        const refused = await attempt(client, () => createNode(client, q.id))

        expect(refused.ok).toBe(false)
        expect(refused.error.code).toBe('JV123')
        expect(refused.error.message).toContain('did not terminate')
        expect(refused.ms).toBeLessThan(1000)
      })
    })

    it('accepts a null parent without walking anything (the seeded root case)', async () => {
      await withRollback(async (client) => {
        const row = await readMember(client, (await createMember(client)).id)
        expect(row.placement_parent_id).toBeNull()
        expect(row.status).toBe('inactive')
      })
    })
  })

  // ───────────────────────────────────────────────────────────────────────────
  // R1.15 — the rules hold for the privileged write paths too
  // ───────────────────────────────────────────────────────────────────────────
  describe('R1.15: the invariants are not a client-side convention', () => {
    it('rejects the same writes for the owner of the table, which bypasses RLS', async () => {
      await withRollback(async (client) => {
        const { rows } = await client.query(
          `select current_user,
                  (select rolbypassrls from pg_roles where rolname = current_user) as bypassrls,
                  pg_get_userbyid(c.relowner) = current_user as owns_members
             from pg_class c where c.oid = 'public.members'::regclass`,
        )
        // The premise. Without it the rejections below would prove nothing about
        // a privileged caller.
        expect(rows[0].bypassrls).toBe(true)
        expect(rows[0].owns_members).toBe(true)

        const member = await createMember(client)
        const statusRefused = await attempt(client, () =>
          client.query(`update public.members set status = 'active' where id = $1`, [member.id]),
        )
        expect(statusRefused.error.code).toBe('JV113')

        const other = await createMember(client)
        const sponsorRefused = await attempt(client, () =>
          client.query(`update public.members set sponsor_id = $1 where id = $2`, [
            other.id,
            member.id,
          ]),
        )
        expect(sponsorRefused.error.code).toBe('JV110')
      })
    })

    it('rejects the same writes for service_role', async () => {
      await withRollback(async (client) => {
        const parent = await createMember(client)
        const member = await createMember(client)

        // `service_role` holds no privilege on `public.members` yet — block A3
        // is task 4.2 — so without this grant the attempt would fail with 42501
        // and say nothing about the trigger. The grant is inside the transaction
        // and goes away with the rollback.
        await client.query(`grant select, insert, update on public.members to service_role`)
        await client.query('set local role service_role')
        try {
          const { rows } = await client.query('select current_user')
          expect(rows[0].current_user).toBe('service_role')

          const statusRefused = await attempt(client, () =>
            client.query(`update public.members set status = 'active' where id = $1`, [member.id]),
          )
          expect(statusRefused.ok).toBe(false)
          expect(statusRefused.error.code).toBe('JV113')

          // The R1.15 demonstration the design names: `active` with no consumed
          // E-PIN, attempted with the service role, still refused.
          const pinRefused = await attempt(client, () =>
            withStatusWriteFlag(client, () =>
              client.query(
                `update public.members
                    set status = 'active', placement_parent_id = $1, leg = 'left',
                        activated_at = now()
                  where id = $2`,
                [parent.id, member.id],
              ),
            ),
          )
          expect(pinRefused.ok).toBe(false)
          expect(['JV124', '23514']).toContain(pinRefused.error.code)
        } finally {
          await client.query('reset role')
        }

        expect((await readMember(client, member.id)).status).toBe('inactive')
      })
    })
  })
})

/**
 * Builds a single-leg chain of `depth` nodes, deepest last, in ONE round trip.
 *
 * A JS loop would be two statements per node and ~107ms per statement against
 * this host — 11 seconds for 51 nodes. A `do` block is one hop. The loop body is
 * one `insert` per node rather than a single multi-row insert on purpose: a
 * BEFORE INSERT trigger cannot see rows inserted earlier in its own command, so
 * a multi-row insert would hide the chain from the very walk under test.
 *
 * `do` takes no parameters, so the per-run code base is interpolated. It is
 * three digits this module generated — nothing from outside reaches the string.
 */
async function buildChain(client, depth) {
  await client.query(`
    do $chain$
    declare
      v_parent uuid := null;
      v_uid uuid;
      v_id uuid;
      v_code text;
    begin
      for i in 0 .. ${Number(depth) - 1} loop
        insert into auth.users (email, raw_user_meta_data)
          values ('chain.' || i || '.' || gen_random_uuid() || '@invariant.test', '{}'::jsonb)
          returning id into v_uid;

        v_code := 'JEE${RUN}' || lpad((500 + i)::text, 3, '0');

        insert into public.members (member_code, auth_user_id, full_name, mobile, email,
                status, placement_parent_id)
          -- '9' || the six digits of the member code: unique per row, which
          -- members_mobile_unique now requires. Same rule as mobileFor().
          values (v_code, v_uid, 'Chain ' || i, '9' || substr(v_code, 4),
                  lower(v_code) || '@invariant.test', 'blocked', v_parent)
          returning id into v_id;

        v_parent := v_id;
      end loop;
    end
    $chain$;
  `)

  const { rows } = await client.query(
    `select id, member_code from public.members
      where member_code like $1 order by member_code`,
    [`JEE${RUN}5%`],
  )
  return rows
}
