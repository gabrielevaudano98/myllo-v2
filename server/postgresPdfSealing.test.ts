import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { sealUploadedPdf } from './pdfSealing.ts'
import { postgresPdfSealing } from './postgresPdfSealing.ts'
import type { RunTransaction } from './postgresWorkspace.ts'

const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`
const scope = { workspaceId: id(1), documentId: id(2), recoveryEpoch: id(3) }
const bytes = Buffer.from('%PDF-1.7\nSynthetic fixture\n%%EOF')
const sha256 = createHash('sha256').update(bytes).digest('hex')

test('PostgreSQL riserva il PDF in un’epoca e conferma in modo idempotente il sigillo corrente', async () => {
  const db = await PGlite.create()
  try {
    for (const migration of ['reference.sql', '003-pdf-upload-reservations.sql']) {
      await db.exec(await readFile(new URL(`./schema/${migration}`, import.meta.url), 'utf8'))
    }
    await db.query('insert into myllo_v1.workspace (id, recovery_epoch) values ($1,$2),($3,$4)',
      [scope.workspaceId, scope.recoveryEpoch, id(4), id(5)])
    const transaction: RunTransaction = work => db.transaction(async connection => {
      await connection.exec('set local role myllo_pdf_sealer')
      return work(connection)
    })
    await assert.rejects(transaction(connection => connection.query('select 1 from myllo_v1.artifact')), { code: '42501' })
    assert.deepEqual((await transaction(connection => connection.query(
      'select myllo_v1.reserve_pdf_upload($1,$2,$3,$4,$5) as reserved',
      [scope.workspaceId, scope.documentId, scope.recoveryEpoch, sha256, bytes.length],
    ))).rows, [{ reserved: false }])

    const staged = new Map<string, Uint8Array>()
    const sealed = new Map<string, Uint8Array>()
    const service = postgresPdfSealing(transaction, {
      readStagedPdf: async key => staged.has(key) ? { bytes: staged.get(key)!, mediaType: 'application/pdf' } : null,
      findSealedVersion: async identity => sealed.has(identity.key) ? 'v1' : null,
      createSealedPdf: async (identity, body) => {
        if (!sealed.has(identity.key)) sealed.set(identity.key, new Uint8Array(body))
        return 'v1'
      },
      readSealedPdf: async identity => sealed.has(identity.key) ? { version: 'v1', bytes: sealed.get(identity.key)! } : null,
    })

    assert.equal(await service.reserve({ ...scope, workspaceId: id(4) }, sha256, bytes.length), false)
    assert.deepEqual(await Promise.all([
      service.reserve(scope, sha256, bytes.length),
      service.reserve(scope, sha256, bytes.length),
    ]), [true, true])
    assert.equal(await service.reserve(scope, 'a'.repeat(64), bytes.length), false)
    const reservation = await service.ports.loadReservation(scope)
    assert.ok(reservation)
    assert.equal(reservation.state, 'awaiting_bytes')
    assert.equal(await sealUploadedPdf(scope, service.ports), 'awaiting_bytes')
    staged.set(reservation.stagingKey, bytes)

    assert.deepEqual(await Promise.all([sealUploadedPdf(scope, service.ports), sealUploadedPdf(scope, service.ports)]),
      ['sealed', 'sealed'])
    staged.clear()
    assert.equal(await sealUploadedPdf(scope, service.ports), 'sealed')
    assert.equal(sealed.size, 1)
    assert.deepEqual((await db.query('select state, sealed_version from myllo_v1.artifact')).rows,
      [{ state: 'verified', sealed_version: 'v1' }])

    const next = { ...scope, documentId: id(6) }
    assert.equal(await service.reserve(next, sha256, bytes.length), true)
    const pending = await service.ports.loadReservation(next)
    assert.ok(pending)
    staged.set(pending.stagingKey, bytes)
    const invalidated = await sealUploadedPdf(next, {
      ...service.ports,
      readSealedPdf: async (identity, maxBytes) => {
        await db.query('update myllo_v1.workspace set recovery_epoch = $1 where id = $2', [id(7), next.workspaceId])
        return service.ports.readSealedPdf(identity, maxBytes)
      },
    })
    assert.equal(invalidated, 'stale')
    assert.equal(await sealUploadedPdf(next, service.ports), 'unavailable')
    const afterRestore = { ...next, recoveryEpoch: id(7) }
    assert.equal(await service.reserve(afterRestore, sha256, bytes.length), false)
    assert.equal(await service.ports.loadReservation(afterRestore), null)
    const newReservation = { ...afterRestore, documentId: id(8) }
    const beforeRestoreKey = `staging/pdf/${scope.workspaceId}/${scope.recoveryEpoch}/${newReservation.documentId}`
    staged.set(beforeRestoreKey, bytes)
    assert.equal(await service.reserve(newReservation, sha256, bytes.length), true)
    const recovered = await service.ports.loadReservation(newReservation)
    assert.equal(recovered?.stagingKey, `staging/pdf/${scope.workspaceId}/${newReservation.recoveryEpoch}/${newReservation.documentId}`)
    assert.equal(await sealUploadedPdf(newReservation, service.ports), 'awaiting_bytes')

    await assert.rejects(db.query('update myllo_v1.artifact set reservation_recovery_epoch = $1 where id = $2', [
      id(7), next.documentId,
    ]), { code: '23514' })
  } finally { await db.close() }
})
