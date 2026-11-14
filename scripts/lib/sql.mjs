/**
 * SQL text utilities for the migration runner.
 *
 * The migration file is applied as ONE multi-statement query inside ONE
 * transaction, so nothing here decides what gets executed. The splitter exists
 * for error reporting only: Postgres returns a character `position` on failure,
 * and the useful thing to print is the statement that position falls inside.
 *
 * It therefore has to understand dollar-quoted function bodies, because the
 * Phase 1 migration is mostly `$$ ... $$` blocks full of semicolons, and a naive
 * split on `;` would attribute the error to the wrong place.
 *
 * Pure module: no I/O.
 */

const DOLLAR_TAG = /^\$([A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*)?\$/

/**
 * Splits SQL into statements, aware of quotes, comments and dollar quoting.
 *
 * @param {string} sql
 * @returns {{ sql: string, start: number, end: number, index: number }[]}
 *   `start`/`end` are 0-based offsets into the input; blank and comment-only
 *   chunks are dropped.
 */
export function splitStatements(sql) {
  if (typeof sql !== 'string') throw new TypeError('splitStatements expects a string.')

  const statements = []
  let start = 0
  let i = 0

  const push = (end) => {
    const chunk = sql.slice(start, end)
    if (!isBlank(chunk)) {
      statements.push({ sql: chunk.trim(), start, end, index: statements.length })
    }
    start = end
  }

  while (i < sql.length) {
    const char = sql[i]

    // Line comment.
    if (char === '-' && sql[i + 1] === '-') {
      const newline = sql.indexOf('\n', i)
      i = newline === -1 ? sql.length : newline + 1
      continue
    }

    // Block comment, which nests in Postgres.
    if (char === '/' && sql[i + 1] === '*') {
      let depth = 1
      i += 2
      while (i < sql.length && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1
          i += 2
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1
          i += 2
        } else {
          i += 1
        }
      }
      continue
    }

    // String literal. `E'...'` honours backslash escapes; a plain literal only
    // ends a quote by doubling it.
    if (char === "'") {
      const escaped = /[Ee]$/.test(sql.slice(Math.max(0, i - 1), i))
      i += 1
      while (i < sql.length) {
        if (escaped && sql[i] === '\\') {
          i += 2
          continue
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2
            continue
          }
          i += 1
          break
        }
        i += 1
      }
      continue
    }

    // Quoted identifier.
    if (char === '"') {
      i += 1
      while (i < sql.length) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2
            continue
          }
          i += 1
          break
        }
        i += 1
      }
      continue
    }

    // Dollar quoting: `$$ ... $$` or `$tag$ ... $tag$`.
    if (char === '$') {
      const match = DOLLAR_TAG.exec(sql.slice(i))
      if (match) {
        const tag = match[0]
        const close = sql.indexOf(tag, i + tag.length)
        i = close === -1 ? sql.length : close + tag.length
        continue
      }
      i += 1
      continue
    }

    if (char === ';') {
      push(i + 1)
      i += 1
      continue
    }

    i += 1
  }

  push(sql.length)
  return statements
}

/**
 * Finds the statement a 1-based Postgres error `position` falls inside.
 *
 * @param {string} sql
 * @param {number | string | undefined | null} position
 * @returns {{ sql: string, start: number, end: number, index: number,
 *   line: number, column: number } | null}
 */
export function locateStatement(sql, position) {
  const offset = Number(position)
  if (!Number.isFinite(offset) || offset < 1) return null

  const zeroBased = Math.min(offset - 1, Math.max(0, sql.length - 1))
  const statement = splitStatements(sql).find(
    (candidate) => zeroBased >= candidate.start && zeroBased < candidate.end,
  )
  if (!statement) return null

  const before = sql.slice(0, zeroBased)
  const line = before.split('\n').length
  const column = zeroBased - (before.lastIndexOf('\n') + 1) + 1

  return { ...statement, line, column }
}

/**
 * Pure: true when a chunk carries no executable SQL.
 *
 * @param {string} chunk
 * @returns {boolean}
 */
export function isBlank(chunk) {
  const withoutComments = chunk
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/[;\s]/g, '')
  return withoutComments === ''
}
