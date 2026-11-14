import { readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import { describe, expect, it } from 'vitest'

import { splitStatements } from '../../scripts/lib/sql.mjs'

/**
 * Structural guard for block A1 of the Phase 1 migration.
 *
 * This is a TEXT-level test, and it is weak on purpose: there is no reachable
 * database yet, so nothing here proves that Postgres accepts the file, that a
 * CHECK rejects what it should, or that a second application is a no-op. Those
 * are the db-project tests, and they arrive when a connection does.
 *
 * What it does buy is that the handful of mistakes which are invisible on review
 * and catastrophic in production cannot be reintroduced silently — above all
 * adding `status` to `members_slot_unique`, which would quietly give one slot two
 * occupants the first time a blocked member's downline grew.
 */

const MIGRATION_PATH = path.join(
  process.cwd(),
  'supabase',
  'migrations',
  '20261101000000_mlm_phase_1.sql',
)

const sql = readFileSync(MIGRATION_PATH, 'utf8')

/**
 * The file with every `--` comment and block comment removed, so assertions
 * about SQL cannot be satisfied — or broken — by prose. Comments legitimately
 * discuss the old `position` spelling and the design decisions behind the file.
 */
const code = sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ')

/** Lower-cased, whitespace-collapsed code, for matching multi-line statements. */
const flat = code.toLowerCase().replace(/\s+/g, ' ')

/**
 * Block A1 alone, comments stripped.
 *
 * The scope assertions at the bottom of this file are about what A1 may contain,
 * not about what the FILE may contain: tasks 3, 4 and 5 append functions,
 * triggers, policies, grants and seed rows to the same file by design. Measured
 * against the whole file those assertions would start failing the moment block A2
 * landed, and the honest reading of such a failure is "the test outgrew its
 * premise", not "A1 overreached".
 *
 * So they are bounded by A1's own `END BLOCK A1` marker instead, which keeps the
 * original guarantee — A1 declares tables and nothing else — true for the rest of
 * the project rather than only until the next task.
 */
const A1_END_MARKER = 'END BLOCK A1'
/** The marker lives in a comment, so the slice is taken before comments are stripped. */
const a1Code = stripComments(sql.slice(0, sql.indexOf(A1_END_MARKER)))

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ')
}

describe('the migration file parses as a statement sequence', () => {
  it('splits into statements, with balanced dollar quoting', () => {
    const statements = splitStatements(sql)
    expect(statements.length).toBeGreaterThan(20)

    // An unbalanced $tag$ swallows the rest of the file into one statement,
    // which is the most likely silent error in SQL this size.
    const longest = Math.max(...statements.map((statement) => statement.sql.length))
    expect(longest).toBeLessThan(sql.length / 2)
  })

  it('closes both of its dollar-quoted blocks', () => {
    for (const tag of ['$mlm_pgcrypto$', '$mlm_activated_pin_fkey$']) {
      expect(sql.split(tag)).toHaveLength(3) // open + close => 2 splits around it
    }
  })
})

describe('the seven tables exist, with guarded DDL', () => {
  const tables = [
    'members',
    'epins',
    'pin_history',
    'pin_requests',
    'wallet_transactions',
    'admin_users',
    'member_lookup_log',
  ]

  for (const table of tables) {
    it(`creates public.${table} guarded by if not exists`, () => {
      expect(flat).toContain(`create table if not exists public.${table} (`)
    })
  }

  it('creates no table without the if-not-exists guard', () => {
    const unguarded = [...code.matchAll(/create\s+table\s+(?!if\s+not\s+exists)/gi)]
    expect(unguarded).toHaveLength(0)
  })

  it('creates no index without the if-not-exists guard', () => {
    const unguarded = [...code.matchAll(/create\s+(unique\s+)?index\s+(?!if\s+not\s+exists)/gi)]
    expect(unguarded).toHaveLength(0)
  })

  it('creates members before epins, so the circular reference can be deferred', () => {
    expect(flat.indexOf('create table if not exists public.members')).toBeLessThan(
      flat.indexOf('create table if not exists public.epins'),
    )
  })
})

describe('members_slot_unique — the slot invariant (R1.3)', () => {
  /** The index statement, isolated from the rest of the file. */
  const statement = splitStatements(code).find((candidate) =>
    candidate.sql.toLowerCase().includes('members_slot_unique'),
  )

  it('exists, as a unique index on (placement_parent_id, leg)', () => {
    expect(statement).toBeDefined()
    const flatStatement = statement.sql.toLowerCase().replace(/\s+/g, ' ')
    expect(flatStatement).toContain('create unique index if not exists members_slot_unique')
    expect(flatStatement).toContain('on public.members (placement_parent_id, leg)')
  })

  it('is filtered only on both columns being non-null', () => {
    const flatStatement = statement.sql.toLowerCase().replace(/\s+/g, ' ')
    expect(flatStatement).toContain(
      'where placement_parent_id is not null and leg is not null',
    )
  })

  it('does NOT mention status — a blocked member keeps their slot', () => {
    // The whole point. `and status = 'active'` here would let an activation land
    // on top of a blocked member, giving one slot two occupants.
    expect(statement.sql.toLowerCase()).not.toContain('status')
  })
})

