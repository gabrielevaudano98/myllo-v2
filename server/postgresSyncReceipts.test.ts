import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'

const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`
const workspaceId = id(1), otherWorkspaceId = id(2), epoch = id(3), otherEpoch = id(4)
const fingerprint = 'a'.repeat(64)
type Queryable = Pick<PGlite, 'query'>

function recordReceipt(db: Queryable, operationId: string, status: string | null, through: number | null,
  family = 'sync') {
  const receipt = {
    opId: operationId,
    ...(status !== null ? { status } : {}),
    ...(through !== null ? { committedThrough: String(through) } : {}),
  }
  return db.query(`
    insert into myllo_v1.command_receipt
      (workspace_id, recovery_epoch, operation_id, operation_family, request_hash, receipt, committed_through)
    values ($1,$2,$3,$4,$5,$6,$7)
  `, [workspaceId, epoch, operationId, family, fingerprint, receipt, through])
}

function recordGroup(db: Queryable, operationId: string, through: number, workspace = workspaceId, generation = epoch) {
  return db.query(`
    insert into myllo_v1.change_commit (workspace_id, recovery_epoch, operation_id, first_sequence, through_sequence)
    values ($1,$2,$3,$4,$4)
  `, [workspace, generation, operationId, through])
}

test('il feed associa ogni gruppo alla ricevuta applicata dello stesso spazio, epoca, operazione e confine', async () => {
  const db = await PGlite.create()
  const apply = async (name: string) => db.exec(await readFile(new URL(`./schema/${name}`, import.meta.url), 'utf8'))
  try {
    await apply('reference.sql')
    await apply('003-pdf-upload-reservations.sql')
    await apply('004-pdf-upload-claims.sql')
    await db.query('insert into myllo_v1.workspace (id, recovery_epoch) values ($1,$2),($3,$4)',
      [workspaceId, epoch, otherWorkspaceId, otherEpoch])

    const claim = (operation: string, family: string) => db.transaction(async connection => {
      await connection.exec('set local role myllo_pdf_sealer')
      await connection.query("select set_config('app.workspace_id', $1, true)", [workspaceId])
      return connection.query<{ result: string }>(
        'select myllo_v1.claim_pdf_upload_operation($1,$2,$3,$4,$5) as result',
        [workspaceId, epoch, operation, family, fingerprint],
      )
    })
    assert.deepEqual((await claim(id(5), 'pdf_upload_reserve')).rows, [{ result: 'accepted' }])
    await apply('007-sync-feed-receipts.sql')
    assert.deepEqual((await claim(id(5), 'pdf_upload_reserve')).rows, [{ result: 'accepted' }])
    assert.deepEqual((await claim(id(6), 'pdf_upload_complete')).rows, [{ result: 'accepted' }])

    for (const operation of [id(5), id(6)]) {
      await assert.rejects(db.transaction(connection => recordGroup(connection, operation, 1)), {
        code: '23503', constraint: 'change_commit_applied_receipt',
      })
    }

    await recordReceipt(db, id(7), 'applied', 0)
    const operation = id(8)
    await db.transaction(async connection => {
      await recordGroup(connection, operation, 1)
      await recordReceipt(connection, operation, 'applied', 1)
    })
    assert.deepEqual((await db.query('select operation_id from myllo_v1.change_commit')).rows,
      [{ operation_id: operation }])

    await recordReceipt(db, id(9), 'applied', 2)
    await assert.rejects(db.transaction(connection => recordGroup(connection, id(9), 3)), {
      code: '23503', constraint: 'change_commit_applied_receipt',
    })
    await assert.rejects(db.transaction(connection => recordGroup(connection, id(9), 2, otherWorkspaceId)), { code: '23503' })
    await assert.rejects(db.transaction(connection => recordGroup(connection, id(9), 2, workspaceId, otherEpoch)), { code: '23503' })

    await recordReceipt(db, id(10), 'conflict', null)
    await assert.rejects(db.transaction(connection => recordGroup(connection, id(10), 2)), {
      code: '23503', constraint: 'change_commit_applied_receipt',
    })
    for (const status of ['conflict', 'rejected', 'claimed', null]) {
      await assert.rejects(recordReceipt(db, id(11), status, 2), {
        code: '23514', constraint: 'command_receipt_feed_requires_applied',
      })
    }
    for (const family of ['pdf_upload_reserve', 'pdf_upload_complete']) {
      await assert.rejects(recordReceipt(db, id(11), 'applied', 2, family), {
        code: '23514', constraint: 'command_receipt_pdf_claim_has_no_feed',
      })
    }
    await recordGroup(db, id(9), 2)
  } finally { await db.close() }
})

test('la migrazione rifiuta gruppi preesistenti senza ricevuta applicata e conserva i dati', async () => {
  const db = await PGlite.create()
  try {
    await db.exec(await readFile(new URL('./schema/reference.sql', import.meta.url), 'utf8'))
    await db.query('insert into myllo_v1.workspace (id, recovery_epoch) values ($1,$2)', [workspaceId, epoch])
    const operation = id(5)
    await recordReceipt(db, operation, 'claimed', null, 'pdf_upload_reserve')
    await recordGroup(db, operation, 1)
    const migration = await readFile(new URL('./schema/007-sync-feed-receipts.sql', import.meta.url), 'utf8')
    await assert.rejects(db.exec(migration), { code: '23503', constraint: 'change_commit_applied_receipt' })
    await db.exec('rollback')
    assert.deepEqual((await db.query('select operation_id from myllo_v1.change_commit')).rows,
      [{ operation_id: operation }])
    assert.deepEqual((await db.query("select conname from pg_constraint where conname = 'command_receipt_feed_boundary'")).rows, [])
  } finally { await db.close() }
})
