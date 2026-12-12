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
const uploadSchema = await readFile(new URL('../server/schema/003-pdf-upload-reservations.sql', import.meta.url), 'utf8')
const claimSchema = await readFile(new URL('../server/schema/004-pdf-upload-claims.sql', import.meta.url), 'utf8')
const quotaSchema = await readFile(new URL('../server/schema/005-pdf-upload-rate-limits.sql', import.meta.url), 'utf8')
const ownerSchema = await readFile(new URL('../server/schema/006-owner-workspace-lookup.sql', import.meta.url), 'utf8')
const syncReceiptSchema = await readFile(new URL('../server/schema/007-sync-feed-receipts.sql', import.meta.url), 'utf8')
const migrations = [
  prepareMigration(reference),
  prepareMigration(pdfSchema, '002-pdf-attestation'),
  prepareMigration(uploadSchema, '003-pdf-upload-reservations'),
  prepareMigration(claimSchema, '004-pdf-upload-claims'),
  prepareMigration(quotaSchema, '005-pdf-upload-rate-limits'),
  prepareMigration(ownerSchema, '006-owner-workspace-lookup'),
  prepareMigration(syncReceiptSchema, '007-sync-feed-receipts'),
]
const [referenceMigration, pdfMigration, uploadMigration, claimMigration, quotaMigration, ownerMigration, syncReceiptMigration] = migrations
const receipt = ({ id, checksum }) => ({ migration_id: id, sha256: checksum })

const referenceCatalog = { schema_present: true, reference_tables: 2 }
const pdfCatalog = { pdf_functions: 2, pdf_ready_functions: 2 }
const uploadCatalog = {
  upload_functions: 3, upload_ready_functions: 3,
  upload_epoch_present: true, upload_epoch_uuid: true, upload_epoch_trigger: true, upload_epoch_constraint: true,
}
const claimCatalog = { claim_functions: 1, claim_ready_functions: 1, claim_policy_present: true, claim_policy_ready: true }
const quotaCatalog = {
  quota_functions: 1, quota_ready_functions: 1, quota_table_present: true, quota_table_ready: true, quota_policy_ready: true,
}
const ownerCatalog = {
  owner_lookup_functions: 1, owner_lookup_ready_functions: 1, owner_lookup_policy_present: true, owner_lookup_policy_ready: true,
}
const syncReceiptCatalog = { sync_receipt_constraints: 4, sync_receipt_ready_constraints: 4 }
const catalogByMigration = new Map([
  [referenceMigration, referenceCatalog], [pdfMigration, pdfCatalog], [uploadMigration, uploadCatalog],
  [claimMigration, claimCatalog], [quotaMigration, quotaCatalog],
  [ownerMigration, ownerCatalog], [syncReceiptMigration, syncReceiptCatalog],
])

function fakeClient({ database = 'myllo_staging', applied = [], overrides = {}, failSql, commitCommand = 'COMMIT' } = {}) {
  const queries = []
  const appliedCatalog = migrations.filter(({ id }) => applied.some(item => item.migration_id === id))
    .map(migration => catalogByMigration.get(migration))
  let state = {
    receipts: [...applied],
    status: Object.assign({
      schema_present: false,
      reference_tables: 0,
      ledger_present: applied.length > 0,
      has_ledger: applied.length > 0,
      pdf_functions: 0,
      pdf_ready_functions: 0,
      upload_functions: 0,
      upload_ready_functions: 0,
      upload_epoch_present: false,
      upload_epoch_uuid: false,
      upload_epoch_trigger: false,
      upload_epoch_constraint: false,
      claim_functions: 0,
      claim_ready_functions: 0,
      claim_policy_present: false,
      claim_policy_ready: false,
      quota_functions: 0,
      quota_ready_functions: 0,
      quota_table_present: false,
      quota_table_ready: false,
      quota_policy_ready: false,
      owner_lookup_functions: 0,
      owner_lookup_ready_functions: 0,
      owner_lookup_policy_present: false,
      owner_lookup_policy_ready: false,
      sync_receipt_constraints: 0,
      sync_receipt_ready_constraints: 0,
    }, ...appliedCatalog, overrides),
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
      } else if (current.includes('AS schema_present')) {
        return { rows: [{ ...state.status }] }
      } else if (current.startsWith('SELECT migration_id, sha256')) {
        return { rows: [...state.receipts].sort((a, b) => a.migration_id.localeCompare(b.migration_id)) }
      } else if (current.startsWith('CREATE TABLE myllo_migrations.schema_migration')) {
        Object.assign(state.status, { ledger_present: true, has_ledger: true })
      } else if (current.startsWith('INSERT INTO myllo_migrations.schema_migration')) {
        state.receipts.push({ migration_id: params[0], sha256: params[1] })
      } else {
        const migration = migrations.find(item => current === item.sql.trim())
        if (migration) {
          if (failSql === migration.id) throw new Error('injected SQL failure')
          Object.assign(state.status, catalogByMigration.get(migration))
        }
      }
      return { rows: [] }
    },
  }
}

