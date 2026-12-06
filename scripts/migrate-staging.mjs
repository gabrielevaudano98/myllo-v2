import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const migrationPath = new URL('../server/schema/reference.sql', import.meta.url)
const migrationId = '001-myllo-v1-reference'
const ledger = 'myllo_migrations.schema_migration'
const lockKey = [1_298_604_367, 1_397_142_855]
const stagingName = /^myllo_staging(?:_[a-z0-9_]+)?$/
const neonHost = /^ep-[a-z0-9-]+(?:\.[a-z0-9-]+)+\.neon\.tech$/

export class StagingMigrationError extends Error {}

function rejectConfig() {
  return new StagingMigrationError('Configura un URL Neon diretto per il database Myllo di staging.')
}

export function readStagingConfig(env) {
  const expectedDatabase = env.MYLLO_STAGING_DATABASE_NAME ?? 'myllo_staging'
  if (expectedDatabase.length > 63 || !stagingName.test(expectedDatabase)) throw rejectConfig()

  try {
    const url = new URL(env.MYLLO_STAGING_DATABASE_URL)
    const endpoint = url.hostname.split('.')[0]
    const database = decodeURIComponent(url.pathname.slice(1))
    const user = decodeURIComponent(url.username)
    const password = decodeURIComponent(url.password)
    if (!['postgres:', 'postgresql:'].includes(url.protocol)
      || !neonHost.test(url.hostname) || endpoint.endsWith('-pooler')
      || (url.port && url.port !== '5432') || !!url.hash
      || database !== expectedDatabase || !user || !password
      || /[\u0000-\u001f]/u.test(user) || /[\u0000-\u001f]/u.test(password)
      || (env.MYLLO_STAGING_DATABASE_HOST !== undefined && url.hostname !== env.MYLLO_STAGING_DATABASE_HOST)) {
      throw rejectConfig()
    }

    const seen = new Set()
    for (const [key, value] of url.searchParams) {
      if (seen.has(key)
        || (key !== 'sslmode' && key !== 'channel_binding')
        || (key === 'sslmode' && value !== 'require' && value !== 'verify-full')
        || (key === 'channel_binding' && value !== 'require')) throw rejectConfig()
      seen.add(key)
    }

    return {
      expectedDatabase,
      connection: {
        host: url.hostname, port: 5432, database, user, password,
        ssl: { rejectUnauthorized: true },
        enableChannelBinding: true,
        connectionTimeoutMillis: 10_000,
        application_name: 'myllo-staging-migration',
      },
    }
  } catch {
    // A URL parser error can contain the connection string.
    throw rejectConfig()
  }
}

function invalidSql() {
  return new StagingMigrationError('Il file SQL deve contenere un unico wrapper BEGIN; … COMMIT; esplicito.')
}

// Find transaction-level statements without interpreting SQL inside comments,
// strings or dollar-quoted function bodies.
function scanStatements(sql) {
  const statements = []
  let start = 0
  let index = 0
  let tokens = []
  while (index < sql.length) {
    const char = sql[index]
    const pair = sql.slice(index, index + 2)
    if (/\s/u.test(char)) { index++; continue }
    if (pair === '--') {
      while (index < sql.length && sql[index] !== '\n' && sql[index] !== '\r') index++
      continue
    }
    if (pair === '/*') {
      let depth = 1
      index += 2
      while (depth && index < sql.length) {
        const delimiter = sql.slice(index, index + 2)
        if (delimiter === '/*') { depth++; index += 2 }
        else if (delimiter === '*/') { depth--; index += 2 }
        else index++
      }
      if (depth) throw invalidSql()
      continue
    }
    if (char === ';') {
      statements.push({ start, end: ++index, tokens })
      start = index
      tokens = []
      continue
    }

    const escapeString = /^[eE]'$/.test(pair)
    if (escapeString || char === "'" || char === '"') {
      if (escapeString) index++
      const quote = sql[index++]
      let closed = false
      while (index < sql.length) {
        const next = sql[index++]
        if (next === '\\' && escapeString) index++
        else if (next === quote) {
          if (sql[index] === quote) index++
          else { closed = true; break }
        }
      }
      if (!closed) throw invalidSql()
      tokens.push('[quoted]')
      continue
    }
    if (char === '$') {
      const delimiter = /^\$(?:[a-zA-Z_][a-zA-Z0-9_]*)?\$/.exec(sql.slice(index))?.[0]
      if (delimiter) {
        const closingIndex = sql.indexOf(delimiter, index + delimiter.length)
        if (closingIndex < 0) throw invalidSql()
        index = closingIndex + delimiter.length
        tokens.push('[dollar-quoted]')
        continue
      }
    }

    const word = /^[a-zA-Z_][a-zA-Z0-9_$]*/.exec(sql.slice(index))?.[0]
    tokens.push(word ? word.toLowerCase() : char)
    index += word?.length ?? 1
  }
  if (tokens.length) throw invalidSql()
  return statements
}

