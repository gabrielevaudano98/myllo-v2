import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { issuedPdfRendererVersion, renderIssuedPdfBytes } from '../src/issuedPdfRenderer.ts'
import type { IssuedPdfSnapshot } from '../src/issuedPdfSnapshot.ts'
import { attestSealedPdf, pdfProjectionDigests } from './pdfAttestation.ts'
import { postgresPdfAttestation } from './postgresPdfAttestation.ts'
import type { RunTransaction } from './postgresWorkspace.ts'

const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`
const scope = { workspaceId: id(1), quoteId: id(2), revisionId: id(3), recoveryEpoch: id(4) }
const job = id(5)
const document = id(6)
const snapshot: IssuedPdfSnapshot = {
  reference: 'P-PROVA', issuedAt: Date.UTC(2026, 9, 24), title: 'Tinteggiatura', client: '',
  style: 'essential', rows: [{ description: 'Soggiorno' }], total: '€ 450,00',
}

test('PostgreSQL registra il replay una sola volta e rifiuta prove di una revisione cambiata', async () => {
  const fonts = await Promise.all([
    readFile(new URL('../src/assets/archivo-pdf-regular.ttf', import.meta.url), 'base64'),
    readFile(new URL('../src/assets/archivo-pdf-bold.ttf', import.meta.url), 'base64'),
  ])
  const bytes = new Uint8Array(await renderIssuedPdfBytes(snapshot, fonts))
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const digests = pdfProjectionDigests(snapshot, '3')
  const db = await PGlite.create()
  try {
    await db.exec(await readFile(new URL('./schema/reference.sql', import.meta.url), 'utf8'))
    const migration = await readFile(new URL('./schema/002-pdf-attestation.sql', import.meta.url), 'utf8')
    await db.exec(`
      create role fixture_general_service nosuperuser nobypassrls;
      grant usage on schema myllo_v1 to fixture_general_service;
      alter default privileges in schema myllo_v1 grant execute on functions to fixture_general_service;
    `)
    await assert.rejects(db.exec(migration), /Unexpected default privilege/)
    await db.exec(`
      rollback;
      alter default privileges in schema myllo_v1 revoke execute on functions from fixture_general_service;
    `)
    await db.exec(migration)
    await db.query('insert into myllo_v1.workspace (id, recovery_epoch) values ($1,$2)', [scope.workspaceId, scope.recoveryEpoch])
    await db.query("insert into myllo_v1.domain_record (workspace_id, entity, id, version, data) values ($1,'job',$2,1,'{}')", [scope.workspaceId, job])
    await db.query(`
      insert into myllo_v1.domain_record (workspace_id, entity, id, version, data, job_id)
      values ($1,'quote',$2,1,$3::jsonb,$4)
    `, [scope.workspaceId, scope.quoteId, JSON.stringify({ jobId: job }), job])
    await db.query(`
      insert into myllo_v1.artifact (workspace_id,id,kind,media_type,staging_key,sealed_key,sealed_version,sealed_at,sha256,byte_count,state)
      values ($1,$2,'quote_pdf','application/pdf','staging/doc','sealed/doc','version-a',now(),$3,$4,'verified')
    `, [scope.workspaceId, document, sha256, bytes.length])
    await db.query(`
      insert into myllo_v1.quote_revision
          (workspace_id,quote_id,id,document_reference,document_id,document_sha256,document_bytes,sealed_version,
           renderer_version,snapshot_sha256,render_request_sha256,media_set_sha256,snapshot,calculation_version,created_at)
      values ($1,$2,$3,'P-PROVA',$4,$5,$6,'version-a',$7,$8,$9,$10,$11::jsonb,'3',now())
    `, [scope.workspaceId, scope.quoteId, scope.revisionId, document, sha256, bytes.length, String(issuedPdfRendererVersion),
      digests.snapshotSha256, digests.renderRequestSha256, digests.mediaSetSha256, JSON.stringify(snapshot)])

    const tx: RunTransaction = work => db.transaction(async connection => {
      await connection.exec('set local role myllo_pdf_verifier')
      return work(connection)
    })
    const roles = await db.query(
      "select rolname from pg_roles where rolname in ('myllo_pdf_locker','myllo_pdf_verifier') and not (rolcanlogin or rolbypassrls or rolsuper) order by rolname",
    )
    assert.deepEqual(roles.rows, [{ rolname: 'myllo_pdf_locker' }, { rolname: 'myllo_pdf_verifier' }])
    const hasTemporaryGrant = await db.query(
      "select exists (select 1 from pg_auth_members m join pg_roles r on r.oid = m.roleid where r.rolname = 'myllo_pdf_locker' and m.set_option) as enabled",
    )
    assert.deepEqual(hasTemporaryGrant.rows, [{ enabled: false }])
    await assert.rejects(tx(connection => connection.query('select recovery_epoch from myllo_v1.workspace')), { code: '42501' })
    await assert.rejects(tx(connection => connection.query('select 1 from myllo_v1.publication_attestation')), { code: '42501' })
    assert.deepEqual((await tx(connection => connection.query(
      'select myllo_v1.lock_pdf_revision_for_attestation($1,$2,$3,$4,$5) as revision',
      [scope.workspaceId, scope.quoteId, scope.revisionId, scope.recoveryEpoch, issuedPdfRendererVersion],
    ))).rows, [{ revision: null }])
    await assert.rejects(db.transaction(async connection => {
      await connection.exec('set local role fixture_general_service')
      return connection.query('select myllo_v1.lock_pdf_revision_for_attestation($1,$2,$3,$4,$5)', [
        scope.workspaceId, scope.quoteId, scope.revisionId, scope.recoveryEpoch, issuedPdfRendererVersion,
      ])
    }), { code: '42501' })

    const readPdf = async () => ({ bytes, version: 'version-a' })
    const ports = postgresPdfAttestation(tx, readPdf)
    assert.equal(await attestSealedPdf({ ...scope, quoteId: id(10) }, ports), 'unavailable')
    assert.equal(await attestSealedPdf(scope, postgresPdfAttestation(tx, async () => {
      await db.query('update myllo_v1.quote_revision set snapshot = $1::jsonb where workspace_id = $2 and id = $3', [
        JSON.stringify({ ...snapshot, title: 'Nuovo testo' }), scope.workspaceId, scope.revisionId,
      ])
      return readPdf()
    })), 'stale')
    assert.equal((await db.query('select 1 from myllo_v1.publication_attestation')).rows.length, 0)
    await db.query('update myllo_v1.quote_revision set snapshot = $1::jsonb where workspace_id = $2 and id = $3', [
      JSON.stringify(snapshot), scope.workspaceId, scope.revisionId,
    ])

    assert.equal(await attestSealedPdf(scope, ports), 'verified')
    assert.equal(await attestSealedPdf(scope, ports), 'verified')
    const rows = await db.query('select sealed_version, pdf_sha256 from myllo_v1.publication_attestation')
    assert.deepEqual(rows.rows, [{ sealed_version: 'version-a', pdf_sha256: sha256 }])

    assert.equal(await attestSealedPdf(scope, postgresPdfAttestation(tx, async () => {
      await db.query('update myllo_v1.workspace set recovery_epoch = $1 where id = $2', [id(11), scope.workspaceId])
      return readPdf()
    })), 'stale')
    assert.equal(await attestSealedPdf(scope, ports), 'unavailable')
    const restoredScope = { ...scope, recoveryEpoch: id(11) }
    assert.equal(await attestSealedPdf(restoredScope, postgresPdfAttestation(tx, async () => {
      await db.query("update myllo_v1.artifact set state = 'tombstoned' where workspace_id = $1 and id = $2", [scope.workspaceId, document])
      return readPdf()
    })), 'stale')
  } finally { await db.close() }
})
