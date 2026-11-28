/**
 * Task 3.1 — the five security-definer helpers, against the live `jeevon_test`
 * database.
 *
 * WHAT THIS FILE IS FOR. The helpers exist so that block A3's policies can ask
 * "who is the caller and are they blocked?" without a policy on `members`
 * subquerying `members` and aborting with 42P17 (design Decision 6). Two things
 * therefore have to be true, and only a real database can show either:
 *
 *   1. The BEHAVIOUR is right for a caller with a session, a caller whose session
 *      maps to no member row, and a caller with no session at all. The third case
 *      is not an edge case — it is every anonymous page load, and R4.4 requires
 *      `false` from it rather than null or an error.
 *   2. The DECLARATIONS are right: `security definer` (or the read is subject to
 *      the caller's policies and the recursion is back), `stable` (or the helper
 *      re-queries once per candidate row), a locked `search_path` (or a caller
 *      can shadow `public.members`), and no `execute` for `public` (or every
 *      present and future role can call a definer function).
 *
 * HOW A CALLER IS IMPERSONATED. `jeevon_test`'s `auth.uid()` stand-in reads the
 * same `request.jwt.claims` GUC PostgREST sets, so
 * `set_config('request.jwt.claims', '{"sub":...}', true)` reproduces a real
 * request's identity exactly. The `true` makes it transaction-local, so the
 * identity disappears with the rollback along with the rows.
 *
 * ISOLATION. Every test runs inside `withRollback()`, so nothing is committed:
 * no `auth.users` row, no `members` row, no `admin_users` row, no
 * `storage.buckets` row. `withRollback` writes nothing durable and so needs no
 * clearance from the destructive guard, and this file never truncates anything.
 */

import { afterAll, describe, expect, it } from 'vitest'

import { closeDestructivePool, describeTarget, withRollback } from '../fixtures/db.js'

afterAll(async () => {
  await closeDestructivePool()
})

/** The five, with the argument list that identifies each overload. */
const HELPERS = Object.freeze([
  { name: 'is_admin', signature: 'public.is_admin()', args: '' },
  { name: 'current_member_id', signature: 'public.current_member_id()', args: '' },
  { name: 'current_member_status', signature: 'public.current_member_status()', args: '' },
  { name: 'is_blocked', signature: 'public.is_blocked()', args: '' },
  { name: 'kyc_object_count', signature: 'public.kyc_object_count(uuid)', args: 'p_uid uuid' },
])

/** The design's Security-definer helpers table, as data. */
const EXPECTED_GRANTS = Object.freeze({
  'public.is_admin()': ['anon', 'authenticated'],
  'public.current_member_id()': ['authenticated'],
  'public.current_member_status()': ['authenticated'],
  'public.is_blocked()': ['anon', 'authenticated'],
  'public.kyc_object_count(uuid)': ['authenticated'],
})

let codeCounter = 0

/** A `JEE` + six digits member code that no other row in this run will take. */
function nextMemberCode() {
  codeCounter += 1
  const digits = String((Date.now() % 900000) + codeCounter).slice(-6).padStart(6, '0')
  return `JEE${digits}`
}

/** A ten-digit E-PIN code, the shape `epins_pin_code_format` demands. */
function nextPinCode() {
  return String(Math.floor(Math.random() * 9_000_000_000) + 1_000_000_000)
}

/** Inserts an `auth.users` row and returns its uid. This is "a session exists". */
async function createAuthUser(client, label) {
  const { rows } = await client.query(
    `insert into auth.users (email, raw_user_meta_data)
     values ($1, '{}'::jsonb)
     returning id`,
    [`${label}.${Date.now()}.${Math.random().toString(36).slice(2)}@helpers.test`],
  )
  return rows[0].id
}

/**
 * Inserts a `members` row in the requested status, doing whatever the shape
 * CHECKs require to get there.
 *
 * `active` is not a one-line insert: `members_active_shape` demands a placement
 * parent, a leg, a consumed E-PIN and an activation timestamp, so an active
 * member needs a parent member and a `used` E-PIN first. That is the point of
 * the constraint, and building it honestly here is what makes the
 * "`is_blocked()` is false for an active member" assertion mean something.
 */