describe('the other two uniqueness indexes', () => {
  it('members_activated_pin_unique is partial on activated_pin (R1.4)', () => {
    expect(flat).toContain(
      'create unique index if not exists members_activated_pin_unique on public.members ' +
        '(activated_pin) where activated_pin is not null',
    )
  })

  it('pin_requests_one_pending_per_member is partial on status = pending (R11.3)', () => {
    expect(flat).toContain(
      "create unique index if not exists pin_requests_one_pending_per_member on " +
        "public.pin_requests (member_id) where status = 'pending'",
    )
  })
})

describe('the six named table-level CHECK constraints (R3.13)', () => {
  const checks = [
    'members_active_shape',
    'members_inactive_shape',
    'members_not_own_sponsor',
    'members_not_own_parent',
    'epins_used_shape',
    'epins_unused_shape',
  ]

  for (const name of checks) {
    it(`declares ${name} as a named constraint`, () => {
      expect(flat).toContain(`constraint ${name} check (`)
    })
  }

  it('members_active_shape requires all four activation columns (R1.1, strict)', () => {
    const [, body] = /constraint\s+members_active_shape\s+check\s*\(([\s\S]*?)\)\),/i.exec(code)
    const flatBody = body.toLowerCase().replace(/\s+/g, ' ')
    expect(flatBody).toContain("status <> 'active'")
    for (const column of ['placement_parent_id', 'leg', 'activated_pin', 'activated_at']) {
      expect(flatBody).toContain(`${column} is not null`)
    }
  })

  it('members_inactive_shape requires placement and pin to be null (R1.2, strict)', () => {
    const [, body] = /constraint\s+members_inactive_shape\s+check\s*\(([\s\S]*?)\)\),/i.exec(code)
    const flatBody = body.toLowerCase().replace(/\s+/g, ' ')
    expect(flatBody).toContain("status <> 'inactive'")
    for (const column of ['placement_parent_id', 'leg', 'activated_pin']) {
      expect(flatBody).toContain(`${column} is null`)
    }
  })
})

describe('the deferred circular foreign key (R3.9)', () => {
  it('adds members.activated_pin -> epins(id) by alter table, not inline', () => {
    expect(flat).toContain('alter table public.members add constraint members_activated_pin_fkey')
    expect(flat).toContain('foreign key (activated_pin) references public.epins (id)')
  })

  it('guards the add on pg_constraint, so a second application is a no-op (R3.10)', () => {
    const [, block] = /\$mlm_activated_pin_fkey\$([\s\S]*?)\$mlm_activated_pin_fkey\$/.exec(sql)
    const flatBlock = block.toLowerCase().replace(/\s+/g, ' ')
    expect(flatBlock).toContain('if not exists')
    expect(flatBlock).toContain('from pg_constraint')
    expect(flatBlock).toContain("conname = 'members_activated_pin_fkey'")
  })
})

describe('the naming decision is applied consistently (Decision 9)', () => {
  it('uses leg and intended_leg as column names', () => {
    expect(flat).toMatch(/\bleg\s+text\b/)
    expect(flat).toMatch(/\bintended_leg\s+text\b/)
  })

  it('never uses the reserved spelling in SQL, quoted or unquoted', () => {
    expect(code.toLowerCase()).not.toMatch(/\bposition\b/)
    expect(code).not.toContain('"position"')
    expect(code.toLowerCase()).not.toContain('intended_position')
  })
})

describe('the storefront tables are untouched (R3.12, by omission)', () => {
  it('never names products or orders anywhere in the file, comments included', () => {
    expect(sql.toLowerCase()).not.toMatch(/\bproducts\b/)
    expect(sql.toLowerCase()).not.toMatch(/\borders\b/)
  })
})

describe('block A1 stays within its own scope', () => {
  // Tasks 3, 4 and 5 append blocks A2, A3 and A4 to this same file. The
  // placeholders have to be there for them to append to, and A1 must not have
  // already done their work.
  for (const banner of ['BLOCK A1 — SCHEMA', 'BLOCK A2', 'BLOCK A3', 'BLOCK A4']) {
    it(`carries the ${banner} banner`, () => {
      expect(sql).toContain(banner)
    })
  }

  it('ends with its own END BLOCK A1 marker, so its extent is testable', () => {
    expect(sql).toContain(A1_END_MARKER)
    expect(a1Code.length).toBeGreaterThan(1000)
    // The marker must come before A2's work, or the slice below proves nothing.
    expect(sql.indexOf(A1_END_MARKER)).toBeLessThan(sql.indexOf('BLOCK A2 — BEHAVIOUR:'))
  })

  it('declares no trigger, function, policy or grant inside A1', () => {
    expect(a1Code.toLowerCase()).not.toMatch(/create\s+(or\s+replace\s+)?(trigger|function)\b/)
    expect(a1Code.toLowerCase()).not.toMatch(/create\s+policy\b/)
    expect(a1Code.toLowerCase()).not.toMatch(/^\s*grant\b/m)
    expect(a1Code.toLowerCase()).not.toMatch(/enable\s+row\s+level\s+security/)
  })

  it('seeds no rows inside A1', () => {
    expect(a1Code.toLowerCase()).not.toMatch(/\binsert\s+into\b/)
  })
})
