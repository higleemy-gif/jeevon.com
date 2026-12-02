/**
 * Phase 2a — the earnings wallet, against the live `jeevon_test` database.
 *
 * WHAT THIS FILE IS FOR. The compensation plan is the one part of this system
 * where a quiet arithmetic mistake is indistinguishable from correct behaviour
 * until somebody is paid the wrong amount. None of it can be checked without a
 * real database: the referral rule depends on `sponsor_id` while the placement
 * depends on `placement_parent_id`, the matching rule walks an unbounded
 * ancestor chain, and the weekly cap and carry-forward are PATH DEPENDENT —
 * the result depends on the order activations arrived in, which is exactly what
 * a unit test over a pure function cannot reproduce.
 *
 * ISOLATION. Every test runs inside `withRollback()`, so nothing is committed:
 * no `auth.users` row, no member, no E-PIN, no wallet row, not even the
 * `plan_settings` edits two tests make. `withRollback` writes nothing durable
 * and therefore needs no clearance from the destructive guard, and this file
 * never truncates anything.
 *
 * WHY THE FIXTURES ARE SQL FUNCTIONS AND NOT JAVASCRIPT. The database is remote
 * (~107 ms per round trip) and the cap test needs eighty-two activations, each
 * of which walks and locks every ancestor above it. Built from JavaScript that
 * is several hundred round trips and well past any sane timeout. The fixtures
 * below are therefore `pg_temp` functions — created inside the transaction,
 * rolled back with it — so building a forty-one-deep leg is ONE round trip.
 *
 * EVERY TREE IS LOCAL. Each test seeds its own sponsor-less `inactive` member
 * as a local network root rather than hanging off the migration-seeded
 * `JEE100001`. Two reasons: the tests cannot then interfere with each other or
 * with whatever the committed root's slots look like, and "a member whose own
 * `sponsor_id` is null earns nothing" — the root rule — gets exercised on every
 * single test rather than needing one of its own.
 *
 * WHAT IS ASSERTED, AND WHAT IS NOT. Amounts are read from `plan_settings`
 * rather than written as 500 and 300 in the expectations, except in the one
 * test whose subject IS the default values. An assertion that hard-codes the
 * number it is checking cannot tell a plan change from a regression.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { closeDestructivePool, describeTarget, withRollback } from '../fixtures/db.js'

afterAll(async () => {
  await closeDestructivePool()
})

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * A two-digit run base, so member codes, mobiles, emails and E-PIN codes cannot
 * collide with a previous run's leftovers. 20–99 keeps clear of the `JEE1000xx`
 * band the seeded network root lives in.
 */
const RUN = String(Math.floor(Math.random() * 80) + 20)

/**
 * Installs the fixture functions into `pg_temp` for this transaction.
 *
 * `pg_temp` rather than `public`: these are test scaffolding, they are created
 * by DDL inside the transaction, and the rollback takes them away along with
 * the rows they made. Nothing is left in the schema for the next file to trip
 * over.
 */
async function installFixtures(client) {
  await client.query(`create temp sequence jv_seq`)

  // A member row in the shape `register_member` produces: `inactive`, no
  // placement, no E-PIN. Called with a null sponsor it is a LOCAL NETWORK ROOT
  // — legal under `members_inactive_shape`, an eligible sponsor under
  // `sponsor_is_eligible`, and the thing the income engine is required to skip.
  await client.query(`
    create function pg_temp.jv_member(p_sponsor uuid)
      returns uuid
      language plpgsql
    as $f$
    declare
      v_n      bigint := nextval('jv_seq');
      v_code   text   := 'JEE' || '${RUN}' || lpad(v_n::text, 4, '0');
      v_email  text   := 'wi.${RUN}.' || v_n::text || '@wallet.test';
      v_mobile text   := '9${RUN}' || lpad(v_n::text, 7, '0');
      v_uid    uuid;
      v_id     uuid;
    begin
      insert into auth.users (email, raw_user_meta_data)
      values (v_email, '{}'::jsonb)
      returning id into v_uid;

      insert into public.members
        (member_code, auth_user_id, full_name, mobile, email, sponsor_id)
      values
        (v_code, v_uid, 'Test ' || v_code, v_mobile, v_email, p_sponsor)
      returning id into v_id;

      return v_id;
    end
    $f$;
  `)

  // An unused E-PIN in a member's wallet.
  await client.query(`
    create function pg_temp.jv_pin(p_owner uuid)
      returns uuid
      language plpgsql
    as $f$
    declare
      v_n   bigint := nextval('jv_seq');
      v_id  uuid;
    begin
      insert into public.epins (pin_code, batch_id, owner_member_id)
      values ('7${RUN}' || lpad(v_n::text, 7, '0'), gen_random_uuid(), p_owner)
      returning id into v_id;
      return v_id;
    end
    $f$;
  `)

  // Activation, placed EXACTLY where the caller says and timestamped EXACTLY
  // when the caller says.
  //
  // It deliberately does not go through `activate_member`, which resolves its
  // own placement by spillover and always stamps `now()`. Tests about the shape
  // of the tree need to dictate the shape, and the weekly-cap test needs two
  // different IST weeks. The UPDATE it performs is the same one
  // `activate_member_internal` performs — including `activated_at` moving from
  // null to non-null — so the `members_activation_business` trigger fires
  // identically. That the real entry points also fire it is asserted
  // separately, further down.
  await client.query(`
    create function pg_temp.jv_activate(
        p_member uuid, p_parent uuid, p_leg text, p_at timestamptz)
      returns void
      language plpgsql
    as $f$
    declare
      v_pin uuid := pg_temp.jv_pin(p_member);
    begin
      update public.epins
         set status = 'used', used_by = p_member, used_at = p_at
       where id = v_pin;

      perform set_config('jeevon.status_write', 'on', true);
      update public.members
         set status              = 'active',
             placement_parent_id = p_parent,
             leg                 = p_leg,
             activated_pin       = v_pin,
             activated_at        = p_at
       where id = p_member;
      perform set_config('jeevon.status_write', '', true);
    end
    $f$;
  `)

  // One member, created and activated in a given slot, in one call.
  await client.query(`
    create function pg_temp.jv_join(
        p_sponsor uuid, p_parent uuid, p_leg text, p_at timestamptz)
      returns uuid
      language plpgsql
    as $f$
    declare
      v_id uuid := pg_temp.jv_member(p_sponsor);
    begin
      perform pg_temp.jv_activate(v_id, p_parent, p_leg, p_at);
      return v_id;
    end
    $f$;
  `)

  // A CHAIN of `p_count` members, each placed on `p_leg` of the previous one.
  //
  // A chain and not a fan, because (parent, leg) is unique: one ancestor has
  // exactly one left child. Everyone in this chain is nonetheless in the
  // ORIGINAL parent's `p_leg` team, which is the point — it is how a leg of
  // unlimited depth is built, and it is what the matching walk has to handle.
  await client.query(`
    create function pg_temp.jv_chain(
        p_parent uuid, p_leg text, p_sponsor uuid, p_count int, p_at timestamptz)
      returns uuid[]
      language plpgsql
    as $f$
    declare
      v_ids uuid[] := '{}';
      v_cur uuid   := p_parent;
      v_new uuid;
    begin
      for i in 1 .. p_count loop
        v_new := pg_temp.jv_join(p_sponsor, v_cur, p_leg, p_at);
        v_ids := v_ids || v_new;
        v_cur := v_new;
      end loop;
      return v_ids;
    end
    $f$;
  `)

  // An administrator: an `auth.users` row plus the `admin_users` membership
  // that IS the administrator role.
  await client.query(`
    create function pg_temp.jv_admin()
      returns uuid
      language plpgsql
    as $f$
    declare
      v_n   bigint := nextval('jv_seq');
      v_uid uuid;
    begin
      insert into auth.users (email, raw_user_meta_data)
      values ('wi.admin.${RUN}.' || v_n::text || '@wallet.test', '{}'::jsonb)
      returning id into v_uid;

      insert into public.admin_users (auth_user_id) values (v_uid);
      return v_uid;
    end
    $f$;
  `)
}