async function createMember(client, { status = 'inactive', authUserId = null } = {}) {
  const uid = authUserId ?? (await createAuthUser(client, status))
  const code = nextMemberCode()

  const { rows } = await client.query(
    // The mobile is '9' plus the six digits of the member code, so it is unique
    // per row — which `members_mobile_unique`
    // (20261128000000_phone_auth.sql) now requires, the mobile having become
    // the login identity. A shared '9876543210' fails the second insert.
    `insert into public.members (member_code, auth_user_id, full_name, mobile, email, status)
     values ($1, $2, $3, $4, $5, 'inactive')
     returning id, member_code, status`,
    [code, uid, `Member ${code}`, `9${code.slice(3)}`, `${code.toLowerCase()}@helpers.test`],
  )
  const member = { ...rows[0], authUserId: uid }

  if (status === 'inactive') return member

  if (status === 'blocked') {
    // A blocked row is shape-free: both shape CHECKs are gated on their own
    // status, so `blocked` keeps a null placement and needs no E-PIN.
    //
    // The flag is task 3.2's `members_immutable_columns` trigger: `status` is
    // frozen against every caller, this connection included, unless the
    // transaction announces a sanctioned status write. `admin_set_member_status`
    // will do exactly this; the fixture does it by hand because that function is
    // task 15.4. Without it this update is refused with JV113.
    await setStatus(client, member.id, 'blocked')
    return { ...member, status: 'blocked' }
  }

  if (status === 'active') {
    const parent = await createMember(client, { status: 'inactive' })
    const { rows: pin } = await client.query(
      `insert into public.epins (pin_code, batch_id) values ($1, gen_random_uuid()) returning id`,
      [nextPinCode()],
    )
    await client.query(
      `update public.epins set status = 'used', used_by = $1, used_at = now() where id = $2`,
      [member.id, pin[0].id],
    )
    await withStatusWriteFlag(client, () =>
      client.query(
        `update public.members
            set status = 'active', placement_parent_id = $1, leg = 'left',
                activated_pin = $2, activated_at = now()
          where id = $3`,
        [parent.id, pin[0].id, member.id],
      ),
    )
    return { ...member, status: 'active' }
  }

  throw new Error(`createMember: unsupported status ${status}`)
}

/**
 * Runs `fn` with `jeevon.status_write` set, which is what task 3.2's
 * `members_immutable_columns` trigger requires of anyone changing
 * `members.status` (settled ruling 3). Transaction-local, and cleared again
 * afterwards so no later statement rides on it by accident.
 */
async function withStatusWriteFlag(client, fn) {
  await client.query(`select set_config('jeevon.status_write', 'on', true)`)
  try {
    return await fn()
  } finally {
    await client.query(`select set_config('jeevon.status_write', '', true)`)
  }
}

/** One sanctioned status write. */
async function setStatus(client, id, status) {
  await withStatusWriteFlag(client, () =>
    client.query(`update public.members set status = $1 where id = $2`, [status, id]),
  )
}

/** Makes the transaction look like a request carrying this uid's JWT. */
async function impersonate(client, uid) {
  await client.query(`select set_config('request.jwt.claims', $1::text, true)`, [
    JSON.stringify({ sub: uid, role: 'authenticated' }),
  ])
}

/** Makes the transaction look like an anonymous request: no claims at all. */
async function impersonateNobody(client) {
  await client.query(`select set_config('request.jwt.claims', '', true)`)
}

/** Reads all four session-dependent helpers in one round trip. */
async function readHelpers(client) {
  const { rows } = await client.query(
    `select auth.uid()                      as uid,
            public.is_admin()               as is_admin,
            public.current_member_id()      as current_member_id,
            public.current_member_status()  as current_member_status,
            public.is_blocked()             as is_blocked`,
  )
  return rows[0]
}

