import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import {
  StagingMigrationError, prepareMigration, readStagingConfig,
  runStagingMigration, unwrapMigrationSql,
} from './migrate-staging.mjs'

const host = 'ep-demo-synthetic.c-2.eu-central-1.aws.neon.tech'
const environment = { MYLLO_STAGING_DATABASE_URL: `postgresql://test_migration:placeholder@${host}/myllo_staging?sslmode=require&channel_binding=require` }
const config = readStagingConfig(environment)
const reference = await readFile(new URL('../server/schema/reference.sql', import.meta.url), 'utf8')
const pdfSchema = await readFile(new URL('../server/schema/002-pdf-attestation.sql', import.meta.url), 'utf8')
const migrations = [prepareMigration(reference), prepareMigration(pdfSchema, '002-pdf-attestation')]
const [referenceMigration, pdfMigration] = migrations
const receipt = ({ id, checksum }) => ({ migration_id: id, sha256: checksum })

function fakeClient({ database = 'myllo_staging', applied = [], overrides = {}, failSql, commitCommand = 'COMMIT' } = {}) {
  const queries = []
  const hasReference = applied.some(item => item.migration_id === referenceMigration.id)
  const hasPdf = applied.some(item => item.migration_id === pdfMigration.id)
  let state = {
    receipts: [...applied],
    status: {
      schema_present: hasReference,
      reference_tables: hasReference ? 2 : 0,
      ledger_present: applied.length > 0,
      has_ledger: applied.length > 0,
      pdf_functions: hasPdf ? 2 : 0,
      pdf_ready_functions: hasPdf ? 2 : 0,
      ...overrides,
    },
  }
  let transaction

  return {
    queries,
    async query(sql, params) {
      const current = sql.trim()
      queries.push({ sql: current, params })
      if (current.startsWith('BEGIN')) {
        transaction = structuredClone(state)
      } else if (current === 'ROLLBACK') {
        state = transaction
      } else if (current === 'COMMIT') {
        if (commitCommand !== 'COMMIT') state = transaction
        return { rows: [], command: commitCommand }
      } else if (current.includes('current_database()')) {
        return { rows: [{ database }] }
      } else if (current.startsWith('SELECT pg_catalog.to_regnamespace')) {
        return { rows: [{ ...state.status }] }
      } else if (current.startsWith('SELECT migration_id, sha256')) {
        return { rows: [...state.receipts].sort((a, b) => a.migration_id.localeCompare(b.migration_id)) }
      } else if (current.startsWith('CREATE TABLE myllo_migrations.schema_migration')) {
        Object.assign(state.status, { ledger_present: true, has_ledger: true })
      } else if (current === referenceMigration.sql.trim()) {
        if (failSql === referenceMigration.id) throw new Error('injected SQL failure')
        Object.assign(state.status, { schema_present: true, reference_tables: 2 })
      } else if (current === pdfMigration.sql.trim()) {
        if (failSql === pdfMigration.id) throw new Error('injected SQL failure')
        Object.assign(state.status, { pdf_functions: 2, pdf_ready_functions: 2 })
      } else if (current.startsWith('INSERT INTO myllo_migrations.schema_migration')) {
        state.receipts.push({ migration_id: params[0], sha256: params[1] })
      }
      return { rows: [] }
    },
  }
}

function run(client, action = 'apply', plan = migrations) {
  return runStagingMigration(client, { action, config, migrations: plan })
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
  assert.equal(referenceMigration.checksum, '7ce3cc57fa964b34775c72257356dfe69ae2807c1491e634195f65e25e4179aa')
  assert.equal(pdfMigration.checksum, createHash('sha256').update(pdfSchema).digest('hex'))
  assert.match(referenceMigration.sql, /CREATE SCHEMA myllo_v1;/)
  assert.match(referenceMigration.sql, /DO \$\$\nDECLARE/)
  for (const migration of migrations) {
    assert.doesNotMatch(migration.sql, /^\s*BEGIN;/u)
    assert.doesNotMatch(migration.sql, /COMMIT;\s*$/u)
  }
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
  const identity = commands.findIndex(sql => /current_database/.test(sql))
  const lock = commands.findIndex(sql => /pg_advisory_xact_lock_shared/.test(sql))
  assert.ok(identity > 0 && lock > identity)
  assert.ok(commands.every(sql => !/^(CREATE|INSERT|UPDATE|DELETE)/i.test(sql)))
  assert.equal(commands.at(-1), 'COMMIT')
})