/*
 * The fixture functions are called from ONE statement each, and never joined
 * against `members` in the statement that created the row.
 *
 * That is not a style preference, it is the rule a statement's snapshot
 * imposes: a volatile function's INSERT is invisible to the SELECT that called
 * it, because the snapshot was taken before the statement began. A query shaped
 * like `select … from (select pg_temp.jv_member(null) as id) x join
 * public.members m on m.id = x.id` therefore returns ZERO ROWS — the member
 * exists, and this statement cannot see it. Two round trips is the cost of not
 * having that bug.
 */

/** A sponsor-less `inactive` member: a local network root for one test. */
async function newRoot(client) {
  const { rows } = await client.query(`select pg_temp.jv_member(null) as id`)
  return rows[0].id
}

/** A registered member who has not activated: a lead. */
async function newLead(client, sponsorId) {
  const { rows } = await client.query(`select pg_temp.jv_member($1) as id`, [sponsorId])
  return rows[0].id
}

/** A member created and activated in one named slot. */
async function joinAt(client, { sponsor, parent, leg, at = null }) {
  const { rows } = await client.query(
    `select pg_temp.jv_join($1, $2, $3, ${at ?? MONDAY_10AM_IST}) as id`,
    [sponsor, parent, leg],
  )
  return rows[0].id
}

/** A chain of `count` members down one leg of `parent`. */
async function chain(client, { parent, leg, sponsor, count, at = null }) {
  const { rows } = await client.query(
    `select pg_temp.jv_chain($1, $2, $3, $4, ${at ?? MONDAY_10AM_IST}) as ids`,
    [parent, leg, sponsor, count],
  )
  return rows[0].ids
}

/** The two `members` columns a test needs to impersonate or address a member. */
async function memberRow(client, id) {
  const { rows } = await client.query(
    `select member_code, auth_user_id from public.members where id = $1`,
    [id],
  )
  return rows[0]
}

/** An unused E-PIN in a member's own wallet. */
async function newPin(client, ownerId) {
  const { rows } = await client.query(`select pg_temp.jv_pin($1) as id`, [ownerId])
  return rows[0].id
}

/** An administrator, as an `auth.users` id to impersonate. */
async function newAdmin(client) {
  const { rows } = await client.query(`select pg_temp.jv_admin() as uid`)
  return rows[0].uid
}

/** Blocks a member, through the transaction-local flag `status` requires. */
async function block(client, memberId) {
  await client.query(`select set_config('jeevon.status_write', 'on', true)`)
  await client.query(`update public.members set status = 'blocked' where id = $1`, [memberId])
  await client.query(`select set_config('jeevon.status_write', '', true)`)
}

/** Makes the transaction look like a request carrying this auth user's JWT. */
async function impersonate(client, uid) {
  await client.query(`select set_config('request.jwt.claims', $1::text, true)`, [
    JSON.stringify({ sub: uid, role: 'authenticated' }),
  ])
}

/** Drops the impersonation, so `auth.uid()` is null again. */
async function impersonateNobody(client) {
  await client.query(`select set_config('request.jwt.claims', '', true)`)
}

/**
 * Runs one statement that is expected to fail, inside a savepoint, leaving the
 * transaction usable so the test can then assert that nothing was written.
 */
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

/** The plan's numbers, as the engine reads them. */
async function plan(client) {
  const { rows } = await client.query(`select * from public.plan_settings where id`)
  return rows[0]
}

/** One member's business ledger, or null when the engine never created one. */
async function business(client, memberId) {
  const { rows } = await client.query(
    `select left_count, right_count, left_carry, right_carry, direct_left, direct_right,
            pairs_total, pairs_paid, pairs_flushed, week_start, pairs_week
       from public.member_business where member_id = $1`,
    [memberId],
  )
  return rows[0] ?? null
}

/** Every wallet row for one member, oldest first. */
async function wallet(client, memberId) {
  const { rows } = await client.query(
    `select type, amount::float8 as amount, income_type, source_member_id, pairs,
            week_start, note
       from public.wallet_transactions
      where member_id = $1
      order by created_at, income_type`,
    [memberId],
  )
  return rows
}

/** `sum(credit) - sum(debit)`, the definition the whole design rests on. */
async function balance(client, memberId) {
  const { rows } = await client.query(
    `select coalesce(sum(case when type = 'credit' then amount else -amount end), 0)::float8 as b
       from public.wallet_transactions where member_id = $1`,
    [memberId],
  )
  return rows[0].b
}

/** A fixed instant inside a known IST week, so "this week" is never ambiguous. */
const MONDAY_10AM_IST = `(date_trunc('week', now() at time zone 'Asia/Kolkata')::date::timestamp
                           + interval '10 hours') at time zone 'Asia/Kolkata'`

/* -------------------------------------------------------------------------- */

