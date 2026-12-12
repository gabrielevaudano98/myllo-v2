import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const migrationFiles = [
  { id: '001-myllo-v1-reference', path: new URL('../server/schema/reference.sql', import.meta.url) },
  // Migration 002 uses role membership options available since PostgreSQL 16.
  { id: '002-pdf-attestation', path: new URL('../server/schema/002-pdf-attestation.sql', import.meta.url) },
  { id: '003-pdf-upload-reservations', path: new URL('../server/schema/003-pdf-upload-reservations.sql', import.meta.url) },
  { id: '004-pdf-upload-claims', path: new URL('../server/schema/004-pdf-upload-claims.sql', import.meta.url) },
  { id: '005-pdf-upload-rate-limits', path: new URL('../server/schema/005-pdf-upload-rate-limits.sql', import.meta.url) },
  { id: '006-owner-workspace-lookup', path: new URL('../server/schema/006-owner-workspace-lookup.sql', import.meta.url) },
  { id: '007-sync-feed-receipts', path: new URL('../server/schema/007-sync-feed-receipts.sql', import.meta.url) },
]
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

export function prepareMigration(source, id = migrationFiles[0].id) {
  return {
    id,
    sql: unwrapMigrationSql(source),
    checksum: createHash('sha256').update(source, 'utf8').digest('hex'),
  }
}

