import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
  CONNECTION_ENV_VARS,
  ConnectionStringError,
  REQUIRED_ENV_VARS,
  missingEnvVars,
  parseConnectionString,
  redactConnectionString,
} from '../fixtures/env.js'
import { isBlank, locateStatement, splitStatements } from '../../scripts/lib/sql.mjs'

describe('parseConnectionString', () => {
  it('parses a full production-shaped URI', () => {
    const parsed = parseConnectionString(
      'postgresql://postgres:s3cr3t@db.example.net:5433/jeevon_test?sslmode=require',
    )
    expect(parsed).toMatchObject({
      scheme: 'postgresql',
      user: 'postgres',
      hasPassword: true,
      host: 'db.example.net',
      port: 5433,
      database: 'jeevon_test',
    })
    expect(parsed.params).toEqual({ sslmode: 'require' })
    expect(parsed.identity).toBe('db.example.net:5433/jeevon_test')
  })

  it('defaults the port to 5432', () => {
    expect(parseConnectionString('postgres://u:p@host/jeevon_test').port).toBe(5432)
  })

  it('accepts both schemes and rejects every other one', () => {
    expect(parseConnectionString('postgres://u:p@h/db').scheme).toBe('postgres')
    expect(parseConnectionString('postgresql://u:p@h/db').scheme).toBe('postgresql')
    for (const bad of ['mysql://u:p@h/db', 'https://h/db', 'file:///tmp/db']) {
      expect(() => parseConnectionString(bad)).toThrow(ConnectionStringError)
    }
  })

  it('reports a missing database as null rather than guessing', () => {
    expect(parseConnectionString('postgres://u:p@host:5432/').database).toBeNull()
    expect(parseConnectionString('postgres://u:p@host:5432').database).toBeNull()
  })

  it('percent-decodes the user and the database name', () => {
    const parsed = parseConnectionString('postgres://my%40user:p@host/jeevon%5Ftest')
    expect(parsed.user).toBe('my@user')
    expect(parsed.database).toBe('jeevon_test')
  })

  it('notices when there is no password', () => {
    expect(parseConnectionString('postgres://u@host/db').hasPassword).toBe(false)
    expect(parseConnectionString('postgres://u:p@host/db').hasPassword).toBe(true)
  })

  it('lowercases the host in the identity, so case cannot defeat the guard', () => {
    expect(parseConnectionString('postgres://u:p@DB.Example.NET/postgres').identity).toBe(
      'db.example.net:5432/postgres',
    )
  })

  it('handles an IPv6 host', () => {
    const parsed = parseConnectionString('postgres://u:p@[2001:db8::1]:5432/jeevon_test')
    expect(parsed.host).toBe('2001:db8::1')
    expect(parsed.port).toBe(5432)
  })

  it('throws on empty and non-string input instead of returning a null database', () => {
    for (const bad of ['', '   ', null, undefined, 42, {}]) {
      expect(() => parseConnectionString(bad)).toThrow(ConnectionStringError)
    }
  })

  it('throws when there is no host', () => {
    expect(() => parseConnectionString('postgres:///jeevon_test')).toThrow(ConnectionStringError)
  })

  it('never reports "postgres" for a database that is not named postgres', () => {
    // The guard keys on this, so the inverse matters more than the positive case.
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z][a-z0-9_]{0,20}$/).filter((name) => name !== 'postgres'),
        (database) => {
          const parsed = parseConnectionString(`postgres://u:p@db.example.net:5432/${database}`)
          expect(parsed.database).toBe(database)
          expect(parsed.database).not.toBe('postgres')
        },
      ),
      { numRuns: 100 },
    )
  })

  it('round-trips the identity for any host/port/database triple', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z][a-z0-9.-]{0,20}$/),
        fc.integer({ min: 1, max: 65_535 }),
        fc.stringMatching(/^[a-z][a-z0-9_]{0,20}$/),
        (host, port, database) => {
          const parsed = parseConnectionString(`postgres://u:p@${host}:${port}/${database}`)
          expect(parsed.identity).toBe(`${host}:${port}/${database}`)
        },
      ),
      { numRuns: 100 },
    )
  })
})