export function unwrapMigrationSql(sql) {
  if (typeof sql !== 'string' || sql.includes('\u0000')) throw invalidSql()
  const statements = scanStatements(sql)
  const first = statements[0]
  const last = statements.at(-1)
  if (statements.length < 3 || first.tokens.join(' ') !== 'begin' || last.tokens.join(' ') !== 'commit') {
    throw invalidSql()
  }
  const forbidden = new Set(['abort', 'begin', 'commit', 'end', 'release', 'rollback', 'savepoint', 'start'])
  for (const { tokens: [verb, argument, setting] } of statements.slice(1, -1)) {
    if (forbidden.has(verb)
      || (verb === 'prepare' && argument === 'transaction')
      || (verb === 'set' && (argument === 'transaction' || argument === 'session'
        || argument === 'standard_conforming_strings'
        || (argument === 'local' && setting === 'standard_conforming_strings')))) throw invalidSql()
  }
  return sql.slice(first.end, last.start)
}

export function prepareMigration(source) {
  return {
    id: migrationId,
    sql: unwrapMigrationSql(source),
    checksum: createHash('sha256').update(source, 'utf8').digest('hex'),
  }
}

async function schemaStatus(client) {
  const { rows: [status] } = await client.query(`
    SELECT pg_catalog.to_regnamespace('myllo_v1') IS NOT NULL AS installed,
           pg_catalog.to_regclass('myllo_v1.workspace') IS NOT NULL AS workspace_table,
           pg_catalog.to_regclass('${ledger}') IS NOT NULL AS has_ledger
  `)
  return status
}

async function checkedCommit(client) {
  const result = await client.query('COMMIT')
  if (result.command !== 'COMMIT') throw new StagingMigrationError('PostgreSQL non ha confermato il commit.')
}

// The caller owns the connection. Network and SQL errors are preserved for the
// caller; the CLI sanitizes them before reporting.
export async function runStagingMigration(client, { action, config, migration }) {
  if (action !== 'apply' && action !== 'check') {
    throw new StagingMigrationError('Usa esattamente una delle opzioni: --check oppure --apply.')
  }

  await client.query(action === 'check' ? 'BEGIN READ ONLY' : 'BEGIN')
  try {
    await client.query("SET LOCAL lock_timeout = '10s'")
    await client.query("SET LOCAL statement_timeout = '60s'")
    await client.query('SET LOCAL standard_conforming_strings = on')
    const identity = await client.query('SELECT pg_catalog.current_database() AS database')
    if (identity.rows[0]?.database !== config.expectedDatabase) {
      throw new StagingMigrationError('Il database effettivo non coincide con il database di staging previsto.')
    }

    const lock = action === 'check' ? 'pg_advisory_xact_lock_shared' : 'pg_advisory_xact_lock'
    await client.query(`SELECT pg_catalog.${lock}($1::integer, $2::integer)`, lockKey)
    const status = await schemaStatus(client)

    const applied = status.has_ledger
      ? (await client.query(`SELECT sha256 FROM ${ledger} WHERE migration_id = $1`, [migration.id])).rows[0]
      : undefined
    if (applied) {
      if (applied.sha256 !== migration.checksum) {
        throw new StagingMigrationError('La migrazione è già registrata con un checksum diverso.')
      }
      if (!status.installed || !status.workspace_table) {
        throw new StagingMigrationError('Lo schema registrato nella migrazione non è presente per intero.')
      }
      await checkedCommit(client)
      return { status: 'applied', changed: false }
    }
    if (status.installed) {
      throw new StagingMigrationError('Lo schema Myllo esiste già senza la ricevuta della migrazione.')
    }
    if (action === 'check') {
      await checkedCommit(client)
      return { status: 'pending', changed: false }
    }

    await client.query('CREATE SCHEMA IF NOT EXISTS myllo_migrations')
    await client.query(`
      CREATE TABLE IF NOT EXISTS ${ledger} (
        migration_id text PRIMARY KEY,
        sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
        applied_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp()
      )
    `)
    await client.query(migration.sql)
    const installed = await schemaStatus(client)
    if (!installed.installed || !installed.workspace_table || !installed.has_ledger) {
      throw new StagingMigrationError('La migrazione non ha prodotto lo schema e il registro previsti.')
    }
    await client.query(`INSERT INTO ${ledger} (migration_id, sha256) VALUES ($1, $2)`, [migration.id, migration.checksum])
    await checkedCommit(client)
    return { status: 'applied', changed: true }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  }
}

async function main(args) {
  if (args.length !== 1 || (args[0] !== '--check' && args[0] !== '--apply')) {
    throw new StagingMigrationError('Usa esattamente una delle opzioni: --check oppure --apply.')
  }
  const config = readStagingConfig(process.env)
  const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(migrationPath))
  const migration = prepareMigration(source)
  const { Client } = await import('pg')
  const client = new Client(config.connection)
  try {
    await client.connect()
    const result = await runStagingMigration(client, { action: args[0].slice(2), config, migration })
    if (result.changed) console.log('Migrazione applicata al database di staging.')
    else if (result.status === 'applied') console.log('Migrazione già applicata. Checksum verificato.')
    else console.log('Migrazione pronta da applicare.')
  } finally {
    await client.end().catch(() => undefined)
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof StagingMigrationError
      ? error.message
      : 'Operazione PostgreSQL non riuscita. Controlla rete, credenziale e permessi dello staging.')
    process.exitCode = 1
  }
}