test('applica entrambe le migrazioni una sola volta, in ordine e nella stessa transazione', async () => {
  const client = fakeClient()
  assert.deepEqual(await run(client), { status: 'applied', changed: true })
  assert.deepEqual(await run(client), { status: 'applied', changed: false })
  assert.deepEqual(await run(client, 'check'), { status: 'applied', changed: false })
  const writes = client.queries.filter(item => migrations.some(migration => item.sql === migration.sql.trim()))
  assert.deepEqual(writes.map(item => item.sql), migrations.map(migration => migration.sql.trim()))
  const firstLock = client.queries.findIndex(item => item.sql.includes('pg_advisory_xact_lock('))
  const firstDdl = client.queries.findIndex(item => item.sql.startsWith('CREATE '))
  assert.ok(firstLock >= 0 && firstLock < firstDdl)
  const inserted = client.queries.filter(item => item.sql.startsWith('INSERT INTO'))
  assert.deepEqual(inserted.map(item => item.params), migrations.map(migration => [migration.id, migration.checksum]))
  assert.equal(client.queries.slice(0, client.queries.findIndex(item => item.sql === 'COMMIT')).filter(item => item.sql === 'BEGIN').length, 1)
})

test('applica la sola 002 quando la ricevuta e lo schema 001 sono validi', async () => {
  const client = fakeClient({ applied: [receipt(referenceMigration)] })
  assert.deepEqual(await run(client, 'check'), { status: 'pending', changed: false })
  assert.deepEqual(await run(client), { status: 'applied', changed: true })
  assert.ok(!client.queries.some(item => item.sql === referenceMigration.sql.trim()))
  assert.ok(client.queries.some(item => item.sql === pdfMigration.sql.trim()))
  const inserted = client.queries.filter(item => item.sql.startsWith('INSERT INTO'))
  assert.deepEqual(inserted.map(item => item.params), [[pdfMigration.id, pdfMigration.checksum]])
})

test('rifiuta mutazioni dei checksum, buchi, migrazioni sconosciute e divergenze del catalogo', async () => {
  const first = receipt(referenceMigration)
  const second = receipt(pdfMigration)
  for (const options of [
    { database: 'production' },
    { applied: [{ ...first, sha256: 'a'.repeat(64) }] },
    { applied: [first, { ...second, sha256: 'a'.repeat(64) }] },
    { applied: [first, second, { migration_id: '003-future', sha256: 'a'.repeat(64) }] },
    { applied: [second] },
    { applied: [first], overrides: { reference_tables: 1 } },
    { applied: [first], overrides: { pdf_functions: 1 } },
    { applied: [first, second], overrides: { pdf_ready_functions: 1 } },
    { overrides: { schema_present: true } },
    { overrides: { ledger_present: true } },
  ]) {
    const client = fakeClient(options)
    await assert.rejects(run(client), StagingMigrationError)
    assert.ok(client.queries.every(item => !/^(CREATE|INSERT|UPDATE|DELETE)/i.test(item.sql)))
    assert.equal(client.queries.at(-1).sql, 'ROLLBACK')
  }
})

test('rifiuta un piano incompleto o invertito prima di aprire la transazione', async () => {
  const client = fakeClient()
  for (const plan of [[], [referenceMigration], [...migrations].reverse()]) {
    await assert.rejects(run(client, 'apply', plan), /piano delle migrazioni/)
  }
  assert.equal(client.queries.length, 0)
})

