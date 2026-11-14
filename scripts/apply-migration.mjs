#!/usr/bin/env node
/**
 * Applies one `.sql` file to one database inside a single transaction.
 *
 * There is no Supabase CLI in this project and the database is a self-hosted
 * instance on a VPS, so `supabase db push` is not available. This is the
 * replacement, built on the `pg` 8.23.1 that is already a dependency.
 *
 * Usage:
 *
 *   node scripts/apply-migration.mjs <file.sql>                      # TEST_DATABASE_URL
 *   node scripts/apply-migration.mjs <file.sql> --env TEST_DATABASE_URL
 *   node scripts/apply-migration.mjs <file.sql> --env DATABASE_URL --confirm-production
 *   node scripts/apply-migration.mjs <file.sql> --dry-run            # parses, never connects
 *
 * The target is named by ENV VAR NAME, never by a literal connection string, and
 * the default is `TEST_DATABASE_URL`. Production is reachable only by naming
 * `DATABASE_URL` and adding `--confirm-production`, which is two deliberate acts.
 *
 * Everything runs in one transaction: the whole file is sent as a single
 * multi-statement query between `begin` and `commit`, and any error rolls the
 * transaction back, so a migration is all-or-nothing. On failure the statement
 * the error position falls inside is printed, with its line and column.
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

import pg from 'pg'

import {
  CONNECTION_ENV_VARS,
  parseConnectionString,
  readEnv,
  redactConnectionString,
} from '../tests/fixtures/env.js'
import { locateStatement, splitStatements } from './lib/sql.mjs'

const { Client } = pg

const USAGE = `
Usage: node scripts/apply-migration.mjs <file.sql> [options]

Options:
  --env <NAME>            ${CONNECTION_ENV_VARS.join(' | ')}   (default: TEST_DATABASE_URL)
  --confirm-production    Required when --env DATABASE_URL
  --dry-run               Parse and report, do not connect
  --help                  This text
`.trim()

/**
 * Pure: turns argv into options, or throws a message meant for a human.
 *
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const options = { file: null, envVar: 'TEST_DATABASE_URL', confirmProduction: false, dryRun: false, help: false }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--confirm-production') options.confirmProduction = true
    else if (arg === '--env') {
      options.envVar = argv[i + 1]
      i += 1
    } else if (arg.startsWith('--env=')) options.envVar = arg.slice('--env='.length)
    else if (arg.startsWith('-')) throw new Error(`Unknown option ${arg}.\n\n${USAGE}`)
    else if (options.file === null) options.file = arg
    else throw new Error(`Unexpected extra argument ${arg}.\n\n${USAGE}`)
  }

  if (options.help) return options

  if (!options.file) throw new Error(`A .sql file path is required.\n\n${USAGE}`)

  if (!CONNECTION_ENV_VARS.includes(options.envVar)) {
    throw new Error(
      `--env must be one of ${CONNECTION_ENV_VARS.join(', ')}, got ` +
        `${JSON.stringify(options.envVar)}. A literal connection string is not accepted.`,
    )
  }

  if (options.envVar === 'DATABASE_URL' && !options.confirmProduction && !options.dryRun) {
    throw new Error(
      'DATABASE_URL is the production database. Re-run with --confirm-production if ' +
        'you really mean to migrate production.',
    )
  }

  return options
}

/**
 * Applies the file. Resolves with a report, rejects with the enriched error.
 *
 * @param {{ file: string, envVar: string, dryRun?: boolean }} options
 */
export async function applyMigration({ file, envVar, dryRun = false }) {
  const absolute = path.resolve(file)
  const sql = await readFile(absolute, 'utf8')
  const statements = splitStatements(sql)

  if (dryRun) {
    return {
      file: absolute,
      bytes: sql.length,
      statements: statements.length,
      applied: false,
      target: null,
    }
  }

  const env = readEnv([envVar])
  const connectionString = env[envVar]
  const parsed = parseConnectionString(connectionString)
  const client = new Client({ connectionString })

  await client.connect()
  try {
    await client.query('begin')
    try {
      await client.query(sql)
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => {})
      throw decorate(error, sql)
    }
  } finally {
    await client.end()
  }

  return {
    file: absolute,
    bytes: sql.length,
    statements: statements.length,
    applied: true,
    target: { database: parsed.database, host: parsed.host, port: parsed.port, envVar },
  }
}

function decorate(error, sql) {
  const located = locateStatement(sql, error.position)
  error.failedStatement = located?.sql ?? null
  error.failedAt = located ? { line: located.line, column: located.column } : null
  return error
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
    return
  }

  if (options.help) {
    console.log(USAGE)
    return
  }

  try {
    const report = await applyMigration(options)
    if (!report.applied) {
      console.log(
        `[dry run] ${report.file}: ${report.bytes} bytes, ${report.statements} statement(s). ` +
          'Nothing was connected to.',
      )
      return
    }
    console.log(
      `Applied ${report.file} (${report.statements} statement(s)) to ` +
        `${report.target.database} at ${report.target.host}:${report.target.port} ` +
        `via ${report.target.envVar}. Committed.`,
    )
  } catch (error) {
    console.error('\nMIGRATION FAILED — the transaction was rolled back. Nothing was applied.\n')
    console.error(`  ${error.message}`)
    if (error.code) console.error(`  SQLSTATE: ${error.code}`)
    if (error.detail) console.error(`  DETAIL:   ${error.detail}`)
    if (error.hint) console.error(`  HINT:     ${error.hint}`)
    if (error.where) console.error(`  WHERE:    ${error.where}`)
    if (error.failedAt) {
      console.error(`  AT:       line ${error.failedAt.line}, column ${error.failedAt.column}`)
    }
    if (error.failedStatement) {
      console.error('\n  Failing statement:\n')
      console.error(
        error.failedStatement
          .split('\n')
          .map((line) => `    ${line}`)
          .join('\n'),
      )
    }
    console.error(`\n  Target was ${redactConnectionString(process.env[options.envVar] ?? '')}\n`)
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