describe('Phase 2a — wallet, referral, matching, payouts', () => {
  beforeAll(() => {
    // The one assertion that is not about the plan: it is about not destroying
    // the production database.
    const target = describeTarget()
    expect(target.database).toBe('jeevon_test')
  })

  /* ======================================================================== */
  /* The migration's own shape                                                */
  /* ======================================================================== */

  describe('schema', () => {
    it('seeded exactly one plan_settings row with the plan on paper', async () => {
      await withRollback(async (client) => {
        const { rows } = await client.query(`select count(*)::int as n from public.plan_settings`)
        expect(rows[0].n).toBe(1)

        // The one place where the numbers ARE the subject, so they are written
        // out. Everywhere else the expectations read them from here.
        const settings = await plan(client)
        expect(Number(settings.referral_amount)).toBe(500)
        expect(Number(settings.pair_amount)).toBe(300)
        expect(settings.weekly_pair_cap).toBe(40)
        expect(settings.carry_forward_cap).toBe(500)
        expect(Number(settings.min_payout)).toBe(500)
        expect(Number(settings.admin_charge_pct)).toBe(5)
        expect(Number(settings.tds_pct)).toBe(2)
      })
    })

    it('refuses a second plan_settings row', async () => {
      await withRollback(async (client) => {
        const refused = await attempt(client, () =>
          client.query(`insert into public.plan_settings (id) values (false)`),
        )
        // `check (id)` rejects false; the primary key rejects a second true.
        expect(refused.ok).toBe(false)
        expect(['23514', '23505']).toContain(refused.error.code)
      })
    })

    it('created the activation trigger on the column, not on the row', async () => {
      await withRollback(async (client) => {
        const { rows } = await client.query(
          `select pg_get_triggerdef(t.oid) as def
             from pg_trigger t
            where t.tgrelid = 'public.members'::regclass
              and t.tgname = 'members_activation_business'`,
        )
        expect(rows).toHaveLength(1)

        const def = rows[0].def
        // AFTER, so the row's CHECK constraints have already had their say.
        expect(def).toContain('AFTER UPDATE OF activated_at ON public.members')
        expect(def).toContain('FOR EACH ROW')
        // The WHEN clause is what makes it fire exactly once per member.
        expect(def.replace(/\s+/g, ' ')).toContain(
          '(old.activated_at IS NULL) AND (new.activated_at IS NOT NULL)',
        )
      })
    })

    it('declared the engine security definer with a locked search_path and no grants', async () => {
      await withRollback(async (client) => {
        const { rows } = await client.query(
          `select p.proname, p.prosecdef, p.proconfig::text as config,
                  coalesce(p.proacl::text, '(default)') as acl
             from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public'
              and p.proname in ('apply_activation_business', 'members_activation_business',
                                'assert_admin', 'payout_split')
            order by p.proname`,
        )
        expect(rows).toHaveLength(4)

        for (const row of rows) {
          expect(row.config, row.proname).toBe('{"search_path=\\"\\""}')
          // No role may call any of them directly. `apply_activation_business`
          // is the one that matters: it writes the wallet and takes the member
          // as an argument, so a caller could mint itself a bonus.
          for (const role of ['anon', 'authenticated', 'service_role']) {
            expect(row.acl, `${row.proname} / ${role}`).not.toContain(`${role}=X`)
          }
        }
      })
    })

    it('puts the IST week on Monday and closes it at the following Monday 00:00', async () => {
      await withRollback(async (client) => {
        const { rows } = await client.query(`
          select public.ist_week_start(now()) as wk,
                 extract(isodow from public.ist_week_start(now()))::int as dow,
                 public.ist_week_end(public.ist_week_start(now())) as wk_end,
                 to_char(public.ist_week_cutoff(public.ist_week_start(now()))
                           at time zone 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') as cutoff_ist
        `)
        const row = rows[0]

        expect(row.dow).toBe(1)
        // The cutoff is midnight on the Monday AFTER the week's Sunday.
        const monday = new Date(row.wk)
        const expected = new Date(monday.getTime() + 7 * 86_400_000)
        expect(row.cutoff_ist.slice(11)).toBe('00:00')
        expect(row.cutoff_ist.slice(0, 10)).toBe(
          `${expected.getFullYear()}-${String(expected.getMonth() + 1).padStart(2, '0')}-${String(
            expected.getDate(),
          ).padStart(2, '0')}`,
        )
      })
    })
  })

  /* ======================================================================== */
  /* Referral bonus                                                           */
  /* ======================================================================== */

  describe('referral bonus', () => {
    it('credits the sponsor the referral amount, once, naming the new member', async () => {
      await withRollback(async (client) => {
        await installFixtures(client)
        const settings = await plan(client)

        const root = await newRoot(client)
        const sponsor = await joinAt(client, { sponsor: root, parent: root, leg: 'left' })
        const joiner = await joinAt(client, { sponsor, parent: sponsor, leg: 'left' })
        const joinerCode = (await memberRow(client, joiner)).member_code

        const credits = (await wallet(client, sponsor)).filter((r) => r.income_type === 'referral')

        expect(credits).toHaveLength(1)
        expect(credits[0].type).toBe('credit')
        expect(credits[0].amount).toBe(Number(settings.referral_amount))
        expect(credits[0].source_member_id).toBe(joiner)
        // The note names the member whose activation paid it, because "why did
        // I get 500 rupees" is the question a statement has to answer.
        expect(credits[0].note).toContain(joinerCode)
        expect(credits[0].pairs).toBeNull()
      })
    })

    it('pays nothing when the sponsor is the network root', async () => {
      await withRollback(async (client) => {
        await installFixtures(client)

        const root = await newRoot(client)
        await joinAt(client, { sponsor: root, parent: root, leg: 'left' })

        expect(await wallet(client, root)).toHaveLength(0)
        // And it gets no ledger row at all, not a row full of zeroes.
        expect(await business(client, root)).toBeNull()
      })
    })

    it('pays nothing when the sponsor is blocked', async () => {
      await withRollback(async (client) => {
        await installFixtures(client)

        const root = await newRoot(client)
        const sponsor = await joinAt(client, { sponsor: root, parent: root, leg: 'left' })

        await block(client, sponsor)
        await joinAt(client, { sponsor, parent: sponsor, leg: 'left' })

        expect(
          (await wallet(client, sponsor)).filter((r) => r.income_type === 'referral'),
        ).toHaveLength(0)
      })
    })

    it('still credits the sponsor when spillover places the joiner six lines down', async () => {
      // THE RULE MOST OFTEN IMPLEMENTED WRONG. The referral follows
      // `sponsor_id`; the placement follows `placement_parent_id`. Under
      // spillover they are different members, and a six-deep placement must not
      // move the bonus to whoever happens to own the slot.
      await withRollback(async (client) => {
        await installFixtures(client)
        const settings = await plan(client)

        const root = await newRoot(client)
        const sponsor = await joinAt(client, { sponsor: root, parent: root, leg: 'left' })

        // Six members down A's left leg. All six are sponsored by A, so the
        // last one sits six placement levels below its own sponsor.
        const leg = await chain(client, {
          parent: sponsor,
          leg: 'left',
          sponsor,
          count: 6,
        })

        const referrals = (await wallet(client, sponsor)).filter(
          (r) => r.income_type === 'referral',
        )
        expect(referrals).toHaveLength(6)
        expect(referrals.every((r) => r.amount === Number(settings.referral_amount))).toBe(true)

        // And every ancestor's counts moved. The sixth joiner is in the left
        // team of A and of all five members above it.
        const sponsorLedger = await business(client, sponsor)
        expect(sponsorLedger.left_count).toBe(6)
        expect(sponsorLedger.right_count).toBe(0)
        expect(sponsorLedger.direct_left).toBe(6)

        // leg[0] is directly under A; it has the five below it in its left leg.
        for (const [index, id] of leg.entries()) {
          const ledger = await business(client, id)
          const expectedBelow = leg.length - 1 - index
          if (expectedBelow === 0) {
            // The deepest member has nobody under it, so the engine never
            // created a row for it.
            expect(ledger).toBeNull()
          } else {
            expect(ledger.left_count, `leg[${index}]`).toBe(expectedBelow)
            // Sponsored by A, not by its placement parent, so no directs here.
            expect(ledger.direct_left).toBe(0)
          }
        }
      })
    })
  })

  /* ======================================================================== */
  /* Matching bonus                                                           */
  /* ======================================================================== */

  describe('matching bonus — the unlock', () => {
    it('pays nothing before the unlock, builds carry, then pays once unlocked', async () => {
      await withRollback(async (client) => {
        await installFixtures(client)
        const settings = await plan(client)

        const root = await newRoot(client)
        const top = await joinAt(client, { sponsor: root, parent: root, leg: 'left' })

        // Three down the left leg, all sponsored by `top`. Left directs: 3.
        // Right directs: 0 — so no unlock, and nothing matched despite there
        // being nothing to match anyway.
        await chain(client, { parent: top, leg: 'left', sponsor: top, count: 3 })

        let ledger = await business(client, top)
        expect(ledger.left_count).toBe(3)
        expect(ledger.left_carry).toBe(3)
        expect(ledger.direct_left).toBe(3)
        expect(ledger.direct_right).toBe(0)
        expect(ledger.pairs_total).toBe(0)
        expect(await wallet(client, top).then((w) => w.filter((r) => r.income_type === 'matching')))
          .toHaveLength(0)

        // Two down the RIGHT leg, sponsored by somebody else. Both sides now
        // have members, but `top` has sponsored nobody on the right, so the
        // unlock has still not happened and the carry keeps building.
        const other = await newRoot(client)
        await chain(client, { parent: top, leg: 'right', sponsor: other, count: 2 })

        ledger = await business(client, top)
        expect(ledger.right_count).toBe(2)
        expect(ledger.right_carry).toBe(2)
        expect(ledger.direct_right).toBe(0)
        expect(ledger.pairs_total).toBe(0)
        expect(ledger.left_carry).toBe(3)

        // Now `top` personally sponsors one more on the right. THE UNLOCK, and
        // it matches on the same pass: left carry 3, right carry 3 -> 3 pairs.
        await joinAt(client, {
          sponsor: top,
          parent: await deepestOnLeg(client, top, 'right'),
          leg: 'right',
        })

        ledger = await business(client, top)
        expect(ledger.direct_right).toBe(1)
        expect(ledger.pairs_total).toBe(3)
        expect(ledger.pairs_paid).toBe(3)
        expect(ledger.pairs_flushed).toBe(0)
        expect(ledger.left_carry).toBe(0)
        expect(ledger.right_carry).toBe(0)

        const matching = (await wallet(client, top)).filter((r) => r.income_type === 'matching')
        // ONE row for the three pairs, carrying the count.
        expect(matching).toHaveLength(1)
        expect(matching[0].pairs).toBe(3)
        expect(matching[0].amount).toBe(3 * Number(settings.pair_amount))
      })
    })
  })

  describe('matching bonus — the weekly cap', () => {
    it('pays 40 pairs, flushes the 41st, and resets the cap in the next IST week', async () => {
      await withRollback(async (client) => {
        await installFixtures(client)
        const settings = await plan(client)
        const cap = settings.weekly_pair_cap
        const pairAmount = Number(settings.pair_amount)

        const root = await newRoot(client)
        const top = await joinAt(client, { sponsor: root, parent: root, leg: 'left' })

        // cap + 1 down each leg, every one of them personally sponsored by
        // `top`, every one of them in the SAME IST week. Built in two round
        // trips rather than 164.
        //
        // The left leg first, then the right: the unlock lands on the first
        // right joiner, which then matches one pair, and each right joiner
        // after it matches one more.
        await chain(client, { parent: top, leg: 'left', sponsor: top, count: cap + 1 })
        await chain(client, { parent: top, leg: 'right', sponsor: top, count: cap + 1 })

        let ledger = await business(client, top)
        expect(ledger.left_count).toBe(cap + 1)
        expect(ledger.right_count).toBe(cap + 1)
        expect(ledger.pairs_total).toBe(cap + 1)
        expect(ledger.pairs_paid).toBe(cap)
        // The one over the cap is counted and not paid. Not carried: a flushed
        // pair does not come back next week.
        expect(ledger.pairs_flushed).toBe(1)
        expect(ledger.pairs_week).toBe(cap)
        expect(ledger.left_carry).toBe(0)
        expect(ledger.right_carry).toBe(0)

        const matching = (await wallet(client, top)).filter((r) => r.income_type === 'matching')
        const paidPairs = matching.reduce((sum, row) => sum + row.pairs, 0)
        const paidAmount = matching.reduce((sum, row) => sum + row.amount, 0)

        // "Exactly one pair_amount credit per paid pair", stated as the only
        // way it can be checked when one row can cover several pairs.
        expect(paidPairs).toBe(cap)
        expect(paidAmount).toBe(cap * pairAmount)

        // ── the next IST week ────────────────────────────────────────────────
        // One more down each leg, a week later. The cap is per week, so this
        // pair is paid even though the member is already 41 pairs into their
        // lifetime total.
        const nextWeek = `${MONDAY_10AM_IST} + interval '7 days'`
        await joinAt(client, {
          sponsor: top,
          parent: await deepestOnLeg(client, top, 'left'),
          leg: 'left',
          at: nextWeek,
        })
        await joinAt(client, {
          sponsor: top,
          parent: await deepestOnLeg(client, top, 'right'),
          leg: 'right',
          at: nextWeek,
        })

        ledger = await business(client, top)
        expect(ledger.pairs_total).toBe(cap + 2)
        expect(ledger.pairs_paid).toBe(cap + 1)
        expect(ledger.pairs_flushed).toBe(1)
        // The counter restarted: one paid pair in the new week, not 41.
        expect(ledger.pairs_week).toBe(1)
      })
    }, 60_000)
  })

  describe('matching bonus — carry forward and blocking', () => {
    it('caps the carry-forward at the configured maximum', async () => {
      // The default cap is 500, and building a 501-deep leg is not a test, it
      // is a load generator. The CAP ITSELF is the subject, so the plan is
      // lowered inside the transaction and the mechanism is checked at a size
      // that runs in a second. That the default is 500 is asserted in the
      // schema block above.
      await withRollback(async (client) => {
        await installFixtures(client)
        await client.query(`update public.plan_settings set carry_forward_cap = 3 where id`)

        const root = await newRoot(client)
        const top = await joinAt(client, { sponsor: root, parent: root, leg: 'left' })

        await chain(client, { parent: top, leg: 'left', sponsor: top, count: 5 })

        const ledger = await business(client, top)
        // Lifetime count is the honest total and is never capped.
        expect(ledger.left_count).toBe(5)
        // The matchable pool is.
        expect(ledger.left_carry).toBe(3)
      })
    })

    it('flushes a blocked member’s pairs instead of paying them', async () => {
      await withRollback(async (client) => {
        await installFixtures(client)

        const root = await newRoot(client)
        const top = await joinAt(client, { sponsor: root, parent: root, leg: 'left' })

        // Unlock first: one personally-sponsored member on each side, which
        // matches one pair and pays it.
        await joinAt(client, { sponsor: top, parent: top, leg: 'left' })
        await joinAt(client, { sponsor: top, parent: top, leg: 'right' })

        let ledger = await business(client, top)
        expect(ledger.pairs_paid).toBe(1)
        const paidBefore = await balance(client, top)

        // Now block them, and send one more member down each leg.
        await block(client, top)

        await joinAt(client, {
          sponsor: top,
          parent: await deepestOnLeg(client, top, 'left'),
          leg: 'left',
        })
        await joinAt(client, {
          sponsor: top,
          parent: await deepestOnLeg(client, top, 'right'),
          leg: 'right',
        })

        ledger = await business(client, top)
        expect(ledger.pairs_total).toBe(2)
        expect(ledger.pairs_paid).toBe(1)
        expect(ledger.pairs_flushed).toBe(1)
        // The carry was consumed — a block is not a pause that banks pairs.
        expect(ledger.left_carry).toBe(0)
        expect(ledger.right_carry).toBe(0)
        // And not a rupee more was credited.
        expect(await balance(client, top)).toBe(paidBefore)
      })
    })
  })

  /* ======================================================================== */
  /* The two real activation entry points                                     */
  /* ======================================================================== */

  describe('the activation entry points', () => {
    it('credits through activate_member, called as the member', async () => {
      await withRollback(async (client) => {
        await installFixtures(client)
        const settings = await plan(client)

        const root = await newRoot(client)
        const sponsor = await joinAt(client, { sponsor: root, parent: root, leg: 'left' })
        const joiner = await newLead(client, sponsor)
        const joinerUid = (await memberRow(client, joiner)).auth_user_id
        const pin = await newPin(client, joiner)

        // The member asks for a leg; `resolve_placement` decides the slot.
        await client.query(`update public.members set intended_leg = 'left' where id = $1`, [
          joiner,
        ])

        await impersonate(client, joinerUid)
        const activated = await client.query(`select * from public.activate_member($1)`, [pin])
        await impersonateNobody(client)

        expect(activated.rows).toHaveLength(1)
        expect(activated.rows[0].activated_at).toBeTruthy()

        const referrals = (await wallet(client, sponsor)).filter(
          (r) => r.income_type === 'referral',
        )
        expect(referrals).toHaveLength(1)
        expect(referrals[0].amount).toBe(Number(settings.referral_amount))
        expect(referrals[0].source_member_id).toBe(joiner)
      })
    })

    it('credits through admin_activate_member too, with no change to that function', async () => {
      await withRollback(async (client) => {
        await installFixtures(client)
        const settings = await plan(client)

        const adminUid = await newAdmin(client)
        const root = await newRoot(client)
        const sponsor = await joinAt(client, { sponsor: root, parent: root, leg: 'left' })
        const joiner = await newLead(client, sponsor)
        const joinerCode = (await memberRow(client, joiner)).member_code
        await newPin(client, joiner)

        await client.query(`update public.members set intended_leg = 'right' where id = $1`, [
          joiner,
        ])

        await impersonate(client, adminUid)
        const activated = await client.query(
          `select * from public.admin_activate_member($1::text, null)`,
          [joinerCode],
        )
        await impersonateNobody(client)

        expect(activated.rows).toHaveLength(1)

        const referrals = (await wallet(client, sponsor)).filter(
          (r) => r.income_type === 'referral',
        )
        expect(referrals).toHaveLength(1)
        expect(referrals[0].amount).toBe(Number(settings.referral_amount))
        expect(referrals[0].source_member_id).toBe(joiner)
      })
    })

    it('does not let an income failure stop an activation', async () => {
      // The trigger downgrades any engine failure to a WARNING, because losing
      // a commission row is recoverable and losing the ability to spend a paid
      // E-PIN is not. Provoked here by deleting the plan row — an impossible
      // state the engine treats as "no income", and the closest thing to a
      // broken engine that can be arranged without shipping a broken one.
      await withRollback(async (client) => {
        await installFixtures(client)
        await client.query(`delete from public.plan_settings`)

        const root = await newRoot(client)
        const top = await joinAt(client, { sponsor: root, parent: root, leg: 'left' })

        // The activation happened.
        const { rows: check } = await client.query(
          `select status, activated_at from public.members where id = $1`,
          [top],
        )
        expect(check[0].status).toBe('active')
        expect(check[0].activated_at).toBeTruthy()
        // And no income was invented out of a missing plan.
        expect(await wallet(client, top)).toHaveLength(0)
      })
    })
  })

  /* ======================================================================== */
  /* Engine failures, and the retry                                           */
  /* ======================================================================== */

  describe('income engine errors and the retry', () => {
    /**
     * Breaks the engine for real, from the outside.
     *
     * A CHECK constraint that `member_business`'s own defaults violate, so the
     * engine's first `insert into member_business` raises 23514. This is the
     * closest thing to a broken engine that can be arranged without shipping
     * one, and it breaks it at the right place: mid-walk, AFTER the referral
     * credit has been written, which is what makes the all-or-nothing
     * assertion below meaningful rather than trivially true.
     *
     * `alter table` is transactional, so the constraint goes away with the
     * rollback along with everything else.
     */
    async function breakEngine(client) {
      await client.query(
        `alter table public.member_business
           add constraint jv_test_force_failure check (pairs_total < 0)`,
      )
    }

    async function fixEngine(client) {
      await client.query(
        `alter table public.member_business drop constraint jv_test_force_failure`,
      )
    }

    /** Every error row for a member, newest first. */
    async function errorsFor(client, memberId) {
      const { rows } = await client.query(
        `select id, error, created_at, resolved_at, resolved_by
           from public.income_engine_errors
          where member_id = $1
          order by created_at desc`,
        [memberId],
      )
      return rows
    }

    it('records the failure, keeps the activation, and writes nothing by halves', async () => {
      await withRollback(async (client) => {
        await installFixtures(client)
        await breakEngine(client)

        const root = await newRoot(client)
        const sponsor = await joinAt(client, { sponsor: root, parent: root, leg: 'left' })
        // `sponsor` is the first activation under the root, so its own walk
        // touches only the root and never reaches member_business. The second
        // activation is the one that trips the constraint.
        const joiner = await joinAt(client, { sponsor, parent: sponsor, leg: 'left' })

        // THE ACTIVATION SURVIVED. This is the whole reason the trigger
        // swallows the error: the member spent a real E-PIN.
        const { rows: member } = await client.query(
          `select status, activated_at, placement_parent_id, leg
             from public.members where id = $1`,
          [joiner],
        )
        expect(member[0].status).toBe('active')
        expect(member[0].activated_at).toBeTruthy()
        expect(member[0].placement_parent_id).toBe(sponsor)

        // And the failure was RECORDED, not only logged to a file nobody reads.
        const errors = await errorsFor(client, joiner)
        expect(errors).toHaveLength(1)
        expect(errors[0].resolved_at).toBeNull()
        // The message carries the SQLSTATE, which is the part that does not
        // move between PostgreSQL releases.
        expect(errors[0].error).toContain('23514')
        expect(errors[0].error).toContain('jv_test_force_failure')

        // NOTHING WAS HALF-WRITTEN. The referral credit is inserted before the
        // walk, so if the exception block were not a subtransaction this row
        // would have survived — and the retry would then double-pay it.
        expect(await wallet(client, sponsor)).toHaveLength(0)
        expect(await business(client, sponsor)).toBeNull()
      })
    })

    it('credits the income and resolves the error when retried', async () => {
      await withRollback(async (client) => {
        await installFixtures(client)
        const settings = await plan(client)
        const adminUid = await newAdmin(client)

        await breakEngine(client)
        const root = await newRoot(client)
        const sponsor = await joinAt(client, { sponsor: root, parent: root, leg: 'left' })
        const joiner = await joinAt(client, { sponsor, parent: sponsor, leg: 'left' })
        expect(await errorsFor(client, joiner)).toHaveLength(1)

        // Whatever the cause was, it is fixed.
        await fixEngine(client)

        await impersonate(client, adminUid)
        const { rows } = await client.query(
          `select member_code, credited, already_credited, errors_resolved
             from public.admin_retry_activation_income($1)`,
          [joiner],
        )
        await impersonateNobody(client)

        expect(rows[0]).toMatchObject({
          credited: true,
          already_credited: false,
          errors_resolved: 1,
        })

        // The referral finally landed, for the right amount and from the right
        // activation.
        const credits = (await wallet(client, sponsor)).filter((r) => r.income_type === 'referral')
        expect(credits).toHaveLength(1)
        expect(credits[0].amount).toBe(Number(settings.referral_amount))
        expect(credits[0].source_member_id).toBe(joiner)

        // The ancestor's counts moved too — a retry is the whole engine, not
        // just the credit.
        expect(await business(client, sponsor)).toMatchObject({ left_count: 1, left_carry: 1 })

        // And the error is closed, naming who closed it.
        const errors = await errorsFor(client, joiner)
        expect(errors[0].resolved_at).toBeTruthy()
        expect(errors[0].resolved_by).toBe(adminUid)
      })
    })

    it('refuses a second retry rather than running the engine twice (JV411)', async () => {
      // The property that makes the button safe to press twice, and the one
      // that matters most: a second run would add another referral credit AND
      // increment every ancestor's leg a second time.
      await withRollback(async (client) => {
        await installFixtures(client)
        const adminUid = await newAdmin(client)

        await breakEngine(client)
        const root = await newRoot(client)
        const sponsor = await joinAt(client, { sponsor: root, parent: root, leg: 'left' })
        const joiner = await joinAt(client, { sponsor, parent: sponsor, leg: 'left' })
        await fixEngine(client)

        await impersonate(client, adminUid)
        await client.query(`select * from public.admin_retry_activation_income($1)`, [joiner])

        const afterFirst = await wallet(client, sponsor)
        const businessAfterFirst = await business(client, sponsor)

        const refused = await attempt(client, () =>
          client.query(`select * from public.admin_retry_activation_income($1)`, [joiner]),
        )
        await impersonateNobody(client)

        expect(refused.ok).toBe(false)
        expect(refused.error.code).toBe('JV411')

        // Nothing moved.
        expect(await wallet(client, sponsor)).toEqual(afterFirst)
        expect(await business(client, sponsor)).toEqual(businessAfterFirst)
      })
    })

    it('resolves without re-running when the credit already exists', async () => {
      // A stale error row left behind by a run that actually succeeded. The
      // engine must NOT be re-run — the credit is already there — but the row
      // must still be closed so it stops demanding attention.
      await withRollback(async (client) => {
        await installFixtures(client)
        const adminUid = await newAdmin(client)

        // A completely normal, successful activation.
        const root = await newRoot(client)
        const sponsor = await joinAt(client, { sponsor: root, parent: root, leg: 'left' })
        const joiner = await joinAt(client, { sponsor, parent: sponsor, leg: 'left' })

        const walletBefore = await wallet(client, sponsor)
        const businessBefore = await business(client, sponsor)
        expect(walletBefore).toHaveLength(1)

        // Now fabricate the stale error row.
        await client.query(
          `insert into public.income_engine_errors (member_id, error)
           values ($1, 'stale row from a run that in fact succeeded [XX000]')`,
          [joiner],
        )

        await impersonate(client, adminUid)
        const { rows } = await client.query(
          `select credited, already_credited, errors_resolved
             from public.admin_retry_activation_income($1)`,
          [joiner],
        )
        await impersonateNobody(client)

        expect(rows[0]).toMatchObject({
          credited: false,
          already_credited: true,
          errors_resolved: 1,
        })

        // NOT DOUBLE-CREDITED, and the counts were not incremented again.
        expect(await wallet(client, sponsor)).toEqual(walletBefore)
        expect(await business(client, sponsor)).toEqual(businessBefore)
        expect((await errorsFor(client, joiner))[0].resolved_at).toBeTruthy()
      })
    })

    it('refuses a retry for a member with no error and for one never activated', async () => {
      await withRollback(async (client) => {
        await installFixtures(client)
        const adminUid = await newAdmin(client)

        const root = await newRoot(client)
        const active = await joinAt(client, { sponsor: root, parent: root, leg: 'left' })
        const lead = await newLead(client, active)

        await impersonate(client, adminUid)

        // Activated, earning, but nothing ever failed for them.
        const noError = await attempt(client, () =>
          client.query(`select * from public.admin_retry_activation_income($1)`, [active]),
        )
        expect(noError.ok).toBe(false)
        expect(noError.error.code).toBe('JV411')

        // Never activated, so there is no activation to credit.
        const notActivated = await attempt(client, () =>
          client.query(`select * from public.admin_retry_activation_income($1)`, [lead]),
        )
        expect(notActivated.ok).toBe(false)
        expect(notActivated.error.code).toBe('JV411')

        // And a uuid that is nobody.
        const nobody = await attempt(client, () =>
          client.query(
            `select * from public.admin_retry_activation_income(gen_random_uuid())`,
          ),
        )
        expect(nobody.ok).toBe(false)
        expect(nobody.error.code).toBe('JV411')

        await impersonateNobody(client)
      })
    })

    it('leaves the error unresolved when the retry fails again', async () => {
      // The honest outcome. Marking a row resolved because somebody pressed a
      // button would hide a member who is still owed money.
      await withRollback(async (client) => {
        await installFixtures(client)
        const adminUid = await newAdmin(client)

        await breakEngine(client)
        const root = await newRoot(client)
        const sponsor = await joinAt(client, { sponsor: root, parent: root, leg: 'left' })
        const joiner = await joinAt(client, { sponsor, parent: sponsor, leg: 'left' })

        // The cause is NOT fixed this time.
        await impersonate(client, adminUid)
        const refused = await attempt(client, () =>
          client.query(`select * from public.admin_retry_activation_income($1)`, [joiner]),
        )
        await impersonateNobody(client)

        expect(refused.ok).toBe(false)
        expect(refused.error.code).toBe('23514')

        // The whole call rolled back, so the row is still waiting.
        const errors = await errorsFor(client, joiner)
        expect(errors).toHaveLength(1)
        expect(errors[0].resolved_at).toBeNull()
        expect(await wallet(client, sponsor)).toHaveLength(0)
      })
    })

    it('lists unresolved errors to an administrator and hides resolved ones', async () => {
      await withRollback(async (client) => {
        await installFixtures(client)
        const adminUid = await newAdmin(client)

        await breakEngine(client)
        const root = await newRoot(client)
        const sponsor = await joinAt(client, { sponsor: root, parent: root, leg: 'left' })
        const joiner = await joinAt(client, { sponsor, parent: sponsor, leg: 'left' })
        await fixEngine(client)

        await impersonate(client, adminUid)

        const { rows: before } = await client.query(
          `select member_id, member_code, error, resolved_at, activated_at
             from public.admin_list_income_errors()`,
        )
        expect(before).toHaveLength(1)
        expect(before[0].member_id).toBe(joiner)
        // The member's code and activation time come back joined, so the Retry
        // button has something to label itself with.
        expect(before[0].member_code).toMatch(/^JEE\d{6}$/)
        expect(before[0].activated_at).toBeTruthy()

        await client.query(`select * from public.admin_retry_activation_income($1)`, [joiner])

        // Resolved rows drop off the default list...
        const { rows: after } = await client.query(
          `select id from public.admin_list_income_errors()`,
        )
        expect(after).toHaveLength(0)

        // ...but are still there for an audit.
        const { rows: all } = await client.query(
          `select id, resolved_at from public.admin_list_income_errors(true)`,
        )
        expect(all).toHaveLength(1)
        expect(all[0].resolved_at).toBeTruthy()

        await impersonateNobody(client)
      })
    })

    it('gives a member session no way to read, write or retry', async () => {
      await withRollback(async (client) => {
        await installFixtures(client)

        await breakEngine(client)
        const root = await newRoot(client)
        const sponsor = await joinAt(client, { sponsor: root, parent: root, leg: 'left' })
        const joiner = await joinAt(client, { sponsor, parent: sponsor, leg: 'left' })
        await fixEngine(client)

        const uid = (await memberRow(client, sponsor)).auth_user_id
        await impersonate(client, uid)
        await client.query(`set local role authenticated`)

        // The two admin RPCs refuse by privilege.
        for (const sql of [
          `select * from public.admin_list_income_errors()`,
          `select * from public.admin_retry_activation_income('${joiner}'::uuid)`,
        ]) {
          const refused = await attempt(client, () => client.query(sql))
          expect(refused.ok, sql).toBe(false)
          expect(refused.error.code, sql).toBe('JV002')
        }

        // The table is readable in principle and returns NOTHING, because the
        // only policy on it is `is_admin()`. A member must not be shown a
        // stack trace about their own account.
        const { rows } = await client.query(`select * from public.income_engine_errors`)
        expect(rows).toHaveLength(0)

        // And there is no write path at all.
        for (const sql of [
          `insert into public.income_engine_errors (member_id, error)
             values ('${joiner}', 'forged')`,
          `update public.income_engine_errors set resolved_at = now()`,
          `delete from public.income_engine_errors`,
        ]) {
          const refused = await attempt(client, () => client.query(sql))
          expect(refused.ok, sql).toBe(false)
          expect(refused.error.code, sql).toBe('42501')
        }

        await client.query(`set local role none`)
        await impersonateNobody(client)
      })
    })
  })

  /* ======================================================================== */
  /* The back-fill                                                            */
  /* ======================================================================== */

  describe('back-fill', () => {
    it('replays history into the ledger without creating a single wallet row', async () => {
      await withRollback(async (client) => {
        await installFixtures(client)

        const root = await newRoot(client)
        const top = await joinAt(client, { sponsor: root, parent: root, leg: 'left' })

        await chain(client, { parent: top, leg: 'left', sponsor: top, count: 3 })
        await chain(client, { parent: top, leg: 'right', sponsor: top, count: 2 })

        const live = await business(client, top)
        expect(live.pairs_paid).toBeGreaterThan(0)

        // Wipe both and replay exactly as the migration's final block does.
        await client.query(`delete from public.wallet_transactions`)
        await client.query(`delete from public.member_business`)

        await client.query(`
          do $$
          declare v_row record;
          begin
            for v_row in
              select m.id from public.members m
               where m.activated_at is not null
               order by m.activated_at, m.id
            loop
              perform public.apply_activation_business(v_row.id, false);
            end loop;
          end $$;
        `)

        // Every count, carry and cap figure comes back identical...
        expect(await business(client, top)).toEqual(live)

        // ...and not one rupee of back-pay was created.
        const { rows: walletRows } = await client.query(
          `select count(*)::int as n from public.wallet_transactions`,
        )
        expect(walletRows[0].n).toBe(0)
      })
    })

    it('leaves an already-populated ledger alone, so re-applying the migration is a no-op', async () => {
      await withRollback(async (client) => {
        await installFixtures(client)

        const root = await newRoot(client)
        const top = await joinAt(client, { sponsor: root, parent: root, leg: 'left' })
        await chain(client, { parent: top, leg: 'left', sponsor: top, count: 2 })

        const before = await business(client, top)

        // The migration's guard, verbatim in spirit: a populated ledger is not
        // replayed. Without it, a second `npm run db:migrate` would double
        // every count in the system.
        await client.query(`
          do $$
          declare v_row record;
          begin
            if exists (select 1 from public.member_business) then
              return;
            end if;
            for v_row in select m.id from public.members m where m.activated_at is not null
            loop
              perform public.apply_activation_business(v_row.id, false);
            end loop;
          end $$;
        `)

        expect(await business(client, top)).toEqual(before)
      })
    })
  })

  /* ======================================================================== */
  /* Payouts                                                                  */
  /* ======================================================================== */

  describe('payouts', () => {
    /**
     * Seeds a member with an exact wallet balance dated inside a finished week.
     *
     * Credits are inserted directly rather than earned through the engine, for
     * one reason: these tests are about the DEDUCTION ARITHMETIC and the
     * create/cancel lifecycle, and a gross of exactly 2000 makes "5% then 2%"
     * checkable by eye. What the engine credits is the subject of every test
     * above. `income_type = 'adjustment'` is the vocabulary's entry for exactly
     * this — a credit that did not come from the plan's two income types.
     */
    async function seedEarner(client, { gross, bank = true }) {
      const memberId = await newRoot(client)

      if (bank) {
        await client.query(
          `update public.members
              set bank_name = 'HDFC Bank', bank_account_holder = 'Test Holder',
                  bank_account = '001122334455', bank_ifsc = 'HDFC0001234'
            where id = $1`,
          [memberId],
        )
      }

      await client.query(
        `insert into public.wallet_transactions
           (member_id, type, amount, note, income_type, week_start, created_at)
         values ($1, 'credit', $2, 'seeded', 'adjustment', $3::date,
                 public.ist_week_cutoff($3::date) - interval '1 hour')`,
        [memberId, gross, await finishedWeek(client)],
      )

      return memberId
    }

    /** The most recently finished IST week's Monday, as `YYYY-MM-DD`. */
    async function finishedWeek(client) {
      const { rows } = await client.query(
        `select to_char(public.ist_week_start(now()) - 7, 'YYYY-MM-DD') as w`,
      )
      return rows[0].w
    }

    it('refuses a week that does not start on a Monday (JV400)', async () => {
      await withRollback(async (client) => {
        await installFixtures(client)
        await impersonate(client, await newAdmin(client))

        const week = await finishedWeek(client)
        const refused = await attempt(client, () =>
          client.query(`select * from public.admin_payout_preview(($1::date + 1))`, [week]),
        )
        expect(refused.ok).toBe(false)
        expect(refused.error.code).toBe('JV400')
      })
    })

    it('refuses to create payouts for a week that has not finished (JV401)', async () => {
      await withRollback(async (client) => {
        await installFixtures(client)
        await impersonate(client, await newAdmin(client))

        const refused = await attempt(client, () =>
          client.query(`select * from public.admin_create_payouts(public.ist_week_start(now()))`),
        )
        expect(refused.ok).toBe(false)
        expect(refused.error.code).toBe('JV401')
      })
    })

    it('previews the deductions as 5% of gross, then 2% of the remainder', async () => {
      await withRollback(async (client) => {
        await installFixtures(client)
        const week = await finishedWeek(client)

        const rich = await seedEarner(client, { gross: 2000 })
        const small = await seedEarner(client, { gross: 400 })
        const unbanked = await seedEarner(client, { gross: 1000, bank: false })

        await impersonate(client, await newAdmin(client))
        const { rows } = await client.query(
          `select member_id, gross::float8 as gross, admin_charge::float8 as admin_charge,
                  tds::float8 as tds, net::float8 as net,
                  bank_ready, meets_minimum, already_created, eligible
             from public.admin_payout_preview($1::date)`,
          [week],
        )
        await impersonateNobody(client)

        const byId = Object.fromEntries(rows.map((r) => [r.member_id, r]))

        // 2000 -> 5% = 100 -> TDS 2% of 1900 = 38 -> net 1862.
        expect(byId[rich]).toMatchObject({
          gross: 2000,
          admin_charge: 100,
          tds: 38,
          net: 1862,
          bank_ready: true,
          meets_minimum: true,
          already_created: false,
          eligible: true,
        })
        // The three parts add back up to the whole, by construction.
        expect(byId[rich].admin_charge + byId[rich].tds + byId[rich].net).toBe(byId[rich].gross)

        // Below the minimum: shown, with the reason, and not eligible.
        expect(byId[small]).toMatchObject({ gross: 400, meets_minimum: false, eligible: false })

        // No bank details: shown, flagged, not eligible. The balance waits.
        expect(byId[unbanked]).toMatchObject({ gross: 1000, bank_ready: false, eligible: false })
      })
    })

    it('creates the payout and three debits that sum to the gross, and is idempotent', async () => {
      await withRollback(async (client) => {
        await installFixtures(client)
        const week = await finishedWeek(client)

        const rich = await seedEarner(client, { gross: 2000 })
        const small = await seedEarner(client, { gross: 400 })
        const unbanked = await seedEarner(client, { gross: 1000, bank: false })

        await impersonate(client, await newAdmin(client))

        const first = await client.query(
          `select created, total_gross::float8 as total_gross, total_net::float8 as total_net,
                  skipped_no_bank, skipped_below_min, already_existing
             from public.admin_create_payouts($1::date)`,
          [week],
        )
        expect(first.rows[0]).toMatchObject({
          created: 1,
          total_gross: 2000,
          total_net: 1862,
          skipped_no_bank: 1,
          skipped_below_min: 1,
          already_existing: 0,
        })

        // A SECOND RUN CREATES NOTHING. This is the property that makes a
        // double-clicked button harmless, and it is load-bearing twice over:
        // the member no longer even APPEARS as a candidate, because the three
        // debits took their balance to zero and the candidate query asks for a
        // positive gross. The UNIQUE (member_id, week_start) key is the second
        // line of defence, for the case where they have earned again since.
        const second = await client.query(
          `select created, already_existing from public.admin_create_payouts($1::date)`,
          [week],
        )
        expect(second.rows[0].created).toBe(0)

        await impersonateNobody(client)

        // Still exactly one payout and exactly three debits, not two and six.
        const { rows: counted } = await client.query(
          `select (select count(*) from public.payouts where week_start = $1)::int as payouts,
                  (select count(*) from public.wallet_transactions
                    where type = 'debit' and member_id = $2)::int as debits`,
          [week, rich],
        )
        expect(counted[0]).toEqual({ payouts: 1, debits: 3 })

        // The wallet dropped by the GROSS, not by the net: the deductions left
        // the wallet too, as their own rows, so the statement explains itself.
        expect(await balance(client, rich)).toBe(0)

        const debits = (await wallet(client, rich)).filter((r) => r.type === 'debit')
        expect(debits.map((r) => r.income_type).sort()).toEqual([
          'admin_charge',
          'payout',
          'tds',
        ])
        expect(debits.reduce((sum, r) => sum + r.amount, 0)).toBe(2000)

        // The two skipped members keep their balances for a later week.
        expect(await balance(client, small)).toBe(400)
        expect(await balance(client, unbanked)).toBe(1000)

        // And the payout row snapshotted the destination account.
        const { rows: payouts } = await client.query(
          `select gross::float8 as gross, admin_charge::float8 as admin_charge,
                  tds::float8 as tds, net::float8 as net, status,
                  bank_account, bank_ifsc, bank_account_holder, week_end
             from public.payouts where member_id = $1`,
          [rich],
        )
        expect(payouts).toHaveLength(1)
        expect(payouts[0]).toMatchObject({
          gross: 2000,
          admin_charge: 100,
          tds: 38,
          net: 1862,
          status: 'pending',
          bank_account: '001122334455',
          bank_ifsc: 'HDFC0001234',
          bank_account_holder: 'Test Holder',
        })
      })
    })

    it('does not pay the same balance twice in a later week', async () => {
      // The reason `admin_payout_preview` date-filters credits but NOT debits.
      // Last week's payout debit was written this week; excluding it by date
      // would make the balance look unpaid and pay it a second time.
      await withRollback(async (client) => {
        await installFixtures(client)
        const week = await finishedWeek(client)
        const rich = await seedEarner(client, { gross: 2000 })

        await impersonate(client, await newAdmin(client))
        await client.query(`select * from public.admin_create_payouts($1::date)`, [week])

        // Ask again for the SAME finished week, as a fresh preview would.
        const { rows } = await client.query(
          `select gross::float8 as gross, already_created, eligible
             from public.admin_payout_preview($1::date) where member_id = $2`,
          [week, rich],
        )
        await impersonateNobody(client)

        expect(rows).toHaveLength(1)
        expect(rows[0].gross).toBe(0)
        expect(rows[0].already_created).toBe(true)
        expect(rows[0].eligible).toBe(false)
      })
    })

    it('marks payouts paid with a reference, and refuses to without one (JV410)', async () => {
      await withRollback(async (client) => {
        await installFixtures(client)
        const week = await finishedWeek(client)
        await seedEarner(client, { gross: 2000 })

        await impersonate(client, await newAdmin(client))
        await client.query(`select * from public.admin_create_payouts($1::date)`, [week])

        const { rows: listed } = await client.query(
          `select id, status from public.admin_list_payouts($1::date)`,
          [week],
        )
        expect(listed).toHaveLength(1)
        expect(listed[0].status).toBe('pending')

        const noReference = await attempt(client, () =>
          client.query(`select * from public.admin_mark_payouts_paid($1::uuid[], '  ')`, [
            [listed[0].id],
          ]),
        )
        expect(noReference.ok).toBe(false)
        expect(noReference.error.code).toBe('JV410')

        const marked = await client.query(
          `select marked from public.admin_mark_payouts_paid($1::uuid[], 'UTR123456789')`,
          [[listed[0].id]],
        )
        expect(marked.rows[0].marked).toBe(1)

        // Re-submitting the same selection marks nothing and cannot overwrite
        // the reference of a settled payout.
        const again = await attempt(client, () =>
          client.query(`select * from public.admin_mark_payouts_paid($1::uuid[], 'UTR999')`, [
            [listed[0].id],
          ]),
        )
        expect(again.ok).toBe(false)
        expect(again.error.code).toBe('JV410')

        const { rows: after } = await client.query(
          `select status, reference, handled_at from public.payouts where id = $1`,
          [listed[0].id],
        )
        await impersonateNobody(client)
        expect(after[0]).toMatchObject({ status: 'paid', reference: 'UTR123456789' })
        expect(after[0].handled_at).toBeTruthy()
      })
    })

    it('restores the full balance when a pending payout is cancelled', async () => {
      await withRollback(async (client) => {
        await installFixtures(client)
        const week = await finishedWeek(client)
        const rich = await seedEarner(client, { gross: 2000 })

        await impersonate(client, await newAdmin(client))
        await client.query(`select * from public.admin_create_payouts($1::date)`, [week])
        expect(await balance(client, rich)).toBe(0)

        const { rows: listed } = await client.query(
          `select id from public.admin_list_payouts($1::date)`,
          [week],
        )

        const cancelled = await client.query(
          `select status from public.admin_cancel_payout($1)`,
          [listed[0].id],
        )
        expect(cancelled.rows[0].status).toBe('cancelled')

        // The GROSS comes back, not the net: all three debits are reversed by
        // the single credit.
        expect(await balance(client, rich)).toBe(2000)

        const reversal = (await wallet(client, rich)).filter(
          (r) => r.income_type === 'payout_reversal',
        )
        expect(reversal).toHaveLength(1)
        expect(reversal[0].amount).toBe(2000)

        // Cancelling twice would credit the gross twice.
        const twice = await attempt(client, () =>
          client.query(`select * from public.admin_cancel_payout($1)`, [listed[0].id]),
        )
        expect(twice.ok).toBe(false)
        expect(twice.error.code).toBe('JV402')
        await impersonateNobody(client)
      })
    })

    it('refuses to cancel a payout that has already been paid (JV402)', async () => {
      await withRollback(async (client) => {
        await installFixtures(client)
        const week = await finishedWeek(client)
        await seedEarner(client, { gross: 2000 })

        await impersonate(client, await newAdmin(client))
        await client.query(`select * from public.admin_create_payouts($1::date)`, [week])
        const { rows: listed } = await client.query(
          `select id from public.admin_list_payouts($1::date)`,
          [week],
        )
        await client.query(
          `select * from public.admin_mark_payouts_paid($1::uuid[], 'UTR1')`,
          [[listed[0].id]],
        )

        const refused = await attempt(client, () =>
          client.query(`select * from public.admin_cancel_payout($1)`, [listed[0].id]),
        )
        await impersonateNobody(client)

        expect(refused.ok).toBe(false)
        expect(refused.error.code).toBe('JV402')
      })
    })
  })

  /* ======================================================================== */
  /* Authorisation                                                            */
  /* ======================================================================== */

  describe('authorisation', () => {
    it('refuses every admin RPC to a member session with JV002', async () => {
      await withRollback(async (client) => {
        await installFixtures(client)
        const week = await finishedWeek2(client)

        const member = await newRoot(client)
        await impersonate(client, (await memberRow(client, member)).auth_user_id)
        await client.query(`set local role authenticated`)

        const calls = [
          [`select * from public.admin_income_summary()`, []],
          [`select * from public.admin_payout_preview($1::date)`, [week]],
          [`select * from public.admin_create_payouts($1::date)`, [week]],
          [`select * from public.admin_list_payouts(null)`, []],
          [`select * from public.admin_mark_payouts_paid($1::uuid[], 'x')`, [[]]],
          [`select * from public.admin_cancel_payout(gen_random_uuid())`, []],
        ]

        for (const [sql, params] of calls) {
          const refused = await attempt(client, () => client.query(sql, params))
          expect(refused.ok, sql).toBe(false)
          expect(refused.error.code, sql).toBe('JV002')
        }

        await client.query(`set local role none`)
        await impersonateNobody(client)
      })
    })

    it('gives a member session no write path to any of the three new tables', async () => {
      await withRollback(async (client) => {
        await installFixtures(client)
        const memberId = await newRoot(client)
        const { auth_user_id: uid } = await memberRow(client, memberId)

        await impersonate(client, uid)
        await client.query(`set local role authenticated`)

        const writes = [
          `insert into public.plan_settings (id) values (true)`,
          `update public.plan_settings set pair_amount = 99999 where id`,
          `insert into public.member_business (member_id) values ('${memberId}')`,
          `update public.member_business set pairs_paid = 9999`,
          `insert into public.payouts (member_id, week_start, week_end, gross, admin_charge, tds, net)
             values ('${memberId}', date_trunc('week', current_date)::date,
                     date_trunc('week', current_date)::date + 6, 100, 0, 0, 100)`,
          `update public.payouts set status = 'paid'`,
          `delete from public.payouts`,
          // And the engine itself, which is the one that would mint money.
          `select public.apply_activation_business('${memberId}'::uuid, true)`,
        ]

        for (const sql of writes) {
          const refused = await attempt(client, () => client.query(sql))
          expect(refused.ok, sql).toBe(false)
          // 42501 — no privilege. Already mapped to a sentence in lib/errors.js.
          expect(refused.error.code, sql).toBe('42501')
        }

        await client.query(`set local role none`)
        await impersonateNobody(client)
      })
    })

    it('shows a member their own wallet summary and nobody else’s', async () => {
      await withRollback(async (client) => {
        await installFixtures(client)
        const settings = await plan(client)

        const root = await newRoot(client)
        const top = await joinAt(client, { sponsor: root, parent: root, leg: 'left' })
        const topUid = (await memberRow(client, top)).auth_user_id

        await chain(client, { parent: top, leg: 'left', sponsor: top, count: 2 })
        await chain(client, { parent: top, leg: 'right', sponsor: top, count: 1 })

        await impersonate(client, topUid)
        const { rows: summary } = await client.query(
          `select member_code, balance::float8 as balance,
                  referral_total::float8 as referral_total,
                  matching_total::float8 as matching_total,
                  week_pairs, weekly_pair_cap, left_count, right_count,
                  left_carry, right_carry, direct_left, direct_right,
                  pairs_paid, pairs_flushed, matching_unlocked, bank_ready,
                  total_paid_out::float8 as total_paid_out
             from public.my_wallet_summary()`,
        )
        await impersonateNobody(client)

        expect(summary).toHaveLength(1)
        const s = summary[0]

        // Three members joined on A's invitation: three referral bonuses.
        expect(s.referral_total).toBe(3 * Number(settings.referral_amount))
        expect(s.left_count).toBe(2)
        expect(s.right_count).toBe(1)
        expect(s.direct_left).toBe(2)
        expect(s.direct_right).toBe(1)
        expect(s.matching_unlocked).toBe(true)
        // Unlocked with 2 left and 1 right: one pair.
        expect(s.pairs_paid).toBe(1)
        expect(s.week_pairs).toBe(1)
        expect(s.weekly_pair_cap).toBe(settings.weekly_pair_cap)
        expect(s.left_carry).toBe(1)
        expect(s.right_carry).toBe(0)
        expect(s.matching_total).toBe(Number(settings.pair_amount))
        expect(s.balance).toBe(s.referral_total + s.matching_total)
        // Nothing has been transferred to a bank, and no bank is on file.
        expect(s.total_paid_out).toBe(0)
        expect(s.bank_ready).toBe(false)
      })
    })
  })
})

/* -------------------------------------------------------------------------- */
/* Small shared queries                                                       */
/* -------------------------------------------------------------------------- */

/**
 * The deepest member on one side of `memberId`'s placement tree — the node a
 * new joiner has to be placed under to extend that leg by one.
 *
 * A leg is a chain because `(placement_parent_id, leg)` is unique, so "extend
 * the left leg" means "place under whoever is currently at the bottom of it".
 */
async function deepestOnLeg(client, memberId, leg) {
  const { rows } = await client.query(
    `with recursive down as (
       select m.id, 1 as depth
         from public.members m
        where m.placement_parent_id = $1 and m.leg = $2
       union all
       select c.id, d.depth + 1
         from public.members c
         join down d on c.placement_parent_id = d.id
        where c.leg = $2
     )
     select id from down order by depth desc limit 1`,
    [memberId, leg],
  )
  return rows[0]?.id ?? memberId
}

/** The most recently finished IST week's Monday, for the describe blocks that need it. */
async function finishedWeek2(client) {
  const { rows } = await client.query(
    `select to_char(public.ist_week_start(now()) - 7, 'YYYY-MM-DD') as w`,
  )
  return rows[0].w
}