test('annulla la 001 appena scritta se la 002 fallisce e preserva una 001 già confermata', async () => {
  const failing = fakeClient({ failSql: pdfMigration.id })
  await assert.rejects(run(failing), /injected SQL failure/)
  assert.ok(failing.queries.some(item => item.params?.[0] === referenceMigration.id && item.sql.startsWith('INSERT INTO')))
  assert.equal(failing.queries.at(-1).sql, 'ROLLBACK')
  assert.deepEqual(await run(failing, 'check'), { status: 'pending', changed: false })
  assert.deepEqual(failing.queries.filter(item => item.sql.startsWith('SELECT migration_id')).length, 0)

  const legacy = fakeClient({ applied: [receipt(referenceMigration)], failSql: pdfMigration.id })
  await assert.rejects(run(legacy), /injected SQL failure/)
  assert.deepEqual(await run(legacy, 'check'), { status: 'pending', changed: false })
  assert.ok(!legacy.queries.some(item => item.sql === referenceMigration.sql.trim()))
})

test('rifiuta un commit non confermato', async () => {
  const aborted = fakeClient({ commitCommand: 'ROLLBACK' })
  await assert.rejects(run(aborted), /non ha confermato il commit/)
})

test('applica i file reali in un PostgreSQL incorporato e rileva un permesso cambiato', async () => {
  const db = await PGlite.create()
  try {
    const { rows: [{ database }] } = await db.query('SELECT pg_catalog.current_database() AS database')
    const client = {
      async query(sql, params) {
        if (params || /^\s*SELECT\b/iu.test(sql)) return db.query(sql, params)
        await db.exec(sql)
        return { rows: [], command: sql === 'COMMIT' ? 'COMMIT' : undefined }
      },
    }
    const execute = action => runStagingMigration(client, { action, config: { expectedDatabase: database }, migrations })
    assert.deepEqual(await execute('check'), { status: 'pending', changed: false })
    assert.deepEqual(await execute('apply'), { status: 'applied', changed: true })
    assert.deepEqual(await execute('apply'), { status: 'applied', changed: false })
    assert.deepEqual((await db.query('SELECT migration_id, sha256 FROM myllo_migrations.schema_migration ORDER BY migration_id')).rows,
      migrations.map(receipt))
    await db.exec('CREATE ROLE myllo_unrelated_fixture NOLOGIN')
    for (const role of ['PUBLIC', 'myllo_unrelated_fixture']) {
      await db.exec(`GRANT EXECUTE ON FUNCTION myllo_v1.record_pdf_attestation(jsonb) TO ${role}`)
      await assert.rejects(execute('check'), /funzioni o i permessi/)
      await db.exec(`REVOKE EXECUTE ON FUNCTION myllo_v1.record_pdf_attestation(jsonb) FROM ${role}`)
    }
    for (const grant of [
      'SELECT (recovery_epoch) ON myllo_v1.workspace',
      'INSERT (workspace_id) ON myllo_v1.publication_attestation',
      'UPDATE (verified_at) ON myllo_v1.publication_attestation',
      'DELETE ON myllo_v1.artifact',
    ]) {
      await db.exec(`GRANT ${grant} TO myllo_pdf_verifier`)
      await assert.rejects(execute('check'), /funzioni o i permessi/)
      await db.exec(`REVOKE ${grant} FROM myllo_pdf_verifier`)
    }
    await db.exec('REVOKE USAGE ON SCHEMA myllo_v1 FROM myllo_pdf_verifier')
    await assert.rejects(execute('check'), /funzioni o i permessi/)
    await db.exec('GRANT USAGE ON SCHEMA myllo_v1 TO myllo_pdf_verifier')
    assert.deepEqual(await execute('check'), { status: 'applied', changed: false })
  } finally { await db.close() }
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
