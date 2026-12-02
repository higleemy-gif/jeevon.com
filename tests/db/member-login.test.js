/**
 * `login_lookup` — resolving a Member ID to a login email, server-side.
 *
 * WHY THIS FUNCTION EXISTS. Members know their Member ID far better than the
 * email address they registered with months ago, so the sign-in form takes
 * either. GoTrue only authenticates by email, so something has to resolve one
 * into the other — and that something must not be reachable from a browser.
 * Member IDs are sequential, so a client-callable lookup would be a complete
 * address book for anybody holding the anon key, which is public by design.
 *
 * So the function is granted to `service_role` ALONE and is called only by the
 * Cloudflare Worker's `/api/login` route. These tests are mostly about that
 * boundary holding, and about the function refusing to leak which Member IDs
 * exist.
 *
 * ISOLATION. Every test runs inside `withRollback()`, so nothing is committed —
 * not the members, not the auth users, and not the rate-limit ledger rows.
 */

import { afterAll, describe, expect, it } from 'vitest'

import { closeDestructivePool, describeTarget, withRollback } from '../fixtures/db.js'

afterAll(async () => {
  await closeDestructivePool()
})

const RUN = String(Math.floor(Math.random() * 900) + 100)
let seq = 0

function nextMemberCode() {
  seq += 1
  return `JEE${RUN}${String(seq).padStart(3, '0')}`
}

async function createAuthUser(client, email) {
  const { rows } = await client.query(
    `insert into auth.users (email, raw_user_meta_data)
     values ($1, '{}'::jsonb) returning id`,
    [email],
  )
  return rows[0].id
}

/** A member with a known Member ID and a known login email. */
async function createMember(client) {
  const code = nextMemberCode()
  const email = `${code.toLowerCase()}@login.test`

  const { rows } = await client.query(
    `insert into public.members (member_code, auth_user_id, full_name, mobile, email)
     values ($1, $2, $3, $4, $5)
     returning id, member_code, email`,
    [code, await createAuthUser(client, email), `Member ${code}`, `9${code.slice(3)}`, email],
  )
  return rows[0]
}

/** Resolve an identifier the way the Worker does. */
async function lookup(client, identifier, callerKey = `test-${Math.random()}`) {
  const { rows } = await client.query(
    `select public.login_lookup($1, $2) as email`,
    [identifier, callerKey],
  )
  return rows[0].email
}

async function attempt(client, fn) {
  await client.query('savepoint jv_attempt')
  try {
    const result = await fn()
    await client.query('release savepoint jv_attempt')
    return { ok: true, error: null, result }
  } catch (error) {
    await client.query('rollback to savepoint jv_attempt')
    return { ok: false, error }
  }
}