function run(client, action = 'apply', plan = migrations) {
  return runStagingMigration(client, { action, config, migrations: plan })
}

async function withStagingDb(testDatabase) {
  const db = await PGlite.create()
  try {
    const { rows: [{ database }] } = await db.query('SELECT pg_catalog.current_database() AS database')
    const client = {
      async query(sql, params) {
        if (params || /^\s*(?:SELECT|WITH)\b/iu.test(sql)) return db.query(sql, params)
        await db.exec(sql)
        return { rows: [], command: sql === 'COMMIT' ? 'COMMIT' : undefined }
      },
    }
    const execute = (action, plan = migrations) => runStagingMigration(client, {
      action, config: { expectedDatabase: database }, migrations: plan,
    })
    await testDatabase(db, execute)
  } finally { await db.close() }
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
  assert.equal(pdfMigration.checksum, 'bd3a51e0bfaa5e4cce5fc25bbeddbfbe2ba32ed0f31839a0fdaab36a559bb68a')
  assert.equal(uploadMigration.checksum, 'a82092bb1a7a5bb4e1564a160573825eb8bebe7af736221adf03bbbcbc5ab0ef')
  assert.equal(claimMigration.checksum, '77536ef8cf21b120695cd4a6b5bbb47641d8eeea1819f8fbc18c00e6ea66b8ce')
  assert.equal(quotaMigration.checksum, '4db34c88cea6ce797e9fab6dfd7906d4bb5da61ac5cad49b43ec232129de2cf9')
  assert.equal(ownerMigration.checksum, createHash('sha256').update(ownerSchema).digest('hex'))
  assert.equal(syncReceiptMigration.checksum, createHash('sha256').update(syncReceiptSchema).digest('hex'))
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

test('applica tutte le migrazioni una sola volta, in ordine e nella stessa transazione', async () => {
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

test('applica solo le migrazioni mancanti quando le ricevute esistenti sono valide', async () => {
  for (let prefixLength = 1; prefixLength < migrations.length; prefixLength += 1) {
    const client = fakeClient({ applied: migrations.slice(0, prefixLength).map(receipt) })
    assert.deepEqual(await run(client, 'check'), { status: 'pending', changed: false })
    assert.deepEqual(await run(client), { status: 'applied', changed: true })
    const pending = migrations.slice(prefixLength)
    const writes = client.queries.filter(item => migrations.some(migration => item.sql === migration.sql.trim()))
    assert.deepEqual(writes.map(item => item.sql), pending.map(migration => migration.sql.trim()))
    const inserted = client.queries.filter(item => item.sql.startsWith('INSERT INTO'))
    assert.deepEqual(inserted.map(item => item.params), pending.map(migration => [migration.id, migration.checksum]))
  }
})

test('rifiuta mutazioni dei checksum, buchi, migrazioni sconosciute e divergenze del catalogo', async () => {
  const first = receipt(referenceMigration)
  const second = receipt(pdfMigration)
  const third = receipt(uploadMigration)
  const fourth = receipt(claimMigration)
  const fifth = receipt(quotaMigration)
  const sixth = receipt(ownerMigration)
  const seventh = receipt(syncReceiptMigration)
  for (const options of [
    { database: 'production' },
    { applied: [{ ...first, sha256: 'a'.repeat(64) }] },
    { applied: [first, { ...second, sha256: 'a'.repeat(64) }] },
    { applied: [first, second, { ...third, sha256: 'a'.repeat(64) }] },
    { applied: [first, second, third, { ...fourth, sha256: 'a'.repeat(64) }] },
    { applied: [first, second, third, fourth, { ...fifth, sha256: 'a'.repeat(64) }] },
    { applied: [first, second, third, fourth, fifth, { ...sixth, sha256: 'a'.repeat(64) }] },
    { applied: [first, second, third, fourth, fifth, sixth, { ...seventh, sha256: 'a'.repeat(64) }] },
    { applied: [first, second, third, fourth, fifth, sixth, seventh, { migration_id: '008-future', sha256: 'a'.repeat(64) }] },
    { applied: [second] },
    { applied: [first, third] },
    { applied: [first, second, fourth] },
    { applied: [first, second, third, fifth] },
    { applied: [first, second, third, fourth, sixth] },
    { applied: [first, second, third, fourth, fifth, seventh] },
    { applied: [first], overrides: { reference_tables: 1 } },
    { applied: [first], overrides: { pdf_functions: 1 } },
    { applied: [first, second], overrides: { pdf_ready_functions: 1 } },
    { applied: [first, second], overrides: { upload_epoch_present: true } },
    { applied: [first, second], overrides: { upload_functions: 1 } },
    { applied: [first, second, third], overrides: { pdf_ready_functions: 1 } },
    { applied: [first, second, third], overrides: { upload_epoch_uuid: false } },
    { applied: [first, second, third], overrides: { upload_epoch_trigger: false } },
    { applied: [first, second, third], overrides: { upload_epoch_constraint: false } },
    { applied: [first, second, third], overrides: { upload_functions: 4 } },
    { applied: [first, second, third], overrides: { upload_ready_functions: 2 } },
    { applied: [first, second, third], overrides: { claim_functions: 1 } },
    { applied: [first, second, third], overrides: { claim_policy_present: true } },
    { applied: [first, second, third, fourth], overrides: { upload_epoch_trigger: false } },
    { applied: [first, second, third, fourth], overrides: { claim_functions: 2 } },
    { applied: [first, second, third, fourth], overrides: { claim_ready_functions: 0 } },
    { applied: [first, second, third, fourth], overrides: { claim_policy_ready: false } },
    { applied: [first, second, third, fourth], overrides: { quota_functions: 1 } },
    { applied: [first, second, third, fourth], overrides: { quota_table_present: true } },
    { applied: [first, second, third, fourth, fifth], overrides: { claim_policy_ready: false } },
    { applied: [first, second, third, fourth, fifth], overrides: { quota_functions: 2 } },
    { applied: [first, second, third, fourth, fifth], overrides: { quota_ready_functions: 0 } },
    { applied: [first, second, third, fourth, fifth], overrides: { quota_table_ready: false } },
    { applied: [first, second, third, fourth, fifth], overrides: { quota_policy_ready: false } },
    { applied: [first, second, third, fourth, fifth], overrides: { owner_lookup_functions: 1 } },
    { applied: [first, second, third, fourth, fifth], overrides: { owner_lookup_policy_present: true } },
    { applied: [first, second, third, fourth, fifth, sixth], overrides: { owner_lookup_functions: 2 } },
    { applied: [first, second, third, fourth, fifth, sixth], overrides: { owner_lookup_ready_functions: 0 } },
    { applied: [first, second, third, fourth, fifth, sixth], overrides: { owner_lookup_policy_ready: false } },
    { applied: [first, second, third, fourth, fifth, sixth], overrides: { sync_receipt_constraints: 1 } },
    { applied: migrations.map(receipt), overrides: { sync_receipt_constraints: 3 } },
    { applied: migrations.map(receipt), overrides: { sync_receipt_ready_constraints: 3 } },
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
  for (const plan of [[], migrations.slice(0, -1), [...migrations].reverse()]) {
    await assert.rejects(run(client, 'apply', plan), /piano delle migrazioni/)
  }
  assert.equal(client.queries.length, 0)
})

test('annulla solo le migrazioni della transazione in corso quando una fase fallisce', async () => {
  for (let failIndex = 1; failIndex < migrations.length; failIndex += 1) {
    const prior = migrations.slice(0, failIndex)
    const failSql = migrations[failIndex].id
    const failing = fakeClient({ failSql })
    await assert.rejects(run(failing), /injected SQL failure/)
    const inserts = failing.queries.filter(item => item.sql.startsWith('INSERT INTO'))
    assert.deepEqual(inserts.map(item => item.params[0]), prior.map(migration => migration.id))
    assert.equal(failing.queries.at(-1).sql, 'ROLLBACK')
    assert.deepEqual(await run(failing, 'check'), { status: 'pending', changed: false })
    assert.ok(!failing.queries.some(item => item.sql.startsWith('SELECT migration_id')))

    const legacy = fakeClient({ applied: prior.map(receipt), failSql })
    await assert.rejects(run(legacy), /injected SQL failure/)
    assert.deepEqual(await run(legacy, 'check'), { status: 'pending', changed: false })
    assert.ok(!legacy.queries.some(item => prior.some(migration => item.sql === migration.sql.trim())))
  }
})

test('rifiuta un commit non confermato', async () => {
  const aborted = fakeClient({ commitCommand: 'ROLLBACK' })
  await assert.rejects(run(aborted), /non ha confermato il commit/)
})

test('applica i file reali in un PostgreSQL incorporato e rileva un permesso cambiato', () => (
  withStagingDb(async (db, execute) => {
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
    await db.exec('GRANT EXECUTE ON FUNCTION myllo_v1.confirm_pdf_upload(jsonb,jsonb) TO myllo_unrelated_fixture')
    await assert.rejects(execute('check'), /migrazione 003/)
    await db.exec('REVOKE EXECUTE ON FUNCTION myllo_v1.confirm_pdf_upload(jsonb,jsonb) FROM myllo_unrelated_fixture')
    await db.exec('GRANT UPDATE (state) ON myllo_v1.artifact TO myllo_pdf_sealer')
    await assert.rejects(execute('check'), /migrazione 003/)
    await db.exec('REVOKE UPDATE (state) ON myllo_v1.artifact FROM myllo_pdf_sealer')
    await db.exec('ALTER TABLE myllo_v1.artifact DISABLE TRIGGER keep_pdf_reservation_epoch')
    await assert.rejects(execute('check'), /migrazione 003/)
    await db.exec('ALTER TABLE myllo_v1.artifact ENABLE TRIGGER keep_pdf_reservation_epoch')
    const claimFunction = 'myllo_v1.claim_pdf_upload_operation(uuid,uuid,uuid,text,text)'
    await db.exec(`GRANT EXECUTE ON FUNCTION ${claimFunction} TO myllo_unrelated_fixture`)
    await assert.rejects(execute('check'), /migrazione 004/)
    await db.exec(`REVOKE EXECUTE ON FUNCTION ${claimFunction} FROM myllo_unrelated_fixture`)
    await db.exec(`ALTER FUNCTION ${claimFunction} SECURITY INVOKER`)
    await assert.rejects(execute('check'), /migrazione 004/)
    await db.exec(`ALTER FUNCTION ${claimFunction} SECURITY DEFINER`)
    await db.exec('ALTER POLICY pdf_upload_claim_scope ON myllo_v1.command_receipt TO myllo_pdf_claim_owner, myllo_pdf_sealer')
    await assert.rejects(execute('check'), /migrazione 004/)
    await db.exec('ALTER POLICY pdf_upload_claim_scope ON myllo_v1.command_receipt TO myllo_pdf_claim_owner')
    const alterClaimPolicy = 'ALTER POLICY pdf_upload_claim_scope ON myllo_v1.command_receipt'
    const allowedClaims = "operation_family IN ('pdf_upload_reserve','pdf_upload_complete')"
    for (const clause of ['USING', 'WITH CHECK']) {
      await db.exec(`${alterClaimPolicy} ${clause} (true)`)
      await assert.rejects(execute('check'), /migrazione 004/)
      await db.exec(`${alterClaimPolicy} ${clause} (${allowedClaims})`)
    }
    const quotaFunction = 'myllo_v1.consume_pdf_upload_quota(uuid,uuid,text)'
    await db.exec(`GRANT EXECUTE ON FUNCTION ${quotaFunction} TO myllo_unrelated_fixture`)
    await assert.rejects(execute('check'), /migrazione 005/)
    await db.exec(`REVOKE EXECUTE ON FUNCTION ${quotaFunction} FROM myllo_unrelated_fixture`)
    await db.exec('ALTER TABLE myllo_v1.pdf_upload_quota NO FORCE ROW LEVEL SECURITY')
    await assert.rejects(execute('check'), /migrazione 005/)
    await db.exec('ALTER TABLE myllo_v1.pdf_upload_quota FORCE ROW LEVEL SECURITY')
    const alterQuotaPolicy = 'ALTER POLICY pdf_upload_quota_workspace ON myllo_v1.pdf_upload_quota'
    const quotaScope = "workspace_id::text = current_setting('app.workspace_id', true)"
    for (const clause of ['USING', 'WITH CHECK']) {
      await db.exec(`${alterQuotaPolicy} ${clause} (true)`)
      await assert.rejects(execute('check'), /migrazione 005/)
      await db.exec(`${alterQuotaPolicy} ${clause} (${quotaScope})`)
    }
    await db.exec('CREATE POLICY quota_drift ON myllo_v1.pdf_upload_quota USING (true)')
    await assert.rejects(execute('check'), /migrazione 005/)
    await db.exec('DROP POLICY quota_drift ON myllo_v1.pdf_upload_quota')
    const ownerFunction = 'myllo_v1.owner_workspace_for_identity(text,text,uuid)'
    await db.exec(`GRANT EXECUTE ON FUNCTION ${ownerFunction} TO PUBLIC`)
    await assert.rejects(execute('check'), /migrazione 006/)
    await db.exec(`REVOKE EXECUTE ON FUNCTION ${ownerFunction} FROM PUBLIC`)
    await db.exec('GRANT SELECT (subject) ON myllo_v1.login_identity TO myllo_owner_session')
    await assert.rejects(execute('check'), /migrazione 006/)
    await db.exec('REVOKE SELECT (subject) ON myllo_v1.login_identity FROM myllo_owner_session')
    await db.exec(`ALTER FUNCTION ${ownerFunction} RESET search_path`)
    await assert.rejects(execute('check'), /migrazione 006/)
    await db.exec(`ALTER FUNCTION ${ownerFunction} SET search_path = pg_catalog, pg_temp`)
    const policy = 'ALTER POLICY myllo_owner_lookup_member_read ON myllo_v1.workspace_member'
    await db.exec(`${policy} USING (true)`)
    await assert.rejects(execute('check'), /migrazione 006/)
    await db.exec(`${policy} USING (principal_id::text = current_setting('app.owner_principal_id', true)
      AND role = 'owner' AND revoked_at IS NULL)`)
    await db.exec('CREATE POLICY owner_drift ON myllo_v1.workspace_member FOR SELECT TO myllo_owner_lookup_owner USING (true)')
    await assert.rejects(execute('check'), /migrazione 006/)
    await db.exec('DROP POLICY owner_drift ON myllo_v1.workspace_member')

    const changeCommit = 'ALTER TABLE myllo_v1.change_commit'
    const appliedReceipt = 'change_commit_applied_receipt'
    const lookupKey = 'FOREIGN KEY (workspace_id, recovery_epoch, operation_id, through_sequence) '
      + 'REFERENCES myllo_v1.command_receipt(workspace_id, recovery_epoch, operation_id, committed_through)'
    await db.exec(`${changeCommit} ALTER CONSTRAINT ${appliedReceipt} NOT DEFERRABLE`)
    await assert.rejects(execute('check'), /migrazione 007/)
    await db.exec(`${changeCommit} DROP CONSTRAINT ${appliedReceipt}`)
    await db.exec(`${changeCommit} ADD CONSTRAINT ${appliedReceipt} ${lookupKey} DEFERRABLE INITIALLY DEFERRED NOT VALID`)
    await assert.rejects(execute('check'), /migrazione 007/)
    await db.exec(`${changeCommit} VALIDATE CONSTRAINT ${appliedReceipt}`)

    const receiptTable = 'ALTER TABLE myllo_v1.command_receipt'
    const pdfClaimScope = 'command_receipt_pdf_claim_has_no_feed'
    await db.exec(`${receiptTable} DROP CONSTRAINT ${pdfClaimScope}, ADD CONSTRAINT ${pdfClaimScope} CHECK (true)`)
    await assert.rejects(execute('check'), /migrazione 007/)
    await db.exec(`${receiptTable} DROP CONSTRAINT ${pdfClaimScope}, ADD CONSTRAINT ${pdfClaimScope}
        CHECK (committed_through IS NULL OR operation_family NOT IN ('pdf_upload_reserve','pdf_upload_complete'))`)
    assert.deepEqual(await execute('check'), { status: 'applied', changed: false })
  })
))

test('aggiorna uno schema 005 con dati e conserva le ricevute precedenti anche dopo un errore 006', () => (
  withStagingDb(async (db, execute) => {
    await db.exec(reference)
    await db.exec(pdfSchema)
    await db.exec(uploadSchema)
    await db.exec(claimSchema)
    await db.exec(quotaSchema)
    await db.exec(`
      CREATE SCHEMA myllo_migrations;
      CREATE TABLE myllo_migrations.schema_migration (
        migration_id text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
      );
      INSERT INTO myllo_v1.workspace (id) VALUES ('00000000-0000-4000-8000-000000000001');
    `)
    const previousMigrations = migrations.slice(0, 5)
    for (const migration of previousMigrations) {
      await db.query(`INSERT INTO myllo_migrations.schema_migration (migration_id, sha256, applied_at)
        VALUES ($1, $2, '2026-12-01T00:00:00Z')`, [migration.id, migration.checksum])
    }
    const queryReceipts = () => db.query('SELECT * FROM myllo_migrations.schema_migration ORDER BY migration_id')
    const { rows: prior } = await queryReceipts()
    assert.deepEqual(await execute('check'), { status: 'pending', changed: false })

    const broken = prepareMigration(ownerSchema.replace(/COMMIT;\s*$/u, 'SELECT 1 / 0; COMMIT;'), ownerMigration.id)
    await assert.rejects(execute('apply', [...previousMigrations, broken, syncReceiptMigration]), /division by zero/)
    assert.deepEqual((await queryReceipts()).rows, prior)
    assert.deepEqual(await execute('check'), { status: 'pending', changed: false })

    assert.deepEqual(await execute('apply'), { status: 'applied', changed: true })
    const { rows: updated } = await queryReceipts()
    assert.deepEqual(updated.slice(0, 5), prior)
    assert.deepEqual(updated.slice(5).map(({ migration_id, sha256 }) => ({ migration_id, sha256 })),
      [ownerMigration, syncReceiptMigration].map(receipt))
    assert.equal((await db.query('SELECT count(*)::integer AS total FROM myllo_v1.workspace')).rows[0].total, 1)
  })
))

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