async function schemaStatus(client) {
  const { rows: [status] } = await client.query(`
    WITH expected_function(family, function_name, signature, owner_role, caller_role, must_be_volatile) AS (
        VALUES
          ('attestation', 'lock_pdf_revision_for_attestation',
           'myllo_v1.lock_pdf_revision_for_attestation(uuid,uuid,uuid,uuid,integer)', 'myllo_pdf_locker', 'myllo_pdf_verifier', true),
          ('attestation', 'record_pdf_attestation',
           'myllo_v1.record_pdf_attestation(jsonb)', 'myllo_pdf_locker', 'myllo_pdf_verifier', true),
          ('upload', 'reserve_pdf_upload',
           'myllo_v1.reserve_pdf_upload(uuid,uuid,uuid,text,integer)', 'myllo_pdf_seal_owner', 'myllo_pdf_sealer', true),
          ('upload', 'load_pdf_upload',
           'myllo_v1.load_pdf_upload(uuid,uuid,uuid)', 'myllo_pdf_seal_owner', 'myllo_pdf_sealer', false),
          ('upload', 'confirm_pdf_upload',
           'myllo_v1.confirm_pdf_upload(jsonb,jsonb)', 'myllo_pdf_seal_owner', 'myllo_pdf_sealer', true),
          ('upload_claim', 'claim_pdf_upload_operation',
           'myllo_v1.claim_pdf_upload_operation(uuid,uuid,uuid,text,text)', 'myllo_pdf_claim_owner', 'myllo_pdf_sealer', true),
          ('upload_quota', 'consume_pdf_upload_quota',
           'myllo_v1.consume_pdf_upload_quota(uuid,uuid,text)', 'myllo_pdf_limit_owner', 'myllo_pdf_sealer', true),
          ('owner_lookup', 'owner_workspace_for_identity',
           'myllo_v1.owner_workspace_for_identity(text,text,uuid)', 'myllo_owner_lookup_owner', 'myllo_owner_session', true)
    ), function_status AS (
        SELECT e.family, count(*)::integer AS present,
               (count(*) FILTER (WHERE p.oid = pg_catalog.to_regprocedure(e.signature)
                 AND NOT (owner.rolcanlogin OR owner.rolsuper OR owner.rolbypassrls)
                 AND NOT (caller.rolcanlogin OR caller.rolsuper OR caller.rolbypassrls)
                 AND NOT pg_catalog.pg_has_role(caller.oid, owner.oid, 'MEMBER')
                 AND p.prosecdef AND (NOT e.must_be_volatile OR p.provolatile = 'v')
                 AND 'search_path=pg_catalog, pg_temp' = ANY(p.proconfig)
                 AND (e.family <> 'owner_lookup' OR pg_catalog.cardinality(p.proconfig) = 1)
                 AND pg_catalog.has_schema_privilege(caller.oid, p.pronamespace, 'USAGE')
                 AND pg_catalog.has_function_privilege(caller.oid, p.oid, 'EXECUTE')
                 AND NOT EXISTS (
                     SELECT 1 FROM pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
                     WHERE a.privilege_type = 'EXECUTE' AND (
                         a.grantee NOT IN (owner.oid, caller.oid)
                         OR (a.grantee = caller.oid AND a.is_grantable)
                     )
                 )
                 AND NOT EXISTS (
                     SELECT 1 FROM pg_catalog.pg_class c
                     WHERE c.relnamespace = p.pronamespace AND c.relkind IN ('r', 'p') AND (
                         pg_catalog.has_any_column_privilege(caller.oid, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
                         OR pg_catalog.has_table_privilege(caller.oid, c.oid, 'DELETE,TRUNCATE,TRIGGER')
                     )
                 )))::integer AS ready
        FROM expected_function e
        JOIN pg_catalog.pg_proc p ON p.pronamespace = pg_catalog.to_regnamespace('myllo_v1') AND p.proname = e.function_name
        LEFT JOIN pg_catalog.pg_roles owner ON owner.oid = p.proowner AND owner.rolname = e.owner_role
        LEFT JOIN pg_catalog.pg_roles caller ON caller.rolname = e.caller_role
        GROUP BY e.family
    ), upload_epoch AS (
        SELECT a.atttypid FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = pg_catalog.to_regclass('myllo_v1.artifact')
          AND a.attname = 'reservation_recovery_epoch' AND a.attnum > 0 AND NOT a.attisdropped
    ), claim_policy AS (
        SELECT p.polrelid, p.polpermissive, p.polcmd, p.polroles, p.polqual, p.polwithcheck, c.relrowsecurity, c.relforcerowsecurity
        FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
        WHERE p.polrelid = pg_catalog.to_regclass('myllo_v1.command_receipt') AND p.polname = 'pdf_upload_claim_scope'
    ), quota_table AS (
        SELECT c.oid, c.relkind, c.relrowsecurity, c.relforcerowsecurity
        FROM pg_catalog.pg_class c WHERE c.oid = pg_catalog.to_regclass('myllo_v1.pdf_upload_quota')
    ), owner_lookup_policy AS (
        SELECT p.oid, p.polrelid, p.polpermissive, p.polcmd, p.polroles, p.polqual, c.relrowsecurity, c.relforcerowsecurity
        FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
        WHERE p.polrelid = pg_catalog.to_regclass('myllo_v1.workspace_member') AND p.polname = 'myllo_owner_lookup_member_read'
    ), sync_receipt_constraint(relation_name, constraint_name, constraint_type, definition) AS (
        VALUES
            ('myllo_v1.command_receipt', 'command_receipt_feed_requires_applied', 'c',
                $definition$CHECK (((committed_through IS NULL) OR (NOT ((receipt ->> 'status'::text) IS DISTINCT FROM 'applied'::text))))$definition$),
            ('myllo_v1.command_receipt', 'command_receipt_pdf_claim_has_no_feed', 'c',
                $definition$CHECK (((committed_through IS NULL) OR (operation_family <> ALL (ARRAY['pdf_upload_reserve'::text, 'pdf_upload_complete'::text]))))$definition$),
            ('myllo_v1.command_receipt', 'command_receipt_feed_boundary', 'u',
                'UNIQUE (workspace_id, recovery_epoch, operation_id, committed_through)'),
            ('myllo_v1.change_commit', 'change_commit_applied_receipt', 'f',
                'FOREIGN KEY (workspace_id, recovery_epoch, operation_id, through_sequence) REFERENCES myllo_v1.command_receipt(workspace_id, recovery_epoch, operation_id, committed_through) DEFERRABLE INITIALLY DEFERRED')
    ), sync_receipt_status AS (
        SELECT count(*)::integer AS present,
               (count(*) FILTER (WHERE k.contype::text = e.constraint_type AND k.convalidated
                   AND pg_catalog.pg_get_constraintdef(k.oid) = e.definition))::integer AS ready
        FROM sync_receipt_constraint e JOIN pg_catalog.pg_constraint k
            ON k.conrelid = pg_catalog.to_regclass(e.relation_name) AND k.conname = e.constraint_name
    )
    SELECT pg_catalog.to_regnamespace('myllo_v1') IS NOT NULL AS schema_present,
           (SELECT count(*)::integer FROM pg_catalog.pg_class c WHERE c.relkind = 'r' AND c.oid IN (
               pg_catalog.to_regclass('myllo_v1.workspace'),
               pg_catalog.to_regclass('myllo_v1.publication_attestation')
           )) AS reference_tables,
           pg_catalog.to_regclass('${ledger}') IS NOT NULL AS ledger_present,
           EXISTS (SELECT 1 FROM pg_catalog.pg_class c
               WHERE c.oid = pg_catalog.to_regclass('${ledger}') AND c.relkind = 'r') AS has_ledger,
           coalesce((SELECT present FROM function_status WHERE family = 'attestation'), 0) AS pdf_functions,
           coalesce((SELECT ready FROM function_status WHERE family = 'attestation'), 0) AS pdf_ready_functions,
           coalesce((SELECT present FROM function_status WHERE family = 'upload'), 0) AS upload_functions,
           coalesce((SELECT ready FROM function_status WHERE family = 'upload'), 0) AS upload_ready_functions,
           coalesce((SELECT present FROM function_status WHERE family = 'upload_claim'), 0) AS claim_functions,
           coalesce((SELECT ready FROM function_status WHERE family = 'upload_claim'), 0) AS claim_ready_functions,
           EXISTS (SELECT 1 FROM claim_policy) AS claim_policy_present,
           EXISTS (
               SELECT 1 FROM claim_policy p JOIN pg_catalog.pg_roles r ON r.rolname = 'myllo_pdf_claim_owner'
               WHERE NOT p.polpermissive AND p.polcmd = '*' AND p.polroles = ARRAY[r.oid]
                 AND p.relrowsecurity AND p.relforcerowsecurity
                 AND $predicate$(operation_family = ANY (ARRAY['pdf_upload_reserve'::text, 'pdf_upload_complete'::text]))$predicate$
                     = ALL (ARRAY[pg_catalog.pg_get_expr(p.polqual, p.polrelid), pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid)])
           ) AS claim_policy_ready,
           coalesce((SELECT present FROM function_status WHERE family = 'upload_quota'), 0) AS quota_functions,
           coalesce((SELECT ready FROM function_status WHERE family = 'upload_quota'), 0) AS quota_ready_functions,
           EXISTS (SELECT 1 FROM quota_table) AS quota_table_present,
           EXISTS (
               SELECT 1 FROM quota_table q WHERE q.relkind = 'r' AND q.relrowsecurity AND q.relforcerowsecurity
                 AND 3 = (
                     SELECT count(*) FROM (VALUES ('workspace_id', 'pg_catalog.uuid'), ('operation_kind', 'pg_catalog.text'),
                         ('scheduled_at', 'pg_catalog.timestamptz')) e(column_name, type_name)
                     JOIN pg_catalog.pg_attribute a ON a.attrelid = q.oid AND a.attname = e.column_name
                         AND a.atttypid = pg_catalog.to_regtype(e.type_name)
                     WHERE a.attnum > 0 AND NOT a.attisdropped AND a.attnotnull
                 )
                 AND EXISTS (
                     SELECT 1 FROM pg_catalog.pg_constraint k
                     WHERE k.conrelid = q.oid AND k.contype = 'p' AND k.convalidated
                       AND pg_catalog.pg_get_constraintdef(k.oid) = 'PRIMARY KEY (workspace_id, operation_kind)'
                 )
           ) AS quota_table_ready,
           EXISTS (
               SELECT 1 FROM quota_table q JOIN pg_catalog.pg_policy p ON p.polrelid = q.oid
               JOIN pg_catalog.pg_roles r ON r.rolname = 'myllo_pdf_limit_owner'
               WHERE p.polname = 'pdf_upload_quota_workspace' AND p.polpermissive AND p.polcmd = '*' AND p.polroles = ARRAY[r.oid]
                 AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy extra WHERE extra.polrelid = q.oid AND extra.oid <> p.oid)
                 AND $predicate$((workspace_id)::text = current_setting('app.workspace_id'::text, true))$predicate$
                     = ALL (ARRAY[pg_catalog.pg_get_expr(p.polqual, p.polrelid), pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid)])
           ) AS quota_policy_ready,
           coalesce((SELECT present FROM function_status WHERE family = 'owner_lookup'), 0) AS owner_lookup_functions,
           coalesce((SELECT ready FROM function_status WHERE family = 'owner_lookup'), 0) AS owner_lookup_ready_functions,
           EXISTS (SELECT 1 FROM owner_lookup_policy) AS owner_lookup_policy_present,
           EXISTS (
               SELECT 1 FROM owner_lookup_policy p JOIN pg_catalog.pg_roles r ON r.rolname = 'myllo_owner_lookup_owner'
               WHERE p.polpermissive AND p.polcmd = 'r' AND p.polroles = ARRAY[r.oid]
                 AND p.relrowsecurity AND p.relforcerowsecurity
                 AND pg_catalog.pg_get_expr(p.polqual, p.polrelid)
                     = $predicate$(((principal_id)::text = current_setting('app.owner_principal_id'::text, true)) AND (role = 'owner'::text) AND (revoked_at IS NULL))$predicate$
                 AND NOT EXISTS (
                     SELECT 1 FROM pg_catalog.pg_policy extra
                     WHERE extra.polrelid = p.polrelid AND extra.oid <> p.oid
                       AND extra.polpermissive AND extra.polcmd IN ('*', 'r')
                       AND (0 = ANY(extra.polroles) OR EXISTS (
                           SELECT 1 FROM pg_catalog.pg_roles applicable
                           WHERE applicable.oid = ANY(extra.polroles) AND pg_catalog.pg_has_role(r.oid, applicable.oid, 'USAGE')
                       ))
                       AND (extra.polname <> 'workspace_scope' OR pg_catalog.pg_get_expr(extra.polqual, extra.polrelid)
                           IS DISTINCT FROM $predicate$((workspace_id)::text = current_setting('app.workspace_id'::text, true))$predicate$)
                 )
           ) AS owner_lookup_policy_ready,
           EXISTS (SELECT 1 FROM upload_epoch) AS upload_epoch_present,
           EXISTS (SELECT 1 FROM upload_epoch WHERE atttypid = pg_catalog.to_regtype('pg_catalog.uuid')) AS upload_epoch_uuid,
           EXISTS (
               SELECT 1 FROM pg_catalog.pg_trigger t
               WHERE t.tgrelid = pg_catalog.to_regclass('myllo_v1.artifact')
                 AND t.tgname = 'keep_pdf_reservation_epoch' AND NOT t.tgisinternal AND t.tgenabled IN ('O', 'A')
                 AND t.tgfoid = pg_catalog.to_regprocedure('myllo_v1.keep_pdf_reservation_epoch()')
           ) AS upload_epoch_trigger,
           EXISTS (
               SELECT 1 FROM pg_catalog.pg_constraint c
               WHERE c.conrelid = pg_catalog.to_regclass('myllo_v1.artifact')
                 AND c.conname = 'pdf_reservation_kind' AND c.contype = 'c' AND c.convalidated
           ) AS upload_epoch_constraint,
           (SELECT present FROM sync_receipt_status) AS sync_receipt_constraints,
           (SELECT ready FROM sync_receipt_status) AS sync_receipt_ready_constraints
  `)
  return status
}