describe('redactConnectionString', () => {
  it('removes the password', () => {
    const redacted = redactConnectionString('postgresql://postgres:s3cr3t@db.example.net:5432/postgres')
    expect(redacted).not.toContain('s3cr3t')
    expect(redacted).toContain('db.example.net')
    expect(redacted).toContain('***')
  })

  it('degrades gracefully rather than throwing', () => {
    expect(redactConnectionString('')).toBe('(empty)')
    expect(redactConnectionString(undefined)).toBe('(empty)')
    expect(redactConnectionString('not a url')).toBe('(unparseable connection string)')
  })
})

describe('env var declarations', () => {
  it('names the six variables the suite reads', () => {
    expect([...REQUIRED_ENV_VARS]).toEqual([
      'VITE_SUPABASE_URL',
      'VITE_SUPABASE_ANON_KEY',
      'SUPABASE_SERVICE_ROLE_KEY',
      'DATABASE_URL',
      'TEST_DATABASE_URL',
      'ALLOW_DESTRUCTIVE_DB_TESTS',
    ])
  })

  it('allows a script to be pointed only at the two connection variables', () => {
    expect([...CONNECTION_ENV_VARS]).toEqual(['DATABASE_URL', 'TEST_DATABASE_URL'])
  })

  it('treats blank values as missing', () => {
    expect(missingEnvVars(['A', 'B', 'C'], { A: 'x', B: '   ', C: undefined })).toEqual(['B', 'C'])
    expect(missingEnvVars(['A'], { A: 'x' })).toEqual([])
    expect(missingEnvVars(['A'], undefined)).toEqual(['A'])
  })
})

describe('splitStatements — the migration runner s error locator', () => {
  it('splits plain statements', () => {
    const statements = splitStatements('select 1; select 2;')
    expect(statements.map((statement) => statement.sql)).toEqual(['select 1;', 'select 2;'])
  })

  it('does not split inside a dollar-quoted function body', () => {
    const sql = [
      'create function f() returns void language plpgsql as $$',
      'begin',
      "  raise notice 'a; b';",
      '  perform 1;',
      'end',
      '$$;',
      'select 2;',
    ].join('\n')
    const statements = splitStatements(sql)
    expect(statements).toHaveLength(2)
    expect(statements[0].sql).toContain('raise notice')
    expect(statements[1].sql).toBe('select 2;')
  })

  it('does not split inside a tagged dollar quote, a string, or a comment', () => {
    const sql = [
      "select 'a;b';",
      '-- a comment with ; in it',
      '/* block ; comment /* nested ; */ still */',
      'do $tag$ begin perform 1; end $tag$;',
      'select "weird;name" from t;',
    ].join('\n')
    const statements = splitStatements(sql)
    // Three statements: none of the semicolons inside the string, the line
    // comment or the nested block comment created a boundary.
    expect(statements).toHaveLength(3)
    expect(statements[0].sql).toBe("select 'a;b';")
    // Leading comments stay attached to the statement that follows them, which
    // is what makes the printed failing statement readable.
    expect(statements[1].sql).toContain('-- a comment with ; in it')
    expect(statements[1].sql.endsWith('do $tag$ begin perform 1; end $tag$;')).toBe(true)
    expect(statements[2].sql).toBe('select "weird;name" from t;')
  })

  it('treats $1 as a placeholder, not a dollar quote', () => {
    expect(splitStatements('select $1; select $2;')).toHaveLength(2)
  })

  it('keeps a trailing statement with no semicolon', () => {
    expect(splitStatements('select 1').map((statement) => statement.sql)).toEqual(['select 1'])
  })

  it('drops blank and comment-only chunks', () => {
    expect(splitStatements('  ;\n-- nothing\n;')).toEqual([])
    expect(isBlank('-- just a comment\n')).toBe(true)
    expect(isBlank('select 1;')).toBe(false)
  })
})

describe('locateStatement', () => {
  it('maps an error position to the statement containing it', () => {
    const sql = 'select 1;\nselect oops;\nselect 3;'
    const position = sql.indexOf('oops') + 1
    const located = locateStatement(sql, position)
    expect(located.sql).toBe('select oops;')
    expect(located.line).toBe(2)
    expect(located.column).toBe('select '.length + 1)
  })

  it('returns null when there is no usable position', () => {
    expect(locateStatement('select 1;', undefined)).toBeNull()
    expect(locateStatement('select 1;', 0)).toBeNull()
    expect(locateStatement('select 1;', 'nope')).toBeNull()
  })
})
