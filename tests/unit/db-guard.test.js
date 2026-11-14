import { describe, expect, it } from 'vitest'

import {
  ALLOW_FLAG_VALUE,
  GUARD,
  evaluateDestructiveGuard,
} from '../fixtures/guard.js'
import { PROTECTED_TABLES, RESET_TABLES, protectedTablesInList } from '../fixtures/reset.js'

const PRODUCTION_URL = 'postgresql://postgres:secret@db.example.net:5432/postgres'
const TEST_URL = 'postgresql://postgres:secret@db.example.net:5432/jeevon_test'

/** A fully-safe condition set, so each test can vary exactly one thing. */
const safe = (overrides = {}) => ({
  allowFlag: ALLOW_FLAG_VALUE,
  targetConnectionString: TEST_URL,
  productionConnectionString: PRODUCTION_URL,
  targetDatabase: 'jeevon_test',
  targetIdentity: 'db.example.net:5432/jeevon_test',
  productionIdentity: 'db.example.net:5432/postgres',
  preflight: { activatedMembers: 0, usedEpins: 0, tablesPresent: true, missingTables: [] },
  ...overrides,
})

describe('evaluateDestructiveGuard — the one allowing case', () => {
  it('allows when all four conditions hold', () => {
    const decision = evaluateDestructiveGuard(safe())
    expect(decision).toMatchObject({ allowed: true, code: GUARD.OK })
    expect(decision.message).toMatch(/zero activated members/)
  })
})

describe('condition 1 — the opt-in flag', () => {
  // 'yes' and nothing else. Near-misses are the realistic failure: a shell that
  // quotes the value, a true/1 habit from other tooling, a trailing space.
  const rejected = [undefined, null, '', 'no', 'YES', 'Yes', 'yes ', ' yes', 'true', '1', 'y']

  for (const allowFlag of rejected) {
    it(`refuses when ALLOW_DESTRUCTIVE_DB_TESTS is ${JSON.stringify(allowFlag)}`, () => {
      const decision = evaluateDestructiveGuard(safe({ allowFlag }))
      expect(decision.allowed).toBe(false)
      expect(decision.code).toBe(GUARD.REFUSED_FLAG_NOT_SET)
    })
  }

  it('accepts exactly "yes"', () => {
    expect(evaluateDestructiveGuard(safe({ allowFlag: 'yes' })).allowed).toBe(true)
  })

  it('checks the flag before anything else, so a missing flag is reported even for a bad target', () => {
    const decision = evaluateDestructiveGuard(
      safe({ allowFlag: 'no', targetConnectionString: PRODUCTION_URL, targetDatabase: 'postgres' }),
    )
    expect(decision.code).toBe(GUARD.REFUSED_FLAG_NOT_SET)
  })
})