function validateSchema(status, appliedCount) {
  if (status.ledger_present !== status.has_ledger) {
    throw new StagingMigrationError('Il registro delle migrazioni non è una tabella valida.')
  }
  if (appliedCount >= 1 && (!status.has_ledger || !status.schema_present || status.reference_tables !== 2)) {
    throw new StagingMigrationError('Lo schema registrato nella migrazione 001 non è presente per intero.')
  }
  if (appliedCount === 0 && status.schema_present) {
    throw new StagingMigrationError('Lo schema Myllo esiste già senza la ricevuta della migrazione 001.')
  }
  if (appliedCount >= 2 && (status.pdf_functions !== 2 || status.pdf_ready_functions !== 2)) {
    throw new StagingMigrationError('Le funzioni o i permessi registrati nella migrazione 002 non sono integri.')
  }
  if (appliedCount < 2 && status.pdf_functions !== 0) {
    throw new StagingMigrationError('Esistono funzioni PDF senza la ricevuta della migrazione 002.')
  }
  if (appliedCount >= 3 && (!status.upload_epoch_uuid || !status.upload_epoch_trigger || !status.upload_epoch_constraint
    || status.upload_functions !== 3 || status.upload_ready_functions !== 3)) {
    throw new StagingMigrationError('La struttura o i permessi registrati nella migrazione 003 non sono integri.')
  }
  if (appliedCount < 3 && (status.upload_epoch_present || status.upload_functions !== 0)) {
    throw new StagingMigrationError('Esistono oggetti per il caricamento PDF senza la ricevuta della migrazione 003.')
  }
  if (appliedCount >= 4 && (!status.claim_policy_ready || status.claim_functions !== 1 || status.claim_ready_functions !== 1)) {
    throw new StagingMigrationError('La funzione o i permessi registrati nella migrazione 004 non sono integri.')
  }
  if (appliedCount < 4 && (status.claim_policy_present || status.claim_functions !== 0)) {
    throw new StagingMigrationError('Esistono oggetti per le richieste di caricamento PDF senza la ricevuta della migrazione 004.')
  }
  if (appliedCount >= 5 && (!status.quota_table_ready || !status.quota_policy_ready
    || status.quota_functions !== 1 || status.quota_ready_functions !== 1)) {
    throw new StagingMigrationError('La struttura o i permessi registrati nella migrazione 005 non sono integri.')
  }
  if (appliedCount < 5 && (status.quota_table_present || status.quota_functions !== 0)) {
    throw new StagingMigrationError('Esistono oggetti per i limiti di caricamento PDF senza la ricevuta della migrazione 005.')
  }
  if (appliedCount >= 6 && (!status.owner_lookup_policy_ready
    || status.owner_lookup_functions !== 1 || status.owner_lookup_ready_functions !== 1)) {
    throw new StagingMigrationError('La funzione o i permessi registrati nella migrazione 006 non sono integri.')
  }
  if (appliedCount < 6 && (status.owner_lookup_policy_present || status.owner_lookup_functions !== 0)) {
    throw new StagingMigrationError('Esistono oggetti per il lookup del workspace senza la ricevuta della migrazione 006.')
  }
  if (appliedCount >= 7 && (status.sync_receipt_constraints !== 4 || status.sync_receipt_ready_constraints !== 4)) {
    throw new StagingMigrationError('I vincoli registrati nella migrazione 007 non sono integri.')
  }
  if (appliedCount < 7 && status.sync_receipt_constraints !== 0) {
    throw new StagingMigrationError('Esistono vincoli per le ricevute del feed senza la ricevuta della migrazione 007.')
  }
}