describe('task 3.1 security-definer helpers', () => {
  it('runs against jeevon_test and not production', () => {
    const target = describeTarget()
    expect(target.database).toBe('jeevon_test')
    expect(target.database).not.toBe('postgres')
  })

  // ──────────────────────────────────────────────────────────────────────────
  // is_admin() — R4.4's three outcomes
  // ──────────────────────────────────────────────────────────────────────────
  describe('is_admin()', () => {
    it('is false, without raising, when there is no session (R4.4)', async () => {
      await withRollback(async (client) => {
        await impersonateNobody(client)
        const row = await readHelpers(client)

        // The premise: there really is no identity. If this were non-null the
        // `false` below would prove nothing.
        expect(row.uid).toBeNull()
        expect(row.is_admin).toBe(false)
      })
    })

    it('is false for an authenticated member who is not in admin_users', async () => {
      await withRollback(async (client) => {
        const member = await createMember(client, { status: 'inactive' })
        await impersonate(client, member.authUserId)

        expect((await readHelpers(client)).is_admin).toBe(false)
      })
    })

    it('becomes true for that same uid once it is inserted into admin_users', async () => {
      await withRollback(async (client) => {
        const member = await createMember(client, { status: 'inactive' })
        await impersonate(client, member.authUserId)
        expect((await readHelpers(client)).is_admin).toBe(false)

        await client.query(`insert into public.admin_users (auth_user_id) values ($1)`, [
          member.authUserId,
        ])

        // Membership of admin_users IS the role. Nothing else changed.
        expect((await readHelpers(client)).is_admin).toBe(true)
      })
    })

    it('reads admin_users and nothing else: another uid in the table does not promote the caller', async () => {
      await withRollback(async (client) => {
        const admin = await createAuthUser(client, 'admin')
        const member = await createMember(client, { status: 'inactive' })
        await client.query(`insert into public.admin_users (auth_user_id) values ($1)`, [admin])

        await impersonate(client, member.authUserId)
        expect((await readHelpers(client)).is_admin).toBe(false)

        await impersonate(client, admin)
        expect((await readHelpers(client)).is_admin).toBe(true)
      })
    })
  })

  // ──────────────────────────────────────────────────────────────────────────
  // current_member_id() / current_member_status()
  // ──────────────────────────────────────────────────────────────────────────
  describe('current_member_id() and current_member_status()', () => {
    it('are both null when there is no session', async () => {
      await withRollback(async (client) => {
        await impersonateNobody(client)
        const row = await readHelpers(client)

        expect(row.uid).toBeNull()
        expect(row.current_member_id).toBeNull()
        expect(row.current_member_status).toBeNull()
      })
    })

    it('are both null for a session whose uid has no members row', async () => {
      await withRollback(async (client) => {
        const orphan = await createAuthUser(client, 'no-member')
        await impersonate(client, orphan)
        const row = await readHelpers(client)

        expect(row.uid).toBe(orphan)
        expect(row.current_member_id).toBeNull()
        expect(row.current_member_status).toBeNull()
      })
    })

    it('return the impersonated member’s own id and status', async () => {
      await withRollback(async (client) => {
        const member = await createMember(client, { status: 'inactive' })
        await impersonate(client, member.authUserId)
        const row = await readHelpers(client)

        expect(row.current_member_id).toBe(member.id)
        expect(row.current_member_status).toBe('inactive')
      })
    })

    it('track the status through active and blocked, reading live table state', async () => {
      await withRollback(async (client) => {
        const active = await createMember(client, { status: 'active' })
        await impersonate(client, active.authUserId)
        expect((await readHelpers(client)).current_member_status).toBe('active')

        const blocked = await createMember(client, { status: 'blocked' })
        await impersonate(client, blocked.authUserId)
        expect((await readHelpers(client)).current_member_status).toBe('blocked')
      })
    })

    it('never return another member’s row', async () => {
      await withRollback(async (client) => {
        const a = await createMember(client, { status: 'inactive' })
        const b = await createMember(client, { status: 'blocked' })

        await impersonate(client, a.authUserId)
        expect((await readHelpers(client)).current_member_id).toBe(a.id)

        await impersonate(client, b.authUserId)
        expect((await readHelpers(client)).current_member_id).toBe(b.id)
        expect(a.id).not.toBe(b.id)
      })
    })
  })

  // ──────────────────────────────────────────────────────────────────────────
  // is_blocked() — R5.17's basis. The three false cases matter more than the true one.
  // ──────────────────────────────────────────────────────────────────────────
  describe('is_blocked()', () => {
    it('is false when there is no session', async () => {
      await withRollback(async (client) => {
        await impersonateNobody(client)
        const row = await readHelpers(client)

        expect(row.uid).toBeNull()
        expect(row.is_blocked).toBe(false)
      })
    })

    it('is false for an active member', async () => {
      await withRollback(async (client) => {
        const member = await createMember(client, { status: 'active' })
        await impersonate(client, member.authUserId)
        const row = await readHelpers(client)

        expect(row.current_member_status).toBe('active')
        expect(row.is_blocked).toBe(false)
      })
    })

    it('is false for an inactive member', async () => {
      await withRollback(async (client) => {
        const member = await createMember(client, { status: 'inactive' })
        await impersonate(client, member.authUserId)

        expect((await readHelpers(client)).is_blocked).toBe(false)
      })
    })

    it('is false — not true, and not null — for a session with no members row', async () => {
      // This is the administrator's own login. The owner has authority through
      // admin_users and no members row at all, so a helper that read an absent
      // member as "blocked" would make `not is_blocked()` false for the owner
      // and the admin console would deny itself on day one.
      await withRollback(async (client) => {
        const adminOnly = await createAuthUser(client, 'admin-no-member')
        await client.query(`insert into public.admin_users (auth_user_id) values ($1)`, [adminOnly])
        await impersonate(client, adminOnly)
        const row = await readHelpers(client)

        expect(row.current_member_id).toBeNull()
        expect(row.current_member_status).toBeNull()
        expect(row.is_blocked).toBe(false)
        expect(row.is_blocked).not.toBeNull()
        expect(row.is_admin).toBe(true)
      })
    })

    it('is true for a blocked member', async () => {
      await withRollback(async (client) => {
        const member = await createMember(client, { status: 'blocked' })
        await impersonate(client, member.authUserId)
        const row = await readHelpers(client)

        expect(row.current_member_status).toBe('blocked')
        expect(row.is_blocked).toBe(true)
      })
    })

    it('flips the moment the block commits, for a session established before it (R5.17)', async () => {
      // The whole reason this reads the table rather than a JWT claim: the
      // identity below is fixed once and never re-established, exactly like a
      // live session holding an already-issued token.
      await withRollback(async (client) => {
        const member = await createMember(client, { status: 'inactive' })
        await impersonate(client, member.authUserId)
        expect((await readHelpers(client)).is_blocked).toBe(false)

        await setStatus(client, member.id, 'blocked')

        expect((await readHelpers(client)).is_blocked).toBe(true)
      })
    })
  })

  // ──────────────────────────────────────────────────────────────────────────
  // kyc_object_count(uuid)
  // ──────────────────────────────────────────────────────────────────────────
  describe('kyc_object_count(uuid)', () => {
    it('returns 0 rather than raising while the kyc bucket does not exist', async () => {
      // The helper ships in block A2; the bucket is created by block A4 later in
      // the same file, and task 5.1 has not run. Nothing between here and there
      // may be allowed to raise.
      await withRollback(async (client) => {
        const { rows: bucket } = await client.query(
          `select exists (select 1 from storage.buckets where id = 'kyc') as present`,
        )
        expect(bucket[0].present).toBe(false)

        const uid = await createAuthUser(client, 'kyc')
        const { rows } = await client.query(`select public.kyc_object_count($1) as n`, [uid])

        expect(rows[0].n).toBe(0)
      })
    })

    it('returns 0 for a null uid instead of counting the whole bucket', async () => {
      await withRollback(async (client) => {
        const { rows } = await client.query(`select public.kyc_object_count(null::uuid) as n`)
        expect(rows[0].n).toBe(0)
      })
    })

    it('counts only the given uid’s own prefix inside the kyc bucket', async () => {
      // A function that always returned 0 would pass the two tests above, so the
      // counting is exercised here against a bucket and objects created inside
      // the rolled-back transaction. This creates no migration DDL and leaves no
      // row behind — task 5.1 still owns the real bucket.
      await withRollback(async (client) => {
        const mine = await createAuthUser(client, 'kyc-mine')
        const theirs = await createAuthUser(client, 'kyc-theirs')

        await client.query(
          `insert into storage.buckets (id, name, public) values ('kyc', 'kyc', false)`,
        )
        await client.query(
          `insert into storage.buckets (id, name, public) values ('other', 'other', false)`,
        )

        await client.query(
          `insert into storage.objects (bucket_id, name) values
             ('kyc',   $1 || '/a.pdf'),
             ('kyc',   $1 || '/b.png'),
             ('kyc',   $1 || '/c.jpg'),
             ('kyc',   $2 || '/d.pdf'),
             ('other', $1 || '/e.pdf')`,
          [mine, theirs],
        )

        const { rows } = await client.query(
          `select public.kyc_object_count($1) as mine,
                  public.kyc_object_count($2) as theirs`,
          [mine, theirs],
        )

        // Three of mine in `kyc`; the fourth is another member's and the fifth is
        // in a different bucket, so neither is counted.
        expect(rows[0].mine).toBe(3)
        expect(rows[0].theirs).toBe(1)
      })
    })
  })

  // ──────────────────────────────────────────────────────────────────────────
  // The declarations. These are the properties that make the behaviour above
  // hold under RLS, which the behavioural tests alone cannot show.
  // ──────────────────────────────────────────────────────────────────────────
  describe('catalogue declarations', () => {
    async function catalogue(client) {
      const { rows } = await client.query(
        `select p.proname,
                pg_get_function_identity_arguments(p.oid)            as args,
                p.oid::regprocedure::text                            as signature,
                p.prosecdef,
                p.provolatile,
                p.proconfig,
                p.proacl is null                                     as acl_is_default,
                pg_get_userbyid(p.proowner)                          as owner,
                pg_catalog.format_type(p.prorettype, null)           as rettype,
                exists (
                  select 1 from aclexplode(p.proacl) a
                   where a.grantee = 0 and a.privilege_type = 'EXECUTE'
                )                                                    as public_has_execute
           from pg_proc p
           join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public'
            and p.proname in ('is_admin', 'current_member_id', 'current_member_status',
                              'is_blocked', 'kyc_object_count')
          order by p.proname`,
      )
      return rows
    }

    it('defines exactly the five helpers, each once', async () => {
      await withRollback(async (client) => {
        const rows = await catalogue(client)
        expect(rows.map((r) => r.proname)).toEqual(
          [...HELPERS].map((h) => h.name).sort((a, b) => a.localeCompare(b)),
        )
        expect(rows).toHaveLength(5)
      })
    })

    it('declares every helper security definer, stable and owned by the table owner', async () => {
      await withRollback(async (client) => {
        for (const row of await catalogue(client)) {
          // security definer: without it the read happens under the caller's
          // policies and Decision 6's recursion comes straight back.
          expect(row.prosecdef, `${row.proname} prosecdef`).toBe(true)
          // 's' = STABLE: evaluated once per statement, not once per row.
          expect(row.provolatile, `${row.proname} provolatile`).toBe('s')
          expect(row.owner, `${row.proname} owner`).toBe('postgres')
        }
      })
    })

    it('pins search_path on every helper', async () => {
      await withRollback(async (client) => {
        for (const row of await catalogue(client)) {
          expect(row.proconfig, `${row.proname} proconfig`).not.toBeNull()
          const settings = row.proconfig.join(',')
          expect(settings, `${row.proname} proconfig`).toContain('search_path=')
          // An EMPTY path specifically. `search_path=public` would also contain
          // "search_path=" and would leave the hijack open, so the value is
          // asserted and not just the key. Postgres stores the empty string
          // quoted, hence `search_path=""`.
          expect(row.proconfig, `${row.proname} search_path value`).toContain('search_path=""')
        }
      })
    })

    it('grants execute to no role named public', async () => {
      await withRollback(async (client) => {
        for (const row of await catalogue(client)) {
          // A null proacl means default privileges, and the default for a
          // function is EXECUTE to PUBLIC — so a null ACL is itself the failure.
          expect(row.acl_is_default, `${row.proname} proacl is default`).toBe(false)
          expect(row.public_has_execute, `${row.proname} PUBLIC execute`).toBe(false)
        }
      })
    })

    it('grants execute to exactly the roles the design names', async () => {
      await withRollback(async (client) => {
        for (const [signature, expected] of Object.entries(EXPECTED_GRANTS)) {
          const { rows } = await client.query(
            `select r.rolname,
                    has_function_privilege(r.rolname, $1, 'execute') as can_execute
               from pg_roles r
              where r.rolname in ('anon', 'authenticated', 'service_role', 'supabase_auth_admin')
              order by r.rolname`,
            [signature],
          )

          const granted = rows.filter((r) => r.can_execute).map((r) => r.rolname)
          expect(granted, signature).toEqual(expected)
        }
      })
    })

    it('returns the types the policies in blocks A3 and A4 expect', async () => {
      await withRollback(async (client) => {
        const byName = Object.fromEntries((await catalogue(client)).map((r) => [r.proname, r]))

        expect(byName.is_admin.rettype).toBe('boolean')
        expect(byName.is_blocked.rettype).toBe('boolean')
        expect(byName.current_member_id.rettype).toBe('uuid')
        expect(byName.current_member_status.rettype).toBe('text')
        expect(byName.kyc_object_count.rettype).toBe('integer')
        expect(byName.kyc_object_count.args).toBe('p_uid uuid')
      })
    })
  })
})