describe('condition 2 — the copy-paste protection', () => {
  it('refuses when the target string equals DATABASE_URL', () => {
    const decision = evaluateDestructiveGuard(
      safe({ targetConnectionString: PRODUCTION_URL, targetDatabase: 'postgres' }),
    )
    expect(decision.allowed).toBe(false)
    expect(decision.code).toBe(GUARD.REFUSED_TARGET_IS_PRODUCTION_URL)
    expect(decision.message).toMatch(/REFUSING/)
  })

  it('refuses an equal target even when the database name is innocent', () => {
    const url = 'postgresql://postgres:secret@db.example.net:5432/jeevon_test'
    const decision = evaluateDestructiveGuard(
      safe({ targetConnectionString: url, productionConnectionString: url }),
    )
    expect(decision.code).toBe(GUARD.REFUSED_TARGET_IS_PRODUCTION_URL)
  })

  it('ignores surrounding whitespace when comparing the two URLs', () => {
    const decision = evaluateDestructiveGuard(
      safe({
        targetConnectionString: `  ${PRODUCTION_URL}  `,
        targetDatabase: 'postgres',
      }),
    )
    expect(decision.code).toBe(GUARD.REFUSED_TARGET_IS_PRODUCTION_URL)
  })

  for (const targetDatabase of ['postgres', 'POSTGRES', 'Postgres']) {
    it(`refuses a target database named ${JSON.stringify(targetDatabase)}`, () => {
      const decision = evaluateDestructiveGuard(
        safe({
          targetDatabase,
          targetConnectionString: 'postgresql://u:p@other.example.net:5432/postgres',
          targetIdentity: 'other.example.net:5432/postgres',
        }),
      )
      expect(decision.allowed).toBe(false)
      expect(decision.code).toBe(GUARD.REFUSED_TARGET_DATABASE_IS_POSTGRES)
    })
  }

  it('refuses when the connection string names no database at all', () => {
    const decision = evaluateDestructiveGuard(
      safe({
        targetConnectionString: 'postgresql://u:p@db.example.net:5432/',
        targetDatabase: null,
        targetIdentity: 'db.example.net:5432/',
      }),
    )
    expect(decision.allowed).toBe(false)
    expect(decision.code).toBe(GUARD.REFUSED_TARGET_DATABASE_UNKNOWN)
  })

  it('refuses two differently-spelled URLs for the same physical database', () => {
    const decision = evaluateDestructiveGuard(
      safe({
        // Same server and database, different user and query string, so the raw
        // string comparison passes and only the identity comparison catches it.
        targetConnectionString: 'postgresql://other:pw@DB.example.net/jeevon_test?sslmode=require',
        targetDatabase: 'jeevon_test',
        targetIdentity: 'db.example.net:5432/jeevon_test',
        productionIdentity: 'db.example.net:5432/jeevon_test',
      }),
    )
    expect(decision.allowed).toBe(false)
    expect(decision.code).toBe(GUARD.REFUSED_TARGET_IS_PRODUCTION_SERVER)
  })

  it('allows the legitimate pair: one server, two database names', () => {
    expect(evaluateDestructiveGuard(safe()).allowed).toBe(true)
  })

  it('refuses an empty target before considering anything else', () => {
    for (const targetConnectionString of ['', '   ', undefined, null]) {
      const decision = evaluateDestructiveGuard(safe({ targetConnectionString }))
      expect(decision.code).toBe(GUARD.REFUSED_NO_TARGET)
    }
  })
})

describe('condition 3 — the pre-flight emptiness probe', () => {
  it('refuses when the probe has not run', () => {
    for (const preflight of [null, undefined]) {
      const decision = evaluateDestructiveGuard(safe({ preflight }))
      expect(decision.allowed).toBe(false)
      expect(decision.code).toBe(GUARD.REFUSED_PREFLIGHT_MISSING)
    }
  })

  it('refuses when the counts are missing', () => {
    const decision = evaluateDestructiveGuard(
      safe({ preflight: { tablesPresent: true, activatedMembers: null, usedEpins: null } }),
    )
    expect(decision.code).toBe(GUARD.REFUSED_PREFLIGHT_MISSING)
  })

  const nonEmpty = [
    [1, 0],
    [0, 1],
    [1, 1],
    [37, 42],
  ]

  for (const [activatedMembers, usedEpins] of nonEmpty) {
    it(`refuses with ${activatedMembers} activated member(s) and ${usedEpins} used E-PIN(s)`, () => {
      const decision = evaluateDestructiveGuard(
        safe({ preflight: { activatedMembers, usedEpins, tablesPresent: true } }),
      )
      expect(decision.allowed).toBe(false)
      expect(decision.code).toBe(GUARD.REFUSED_TARGET_HOLDS_REAL_DATA)
      expect(decision.message).toContain(`${activatedMembers} activated member(s)`)
      expect(decision.message).toContain(`${usedEpins} used E-PIN(s)`)
    })
  }

  it('allows when both counts are zero', () => {
    const decision = evaluateDestructiveGuard(
      safe({ preflight: { activatedMembers: 0, usedEpins: 0, tablesPresent: true } }),
    )
    expect(decision).toMatchObject({ allowed: true, code: GUARD.OK })
  })
})