async function validateReceipts(client, migrations) {
  const { rows } = await client.query(`SELECT migration_id, sha256 FROM ${ledger} ORDER BY migration_id`)
  for (const [index, receipt] of rows.entries()) {
    const migration = migrations[index]
    if (!migration || receipt.migration_id !== migration.id) {
      throw new StagingMigrationError('Il registro contiene migrazioni sconosciute o fuori sequenza.')
    }
    if (receipt.sha256 !== migration.checksum) {
      throw new StagingMigrationError(`La migrazione ${migration.id} è già registrata con un checksum diverso.`)
    }
  }
  return rows.length
}

async function checkedCommit(client) {
  const result = await client.query('COMMIT')
  if (result.command !== 'COMMIT') throw new StagingMigrationError('PostgreSQL non ha confermato il commit.')
}

// The caller owns the connection. Network and SQL errors are preserved for the
// caller; the CLI sanitizes them before reporting.
export async function runStagingMigration(client, { action, config, migrations }) {
  if (action !== 'apply' && action !== 'check') {
    throw new StagingMigrationError('Usa esattamente una delle opzioni: --check oppure --apply.')
  }
  if (!Array.isArray(migrations) || migrations.length !== migrationFiles.length
    || migrationFiles.some(({ id }, index) => migrations[index]?.id !== id)) {
    throw new StagingMigrationError('Il piano delle migrazioni di staging non è completo o ordinato.')
  }

  await client.query(action === 'check' ? 'BEGIN READ ONLY' : 'BEGIN')
  try {
    await client.query("SET LOCAL lock_timeout = '10s'")
    await client.query("SET LOCAL statement_timeout = '60s'")
    await client.query('SET LOCAL standard_conforming_strings = on')
    await client.query('SET LOCAL search_path TO pg_catalog, pg_temp')
    const identity = await client.query('SELECT pg_catalog.current_database() AS database')
    if (identity.rows[0]?.database !== config.expectedDatabase) {
      throw new StagingMigrationError('Il database effettivo non coincide con il database di staging previsto.')
    }

    const lock = action === 'check' ? 'pg_advisory_xact_lock_shared' : 'pg_advisory_xact_lock'
    await client.query(`SELECT pg_catalog.${lock}($1::integer, $2::integer)`, lockKey)
    const status = await schemaStatus(client)
    const appliedCount = status.has_ledger ? await validateReceipts(client, migrations) : 0
    validateSchema(status, appliedCount)
    const pending = migrations.slice(appliedCount)

    if (action === 'check' || !pending.length) {
      await checkedCommit(client)
      return { status: pending.length ? 'pending' : 'applied', changed: false }
    }

    if (!status.has_ledger) {
      await client.query('CREATE SCHEMA IF NOT EXISTS myllo_migrations')
      await client.query(`
        CREATE TABLE ${ledger} (
          migration_id text PRIMARY KEY,
          sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
          applied_at timestamp with time zone NOT NULL DEFAULT pg_catalog.clock_timestamp()
        )
      `)
    }
    for (const [index, migration] of pending.entries()) {
      // Migration 001 sets its own search path. Do not pass it on to later files.
      await client.query('SET LOCAL search_path TO pg_catalog, pg_temp')
      await client.query(migration.sql)
      validateSchema(await schemaStatus(client), appliedCount + index + 1)
      await client.query(`INSERT INTO ${ledger} (migration_id, sha256) VALUES ($1, $2)`, [migration.id, migration.checksum])
    }
    if (await validateReceipts(client, migrations) !== migrations.length) {
      throw new StagingMigrationError('Il registro finale delle migrazioni è incompleto.')
    }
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
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const migrations = await Promise.all(migrationFiles.map(async ({ id, path }) => (
    prepareMigration(decoder.decode(await readFile(path)), id)
  )))
  const { Client } = await import('pg')
  const client = new Client(config.connection)
  try {
    await client.connect()
    const result = await runStagingMigration(client, { action: args[0].slice(2), config, migrations })
    if (result.changed) console.log('Migrazioni applicate al database di staging.')
    else if (result.status === 'applied') console.log('Migrazioni già applicate. Checksum verificati.')
    else console.log('Sono disponibili migrazioni da applicare.')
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
