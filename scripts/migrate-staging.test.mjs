import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import {
  StagingMigrationError, prepareMigration, readStagingConfig,
  runStagingMigration, unwrapMigrationSql,
} from './migrate-staging.mjs'

const host = 'ep-demo-synthetic.c-2.eu-central-1.aws.neon.tech'
const environment = { MYLLO_STAGING_DATABASE_URL: `postgresql://test_migration:placeholder@${host}/myllo_staging?sslmode=require&channel_binding=require` }
const config = readStagingConfig(environment)
const reference = await readFile(new URL('../server/schema/reference.sql', import.meta.url), 'utf8')
const migration = prepareMigration(reference)

function fakeClient({ database = 'myllo_staging', alreadyApplied, existingSchema = false, failSql = false, commitCommand = 'COMMIT' } = {}) {
  const queries = []
  let hasLedger = alreadyApplied !== undefined
  let installed = existingSchema || hasLedger
  let sha256 = alreadyApplied
  let transaction

  return {
    queries,
    async query(sql, params) {
      const current = sql.trim()
      queries.push({ sql: current, params })
      if (current.startsWith('BEGIN')) {
        transaction = { hasLedger, installed, sha256 }
      } else if (current === 'ROLLBACK') {
        ({ hasLedger, installed, sha256 } = transaction)
      } else if (current === 'COMMIT') {
        if (commitCommand !== 'COMMIT') ({ hasLedger, installed, sha256 } = transaction)
        return { rows: [], command: commitCommand }
      } else if (current.includes('current_database()')) {
        return { rows: [{ database }] }
      } else if (current.startsWith('SELECT pg_catalog.to_regnamespace')) {
        return { rows: [{ installed, workspace_table: installed, has_ledger: hasLedger }] }
      } else if (current.startsWith('SELECT sha256')) {
        return { rows: sha256 === undefined ? [] : [{ sha256 }] }
      } else if (current.startsWith('CREATE TABLE IF NOT EXISTS myllo_migrations.schema_migration')) {
        hasLedger = true
      } else if (current === migration.sql.trim()) {
        if (failSql) throw new Error('injected SQL failure')
        installed = true
      } else if (current.startsWith('INSERT INTO myllo_migrations.schema_migration')) {
        sha256 = params[1]
      }
      return { rows: [] }
    },
  }
}

function run(client, action = 'apply', candidate = migration) {
  return runStagingMigration(client, { action, config, migration: candidate })
}

test('accetta soltanto un endpoint Neon diretto e il nome di staging atteso', () => {
  assert.equal(config.connection.host, host)
  assert.equal(config.connection.database, 'myllo_staging')
  assert.deepEqual(config.connection.ssl, { rejectUnauthorized: true })
  assert.equal(config.connection.enableChannelBinding, true)
  assert.equal(readStagingConfig({
    MYLLO_STAGING_DATABASE_URL: `postgres://user:example@${host}/myllo_staging_pilot`,
    MYLLO_STAGING_DATABASE_NAME: 'myllo_staging_pilot',
    MYLLO_STAGING_DATABASE_HOST: host,
  }).connection.database, 'myllo_staging_pilot')
  for (const url of [
    undefined,
    environment.MYLLO_STAGING_DATABASE_URL.replace('ep-demo-synthetic.', 'ep-demo-synthetic-pooler.'),
    environment.MYLLO_STAGING_DATABASE_URL.replace('eu-central-1.aws.neon.tech', 'neon.tech.example.com'),
    environment.MYLLO_STAGING_DATABASE_URL.replace('myllo_staging', 'neondb'),
    environment.MYLLO_STAGING_DATABASE_URL.replace('sslmode=require', 'sslmode=disable'),
    environment.MYLLO_STAGING_DATABASE_URL + '&host=other.example.com',
    environment.MYLLO_STAGING_DATABASE_URL + '&sslmode=require',
    environment.MYLLO_STAGING_DATABASE_URL.replace(host, `${host}:6543`),
  ]) assert.throws(() => readStagingConfig({ MYLLO_STAGING_DATABASE_URL: url }), StagingMigrationError)
  assert.throws(() => readStagingConfig({ ...environment, MYLLO_STAGING_DATABASE_HOST: 'ep-other.eu-west-1.aws.neon.tech' }), StagingMigrationError)
})