describe(`member sign-in lookup (${describeTarget().database})`, () => {
  it('runs against jeevon_test and not production', () => {
    expect(describeTarget().database).toBe('jeevon_test')
  })

  /* ---------------------------------------------------------------------- */
  /* Resolution                                                             */
  /* ---------------------------------------------------------------------- */

  it('resolves a Member ID to that member’s login email', async () => {
    await withRollback(async (client) => {
      const member = await createMember(client)

      expect(await lookup(client, member.member_code)).toBe(member.email)
    })
  })

  it('accepts a Member ID in any case, and ignores surrounding space', async () => {
    await withRollback(async (client) => {
      const member = await createMember(client)

      // A Member ID copied out of a WhatsApp message arrives lower-cased and
      // padded as often as not.
      expect(await lookup(client, member.member_code.toLowerCase())).toBe(member.email)
      expect(await lookup(client, `  ${member.member_code}  `)).toBe(member.email)
    })
  })

  it('returns null for a Member ID nobody holds', async () => {
    await withRollback(async (client) => {
      // NULL and not an exception, so the Worker can answer this identically to
      // a wrong password. An error here, or a different HTTP status, would turn
      // the sign-in form into an oracle for which Member IDs exist — and since
      // they are allocated in sequence, the whole range could simply be walked.
      expect(await lookup(client, 'JEE999999')).toBeNull()
    })
  })

  it('hands an email address straight back without reading any row', async () => {
    await withRollback(async (client) => {
      // Lower-cased, because that is what GoTrue matches on, but otherwise
      // untouched: an address is not looked up at all, so an unregistered one is
      // indistinguishable from a registered one at this layer.
      expect(await lookup(client, 'Someone@Example.COM')).toBe('someone@example.com')
      expect(await lookup(client, 'never-registered@example.test')).toBe(
        'never-registered@example.test',
      )
    })
  })

  it('treats anything that is not a Member ID as an email, including near misses', async () => {
    await withRollback(async (client) => {
      // `JEE1234` is five digits, `JEE12345678` is eight. Neither matches
      // `^JEE[0-9]{6}$`, so both fall through to the email path and resolve to
      // themselves rather than being looked up.
      expect(await lookup(client, 'JEE1234')).toBe('jee1234')
      expect(await lookup(client, 'JEE12345678')).toBe('jee12345678')
    })
  })

  it('returns null for an empty identifier', async () => {
    await withRollback(async (client) => {
      expect(await lookup(client, '')).toBeNull()
      expect(await lookup(client, '   ')).toBeNull()
      expect(await lookup(client, null)).toBeNull()
    })
  })

  /* ---------------------------------------------------------------------- */
  /* The rate limit                                                         */
  /* ---------------------------------------------------------------------- */

  it('rate limits per caller key, and refuses with JV003', async () => {
    await withRollback(async (client) => {
      const key = `burst-${Math.random()}`

      // The limit is 20 a minute. Twenty succeed.
      for (let i = 0; i < 20; i += 1) {
        await lookup(client, 'JEE999999', key)
      }

      const refused = await attempt(client, () => lookup(client, 'JEE999999', key))

      expect(refused.ok).toBe(false)
      expect(refused.error.code).toBe('JV003')
    })
  })

  it('keeps one caller’s burst out of another caller’s budget', async () => {
    await withRollback(async (client) => {
      const noisy = `noisy-${Math.random()}`
      const quiet = `quiet-${Math.random()}`
      const member = await createMember(client)

      for (let i = 0; i < 21; i += 1) {
        await attempt(client, () => lookup(client, 'JEE999999', noisy))
      }

      // The point of keying on the Worker's client IP rather than on
      // `auth.uid()`: every call arrives with the same service-role credential
      // and no JWT, so a database-derived key would be one global budget and the
      // first noisy client would lock everybody out.
      expect(await lookup(client, member.member_code, quiet)).toBe(member.email)
    })
  })

  it('logs the attempt before answering, so a throttled caller learns nothing', async () => {
    await withRollback(async (client) => {
      const key = `ledger-${Math.random()}`
      await lookup(client, 'JEE999999', key)

      const { rows } = await client.query(
        `select count(*)::int as n from public.member_lookup_log where caller_key = $1`,
        [`login:${key}`],
      )

      // Namespaced `login:`, so sign-in attempts share the ledger table with
      // Member ID lookups without sharing a budget.
      expect(rows[0].n).toBe(1)
    })
  })

  /* ---------------------------------------------------------------------- */
  /* The boundary                                                           */
  /* ---------------------------------------------------------------------- */

  it('is callable by service_role and by nobody else', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(
        `select
           has_function_privilege('service_role',  'public.login_lookup(text, text)', 'execute') as service_role,
           has_function_privilege('authenticated', 'public.login_lookup(text, text)', 'execute') as authenticated,
           has_function_privilege('anon',          'public.login_lookup(text, text)', 'execute') as anon`,
      )

      // The whole security model of Member ID sign-in is this one row.
      expect(rows[0]).toEqual({ service_role: true, authenticated: false, anon: false })
    })
  })

  it('is security definer with a locked search_path', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(
        `select p.prosecdef, p.proconfig::text as config
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname = 'login_lookup'`,
      )

      expect(rows).toHaveLength(1)
      // Definer, because it reads `members` rows no caller may select, and
      // writes the rate-limit ledger that no role may write.
      expect(rows[0].prosecdef).toBe(true)
      expect(rows[0].config).toBe('{"search_path=\\"\\""}')
    })
  })

  it('refuses a member session every route into the lookup', async () => {
    await withRollback(async (client) => {
      const member = await createMember(client)

      await client.query(`select set_config('request.jwt.claims', $1::text, true)`, [
        JSON.stringify({ sub: (await client.query(
          `select auth_user_id from public.members where id = $1`, [member.id],
        )).rows[0].auth_user_id, role: 'authenticated' }),
      ])
      await client.query(`set local role authenticated`)

      const refused = await attempt(client, () =>
        client.query(`select public.login_lookup($1, $2)`, [member.member_code, 'x']),
      )

      expect(refused.ok).toBe(false)
      // 42501 — no privilege. Not "no such function", which would leak that the
      // name is worth guessing at.
      expect(refused.error.code).toBe('42501')

      // And the ledger it would have written to is equally out of reach.
      const ledger = await attempt(client, () =>
        client.query(`select * from public.member_lookup_log`),
      )
      expect(ledger.ok).toBe(false)

      await client.query(`set local role none`)
      await client.query(`select set_config('request.jwt.claims', '', true)`)
    })
  })

  /* ---------------------------------------------------------------------- */
  /* register_member's ACL survived being dropped                            */
  /* ---------------------------------------------------------------------- */

  it('left register_member callable by nobody after the migration dropped it', async () => {
    await withRollback(async (client) => {
      // The migration DROPS and recreates `register_member`, because
      // `create or replace` cannot rename an input parameter and the test
      // database carried the phone-auth `p_phone` signature. Dropping discards
      // the ACL, and on Supabase `pg_default_acl` then grants EXECUTE to `anon`.
      //
      // `register_member` takes the auth user id as an argument, so that would
      // let anyone register a member row against somebody else's login. The
      // migration re-issues the revoke; this is the assertion that it worked.
      const { rows } = await client.query(
        `select
           has_function_privilege('anon',          'public.register_member(uuid, text, jsonb)', 'execute') as anon,
           has_function_privilege('authenticated', 'public.register_member(uuid, text, jsonb)', 'execute') as authenticated,
           has_function_privilege('service_role',  'public.register_member(uuid, text, jsonb)', 'execute') as service_role`,
      )

      expect(rows[0]).toEqual({ anon: false, authenticated: false, service_role: false })
    })
  })

  it('kept the signature on p_email rather than phone-auth’s p_phone', async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query(
        `select pg_get_function_identity_arguments(p.oid) as args
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname = 'register_member'`,
      )

      expect(rows).toHaveLength(1)
      expect(rows[0].args).toBe('p_auth_user_id uuid, p_email text, p_payload jsonb')
    })
  })
})
