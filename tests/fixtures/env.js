/**
 * Environment loading and connection-string parsing for the database fixtures.
 *
 * Everything in this file is either pure or touches only `process.env` and the
 * project `.env` file. Nothing here opens a network or database connection, so
 * it is safe to import from the `unit` project.
 *
 * Why a hand-rolled loader instead of `dotenv`: Node 22 ships
 * `process.loadEnvFile()`, the project pins dependencies exactly and the task
 * brief asks for no new ones.
 */

import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Repository root, resolved from this file so the cwd does not matter. */
export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/** The six variables the database suite reads. Documented in one place only. */
export const REQUIRED_ENV_VARS = Object.freeze([
  'VITE_SUPABASE_URL',
  'VITE_SUPABASE_ANON_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'DATABASE_URL',
  'TEST_DATABASE_URL',
  'ALLOW_DESTRUCTIVE_DB_TESTS',
])

/** The only env var names a script may be pointed at. */
export const CONNECTION_ENV_VARS = Object.freeze(['DATABASE_URL', 'TEST_DATABASE_URL'])

/** Thrown when the environment is not usable. Carries a `code` for tests. */
export class EnvError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'EnvError'
    this.code = code
  }
}

const ENV_FILE_HELP = [
  'The database fixtures need a `.env` file at the repository root. It is git-ignored',
  'and must never be committed. Create it with these six variables:',
  '',
  '  VITE_SUPABASE_URL=https://<your-supabase-host>',
  '  VITE_SUPABASE_ANON_KEY=<production anon key>',
  '  SUPABASE_SERVICE_ROLE_KEY=<production service-role key, server side only>',
  '  DATABASE_URL=postgresql://<user>:<password>@<host>:<port>/postgres',
  '  TEST_DATABASE_URL=postgresql://<user>:<password>@<host>:<port>/jeevon_test',
  '  ALLOW_DESTRUCTIVE_DB_TESTS=yes',
  '',
  'DATABASE_URL and TEST_DATABASE_URL point at the same server and must differ in',
  'the database name: the destructive fixtures refuse to run against `postgres`.',
].join('\n')

let envFileLoaded = false

/**
 * Loads the project `.env` into `process.env`, once per process.
 *
 * Values already present in `process.env` win, so CI can inject them without a
 * file. Absence of the file is reported as an actionable message rather than an
 * ENOENT stack.
 *
 * @param {{ envPath?: string, force?: boolean }} [options]
 * @returns {string} the path that was loaded
 */
export function loadProjectEnv({ envPath, force = false } = {}) {
  const file = envPath ?? path.join(PROJECT_ROOT, '.env')

  if (envFileLoaded && !force && !envPath) return file

  if (!existsSync(file)) {
    throw new EnvError('ENV_FILE_MISSING', `${file} was not found.\n\n${ENV_FILE_HELP}`)
  }

  try {
    process.loadEnvFile(file)
  } catch (cause) {
    throw new EnvError('ENV_FILE_UNREADABLE', `${file} could not be read: ${cause.message}`)
  }

  if (!envPath) envFileLoaded = true
  return file
}

/**
 * Pure: reports which of `names` are missing or blank in `source`.
 *
 * @param {string[]} names
 * @param {Record<string, string | undefined>} source
 * @returns {string[]}
 */
export function missingEnvVars(names, source) {
  return names.filter((name) => {
    const value = source?.[name]
    return typeof value !== 'string' || value.trim() === ''
  })
}

/**
 * Loads `.env` if needed and returns the named variables, trimmed.
 *
 * @param {string[]} names
 * @param {{ envPath?: string }} [options]
 * @returns {Record<string, string>}
 */
export function readEnv(names, { envPath } = {}) {
  // Already-set variables win, so CI can inject them with no file on disk. The
  // file is only required when something is actually missing, which is also why
  // the missing-file message lists the variables rather than just the path.
  if (missingEnvVars(names, process.env).length === 0) {
    return Object.fromEntries(names.map((name) => [name, process.env[name].trim()]))
  }

  const file = loadProjectEnv({ envPath })
  const missing = missingEnvVars(names, process.env)

  if (missing.length > 0) {
    throw new EnvError(
      'ENV_VARS_MISSING',
      `${file} is present but these variables are missing or empty: ${missing.join(', ')}.\n\n${ENV_FILE_HELP}`,
    )
  }

  return Object.fromEntries(names.map((name) => [name, process.env[name].trim()]))
}

/** Thrown when a connection string cannot be understood. */
export class ConnectionStringError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ConnectionStringError'
    this.code = 'CONNECTION_STRING_INVALID'
  }
}

const POSTGRES_SCHEMES = Object.freeze(['postgres:', 'postgresql:'])
const DEFAULT_POSTGRES_PORT = 5432

/**
 * Pure: parses a Postgres connection URI into its parts.
 *
 * The database name is what the destructive guard keys on, so parsing is strict:
 * anything it cannot understand throws rather than silently yielding `null` and
 * letting a guard pass on a `undefined !== 'postgres'` comparison.
 *
 * @param {string} connectionString
 * @returns {{ scheme: string, user: string | null, hasPassword: boolean, host: string,
 *   port: number, database: string | null, params: Record<string, string>, identity: string }}
 */
export function parseConnectionString(connectionString) {
  if (typeof connectionString !== 'string' || connectionString.trim() === '') {
    throw new ConnectionStringError('A connection string is required, got an empty value.')
  }

  const raw = connectionString.trim()
  let url

  try {
    url = new URL(raw)
  } catch {
    throw new ConnectionStringError(
      'Could not parse the connection string. Expected the form ' +
        'postgresql://user:password@host:port/database. If the password contains ' +
        '@ : / ? # or %, percent-encode it.',
    )
  }

  if (!POSTGRES_SCHEMES.includes(url.protocol)) {
    throw new ConnectionStringError(
      `Unsupported scheme "${url.protocol}". Expected postgres:// or postgresql://.`,
    )
  }

  if (url.hostname === '') {
    throw new ConnectionStringError('The connection string has no host.')
  }

  const pathname = decodeURIComponent(url.pathname).replace(/^\//, '')
  const database = pathname === '' ? null : pathname
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const port = url.port === '' ? DEFAULT_POSTGRES_PORT : Number(url.port)

  return {
    scheme: url.protocol.replace(':', ''),
    user: url.username === '' ? null : decodeURIComponent(url.username),
    hasPassword: url.password !== '',
    host,
    port,
    database,
    params: Object.fromEntries(url.searchParams.entries()),
    // Host, port and database only: the pair of values the guard compares so a
    // differently-spelled URL for the same physical database is still caught.
    identity: `${host.toLowerCase()}:${port}/${database ?? ''}`,
  }
}

/**
 * Pure: a connection string with the password replaced, safe to print.
 *
 * @param {string} connectionString
 * @returns {string}
 */
export function redactConnectionString(connectionString) {
  if (typeof connectionString !== 'string' || connectionString.trim() === '') return '(empty)'
  try {
    const url = new URL(connectionString.trim())
    if (url.password !== '') url.password = '***'
    return url.toString()
  } catch {
    return '(unparseable connection string)'
  }
}