describe('condition 4 — a missing table counts as empty, and says so', () => {
  it('allows when both tables are absent', () => {
    const decision = evaluateDestructiveGuard(
      safe({
        preflight: {
          tablesPresent: false,
          missingTables: ['public.members', 'public.epins'],
          activatedMembers: null,
          usedEpins: null,
        },
      }),
    )
    expect(decision.allowed).toBe(true)
    expect(decision.code).toBe(GUARD.OK_SCHEMA_ABSENT)
    expect(decision.message).toContain('public.members, public.epins')
    expect(decision.message).toMatch(/migration has not been applied/)
  })

  it('allows when only one table is absent, and names it', () => {
    const decision = evaluateDestructiveGuard(
      safe({ preflight: { tablesPresent: false, missingTables: ['public.epins'] } }),
    )
    expect(decision.allowed).toBe(true)
    expect(decision.code).toBe(GUARD.OK_SCHEMA_ABSENT)
    expect(decision.message).toContain('public.epins does not exist')
  })

  it('still refuses a missing-table target that is production', () => {
    const decision = evaluateDestructiveGuard(
      safe({
        targetDatabase: 'postgres',
        preflight: { tablesPresent: false, missingTables: ['public.members'] },
      }),
    )
    expect(decision.allowed).toBe(false)
    expect(decision.code).toBe(GUARD.REFUSED_TARGET_DATABASE_IS_POSTGRES)
  })
})

describe('every combination of the four conditions', () => {
  // The exhaustive cross product. 2 flag values x 3 target kinds x 4 pre-flight
  // kinds = 24 cases, and the oracle is written independently of the guard: the
  // decision is "allow" only when the flag is exact, the target is neither
  // production nor named postgres, and the pre-flight says empty or absent.
  const flags = [ALLOW_FLAG_VALUE, 'no']
  const targets = [
    { label: 'test database', targetConnectionString: TEST_URL, targetDatabase: 'jeevon_test', ok: true },
    {
      label: 'DATABASE_URL copy',
      targetConnectionString: PRODUCTION_URL,
      targetDatabase: 'postgres',
      ok: false,
    },
    {
      label: 'another postgres database',
      targetConnectionString: 'postgresql://u:p@other.example.net:5432/postgres',
      targetDatabase: 'postgres',
      ok: false,
    },
  ]
  const preflights = [
    { label: 'empty', value: { activatedMembers: 0, usedEpins: 0, tablesPresent: true }, ok: true },
    {
      label: 'tables absent',
      value: { tablesPresent: false, missingTables: ['public.members', 'public.epins'] },
      ok: true,
    },
    {
      label: 'holds real data',
      value: { activatedMembers: 3, usedEpins: 3, tablesPresent: true },
      ok: false,
    },
    { label: 'not run', value: null, ok: false },
  ]

  for (const allowFlag of flags) {
    for (const target of targets) {
      for (const preflight of preflights) {
        const expected = allowFlag === ALLOW_FLAG_VALUE && target.ok && preflight.ok
        it(`flag=${allowFlag} target=${target.label} preflight=${preflight.label} -> ${
          expected ? 'allow' : 'refuse'
        }`, () => {
          const decision = evaluateDestructiveGuard(
            safe({
              allowFlag,
              targetConnectionString: target.targetConnectionString,
              targetDatabase: target.targetDatabase,
              targetIdentity: `host:5432/${target.targetDatabase}`,
              productionIdentity: 'db.example.net:5432/postgres',
              preflight: preflight.value,
            }),
          )
          expect(decision.allowed).toBe(expected)
          if (!expected) expect(decision.code).toMatch(/^GUARD_REFUSED_/)
        })
      }
    }
  }
})

describe('the reset list', () => {
  it('truncates the seven Phase 1 tables in dependency order', () => {
    expect([...RESET_TABLES]).toEqual([
      'public.members',
      'public.epins',
      'public.pin_history',
      'public.pin_requests',
      'public.wallet_transactions',
      'public.member_lookup_log',
      'auth.users',
    ])
  })

  it('never includes the storefront tables', () => {
    expect(protectedTablesInList()).toEqual([])
    for (const table of PROTECTED_TABLES) {
      expect(RESET_TABLES).not.toContain(table)
    }
  })

  it('detects a storefront table added to the list, qualified or bare', () => {
    expect(protectedTablesInList(['public.members', 'public.orders'])).toEqual(['public.orders'])
    expect(protectedTablesInList(['products'])).toEqual(['public.products'])
  })
})
