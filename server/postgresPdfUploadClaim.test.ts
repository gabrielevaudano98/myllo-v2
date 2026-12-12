import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { pdfUploadApi } from './pdfUploadApi.ts'
import { postgresPdfSealing } from './postgresPdfSealing.ts'
import { postgresPdfUploadClaim } from './postgresPdfUploadClaim.ts'
import { postgresPdfUploadLimit } from './postgresPdfUploadLimit.ts'
import type { RunTransaction } from './postgresWorkspace.ts'

const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`
const workspaceId = id(1), documentId = id(2), epoch = id(3)
const site = 'https://app.myllo.example', storage = 'https://storage.myllo.example'
const bytes = Buffer.from('%PDF-1.7\nSynthetic fixture\n%%EOF')
const sha256 = createHash('sha256').update(bytes).digest('hex')

test('le chiavi HTTP persistono senza URL firmati e restano vincolate all’operazione e all’epoca', async () => {
  const db = await PGlite.create()
  try {
    for (const migration of ['reference.sql', '003-pdf-upload-reservations.sql', '004-pdf-upload-claims.sql', '005-pdf-upload-rate-limits.sql']) {
      await db.exec(await readFile(new URL(`./schema/${migration}`, import.meta.url), 'utf8'))
    }
    await db.query('insert into myllo_v1.workspace (id, recovery_epoch) values ($1,$2),($3,$4)',
      [workspaceId, epoch, id(10), id(11)])
    const transaction: RunTransaction = work => db.transaction(async connection => {
      await connection.exec('set local role myllo_pdf_sealer')
      return work(connection)
    })
    await assert.rejects(transaction(connection => connection.query('select 1 from myllo_v1.command_receipt')), { code: '42501' })
    assert.deepEqual((await transaction(connection => connection.query(
      'select myllo_v1.claim_pdf_upload_operation($1,$2,$3,$4,$5) as claim',
      [workspaceId, epoch, id(4), 'pdf_upload_complete', sha256],
    ))).rows, [{ claim: 'stale' }])

    const claimOperation = postgresPdfUploadClaim(transaction)
    let recoveryEpoch = epoch
    let staged = false
    const repository = postgresPdfSealing(transaction, {
      findSealedVersion: async () => null,
      readStagedPdf: async () => staged ? { mediaType: 'application/pdf', bytes } : null,
      createSealedPdf: async () => 'version-fixture',
      readSealedPdf: async () => ({ version: 'version-fixture', bytes }),
    })
    const api = pdfUploadApi({
      clock: () => 10_000,
      verifySession: async () => ({ issuer: 'fixture', subject: 'owner', workspaceId, expiresAt: 60_000 }),
      findOwnedWorkspace: async () => ({ workspaceId, recoveryEpoch, role: 'owner' }),
      browserOrigins: new Set([site]),
      storageOrigins: new Set([storage]),
      repository,
      claimOperation,
      limit: postgresPdfUploadLimit(transaction),
      signStagingPut: async () => ({
        uploadUrl: `${storage}/temporary?signature=fixture`,
        requiredHeaders: { 'content-type': 'application/pdf' },
      }),
    })
    const request = (path: string, operationId: string, body: unknown) => new Request(site + path, {
      method: 'POST',
      headers: {
        origin: site, 'content-type': 'application/json',
        'idempotency-key': operationId, 'x-myllo-recovery-epoch': recoveryEpoch,
      },
      body: JSON.stringify(body),
    })

    const origin = { kind: 'workspace' }
    const document = { documentId, sha256, bytes: bytes.length, mediaType: 'application/pdf' }
    const completePath = `/v1/documents/${documentId}/complete`
    assert.equal((await api(request('/v1/documents', id(4), { origin, document }))).status, 201)
    assert.equal((await api(request('/v1/documents', id(4), { document, origin }))).status, 201)
    assert.equal((await api(request('/v1/documents', id(4), { origin, document: { ...document, documentId: id(8) } }))).status, 409)
    assert.equal((await api(request(completePath, id(4), { origin }))).status, 409)
    assert.deepEqual(await (await api(request(completePath, id(5), { origin }))).json(),
      { id: documentId, sha256, state: 'awaiting_bytes' })

    staged = true
    assert.deepEqual(await (await api(request(completePath, id(5), { origin }))).json(),
      { id: documentId, sha256, state: 'verified' })
    const rows = await db.query('select operation_family as family, receipt from myllo_v1.command_receipt order by operation_id')
    assert.deepEqual(rows.rows, [
      { family: 'pdf_upload_reserve', receipt: { status: 'claimed' } },
      { family: 'pdf_upload_complete', receipt: { status: 'claimed' } },
    ])

    const operation = { kind: 'complete', workspaceId, documentId, recoveryEpoch, idempotencyKey: id(5) } as const
    recoveryEpoch = id(6)
    await db.query('update myllo_v1.workspace set recovery_epoch = $1 where id = $2', [recoveryEpoch, workspaceId])
    assert.equal(await claimOperation(operation), 'stale')
    assert.equal(await claimOperation({ ...operation, recoveryEpoch }), 'conflict')
    assert.equal(await claimOperation({ ...operation, workspaceId: id(10), recoveryEpoch: id(11) }), 'accepted')

    await db.query(`
      insert into myllo_v1.command_receipt (workspace_id, operation_id, recovery_epoch, operation_family, request_hash, receipt)
      values ($1,$2,$3,'sync',$4,'{}')
    `, [workspaceId, id(12), recoveryEpoch, sha256])
    assert.equal(await claimOperation({ ...operation, idempotencyKey: id(12), recoveryEpoch }), 'conflict')
  } finally { await db.close() }
})
