import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  TEST_EMAIL_DOMAIN,
  TEST_EMAIL_PREFIX,
  belongsToRun,
  createEmailMinter,
  createRunId,
  isTestEmail,
  parseTestEmail,
  testEmail,
} from '../fixtures/identity.js'

/** Run ids as `createRunId` mints them. */
const arbRunId = () =>
  fc.tuple(fc.integer({ min: 1_000_000_000_000, max: 4_000_000_000_000 }), fc.double({ min: 0, max: 0.999_999, noNaN: true })).map(
    ([now, random]) => createRunId(() => now, () => random),
  )

describe('createRunId', () => {
  it('is lowercase base36', () => {
    fc.assert(
      fc.property(arbRunId(), (runId) => {
        expect(runId).toMatch(/^[0-9a-z]+$/)
      }),
      { numRuns: 100 },
    )
  })

  it('always appends a four-character suffix, zero-padded', () => {
    const stamp = 1_700_000_000_000
    const runId = createRunId(
      () => stamp,
      () => 0,
    )
    expect(runId).toBe(`${stamp.toString(36)}0000`)
    expect(runId.length).toBe(stamp.toString(36).length + 4)
  })

  it('separates two runs started in the same millisecond', () => {
    const stamp = () => 1_700_000_000_000
    expect(createRunId(stamp, () => 0.1)).not.toBe(createRunId(stamp, () => 0.9))
  })

  it('mints something usable with the real clock', () => {
    expect(createRunId()).toMatch(/^[0-9a-z]+$/)
  })
})

describe('testEmail', () => {
  it('uses the reserved .invalid TLD, so a stray signup can never reach a real person', () => {
    expect(TEST_EMAIL_DOMAIN).toBe('example.invalid')
    expect(testEmail('abc123', 1).endsWith('@example.invalid')).toBe(true)
  })

  it('carries the __test_<runid>__ prefix', () => {
    expect(TEST_EMAIL_PREFIX).toBe('__test_')
    expect(testEmail('abc123', 7)).toBe('__test_abc123__7@example.invalid')
  })

  it('round-trips through parseTestEmail for any run id and counter', () => {
    fc.assert(
      fc.property(arbRunId(), fc.nat({ max: 10_000 }), (runId, n) => {
        const email = testEmail(runId, n)
        expect(email.startsWith(`${TEST_EMAIL_PREFIX}${runId}__`)).toBe(true)
        expect(email.endsWith(`@${TEST_EMAIL_DOMAIN}`)).toBe(true)
        expect(isTestEmail(email)).toBe(true)
        expect(parseTestEmail(email)).toEqual({ runId, index: n })
        expect(belongsToRun(email, runId)).toBe(true)
      }),
      { numRuns: 100 },
    )
  })

  it('rejects a run id that is not base36', () => {
    for (const bad of ['ABC', 'a-b', 'a_b', 'a.b', '', 'a b', null, undefined, 42]) {
      expect(() => testEmail(bad, 1)).toThrow(TypeError)
    }
  })

  it('rejects a counter that is not a non-negative integer', () => {
    for (const bad of [-1, 1.5, NaN, '1', null]) {
      expect(() => testEmail('abc', bad)).toThrow(TypeError)
    }
  })
})

describe('isTestEmail', () => {
  const notTestAddresses = [
    'someone@example.com',
    'someone@gmail.com',
    '__test_abc__1@example.com', // right prefix, real TLD
    'abc__1@example.invalid', // right TLD, no prefix
    '__test__1@example.invalid', // empty run id
    '__test_abc__@example.invalid', // no counter
    '__test_abc__x@example.invalid', // non-numeric counter
    '__TEST_abc__1@example.invalid',
    '',
    null,
    undefined,
    42,
  ]

  for (const value of notTestAddresses) {
    it(`rejects ${JSON.stringify(value)}`, () => {
      expect(isTestEmail(value)).toBe(false)
      expect(parseTestEmail(value)).toBeNull()
    })
  }
})

describe('belongsToRun', () => {
  it('is false for an address from a different run', () => {
    const mine = testEmail('aaa111', 1)
    expect(belongsToRun(mine, 'aaa111')).toBe(true)
    expect(belongsToRun(mine, 'bbb222')).toBe(false)
    expect(belongsToRun('someone@example.com', 'aaa111')).toBe(false)
  })
})

describe('createEmailMinter', () => {
  it('issues 1-based consecutive addresses that are all distinct', () => {
    const minter = createEmailMinter('zz99')
    const issued = [minter.next(), minter.next(), minter.next()]
    expect(issued).toEqual([
      '__test_zz99__1@example.invalid',
      '__test_zz99__2@example.invalid',
      '__test_zz99__3@example.invalid',
    ])
    expect(new Set(issued).size).toBe(3)
    expect(minter.count()).toBe(3)
  })
})

describe('tests/fixtures/sessions.js has no truncate capability', () => {
  // The production module must be structurally incapable of truncating, not
  // merely configured not to. The guarantee is about what the module exports and
  // what it imports, so that is what is asserted.
  it('exports no truncate-shaped function and does not import the destructive fixtures', async () => {
    const sessions = await import('../fixtures/sessions.js')
    const exported = Object.keys(sessions)

    expect(exported.length).toBeGreaterThan(0)
    for (const name of exported) {
      expect(name).not.toMatch(/truncate|reset|wipe|dropAll|purge/i)
    }

    const { readFile } = await import('node:fs/promises')
    const source = await readFile(new URL('../fixtures/sessions.js', import.meta.url), 'utf8')
    // Comments discuss the rule, so only executable code is inspected for it.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

    expect(code).not.toMatch(/\btruncate\b/i)
    expect(code).not.toMatch(/from '\.\/db\.js'/)
    expect(code).not.toMatch(/from '\.\/reset\.js'/)
    // The one delete it may issue is always filtered on recorded ids.
    for (const match of code.matchAll(/\.delete\(\)/g)) {
      const following = code.slice(match.index, match.index + 120)
      expect(following).toMatch(/\.in\(/)
    }
  })
})