test('estrae solo il corpo del wrapper e conserva commenti e blocchi DO', () => {
  assert.equal(migration.checksum, createHash('sha256').update(reference).digest('hex'))
  assert.match(migration.sql, /CREATE SCHEMA myllo_v1;/)
  assert.match(migration.sql, /DO \$\$\nDECLARE/)
  assert.doesNotMatch(migration.sql, /^\s*BEGIN;/u)
  assert.doesNotMatch(migration.sql, /COMMIT;\s*$/u)
  const quoted = "BEGIN; /* comment ; /* nested */ */ SELECT 'COMMIT;', \"rollback\", $$COMMIT;$$; -- tail\n COMMIT;"
  assert.match(unwrapMigrationSql(quoted), /SELECT 'COMMIT;'/)
  for (const sql of [
    'BEGIN; SELECT 1; COMMIT; SELECT 2;',
    'BEGIN; SELECT 1; COMMIT; BEGIN; SELECT 2; COMMIT;',
    'BEGIN; SELECT 1; ROLLBACK; COMMIT;',
    'BEGIN; SELECT 1; END; COMMIT;',
    'BEGIN; SELECT 1; /* where? */ PREPARE TRANSACTION \'x\'; COMMIT;',
    'BEGIN; SET LOCAL standard_conforming_strings = off; SELECT 1; COMMIT;',
    'BEGIN READ ONLY; SELECT 1; COMMIT;',
    'BEGIN; SELECT $tag$not closed; COMMIT;',
    'BEGIN; SELECT 1; COMMIT',
  ]) assert.throws(() => unwrapMigrationSql(sql), StagingMigrationError)
})

test('controlla la migrazione in sola lettura e lascia invariato il registro', async () => {
  const client = fakeClient()
  assert.deepEqual(await run(client, 'check'), { status: 'pending', changed: false })
  const commands = client.queries.map(item => item.sql)
  assert.equal(commands[0], 'BEGIN READ ONLY')
  assert.match(commands[4], /current_database/)
  assert.match(commands[5], /pg_advisory_xact_lock_shared/)
  assert.ok(commands.every(sql => !/^(CREATE|INSERT|UPDATE|DELETE)/i.test(sql)))
  assert.equal(commands.at(-1), 'COMMIT')
})

test('applica una sola volta con lock, checksum e dati nello stesso commit', async () => {
  const client = fakeClient()
  assert.deepEqual(await run(client), { status: 'applied', changed: true })
  assert.deepEqual(await run(client), { status: 'applied', changed: false })
  assert.deepEqual(await run(client, 'check'), { status: 'applied', changed: false })
  const writes = client.queries.filter(item => item.sql === migration.sql.trim())
  assert.equal(writes.length, 1)
  const firstLock = client.queries.findIndex(item => item.sql.includes('pg_advisory_xact_lock('))
  const firstDdl = client.queries.findIndex(item => item.sql.startsWith('CREATE '))
  assert.ok(firstLock >= 0 && firstLock < firstDdl)
  const inserted = client.queries.find(item => item.sql.startsWith('INSERT INTO'))
  assert.deepEqual(inserted.params, [migration.id, migration.checksum])
})

test('rifiuta il database sbagliato, un checksum mutato e uno schema senza ricevuta', async () => {
  for (const options of [{ database: 'production' }, { alreadyApplied: 'a'.repeat(64) }, { existingSchema: true }]) {
    const client = fakeClient(options)
    await assert.rejects(run(client), StagingMigrationError)
    assert.ok(client.queries.every(item => !/^(CREATE|INSERT|UPDATE|DELETE)/i.test(item.sql)))
    assert.equal(client.queries.at(-1).sql, 'ROLLBACK')
  }
})

test('annulla il registro in caso di errore SQL o commit non confermato', async () => {
  const failing = fakeClient({ failSql: true })
  await assert.rejects(run(failing), /injected SQL failure/)
  assert.equal(failing.queries.at(-1).sql, 'ROLLBACK')
  assert.deepEqual(await run(failing, 'check'), { status: 'pending', changed: false })

  const aborted = fakeClient({ commitCommand: 'ROLLBACK' })
  await assert.rejects(run(aborted), /non ha confermato il commit/)
})

test('l’errore CLI non stampa URL o credenziale e richiede un’opzione esplicita', () => {
  const path = new URL('./migrate-staging.mjs', import.meta.url)
  for (const [argumentsList, env] of [
    [['--check'], { MYLLO_STAGING_DATABASE_URL: 'https://secret-user:secret-password@example.com/' }],
    [[], environment],
    [['--apply', '--check'], environment],
  ]) {
    const result = spawnSync(process.execPath, [path.pathname, ...argumentsList], { env, encoding: 'utf8' })
    assert.equal(result.status, 1)
    assert.doesNotMatch(result.stderr, /secret-user|secret-password|placeholder|postgresql:\/\//)
  }
})
