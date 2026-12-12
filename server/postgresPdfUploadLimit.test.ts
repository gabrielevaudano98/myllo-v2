import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { postgresPdfUploadLimit } from './postgresPdfUploadLimit.ts'
import type { RunTransaction } from './postgresWorkspace.ts'
import type { Workspace } from './workspace.ts'

const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`
const owner: Workspace = { workspaceId: id(1), recoveryEpoch: id(2), role: 'owner' }
const other: Workspace = { workspaceId: id(3), recoveryEpoch: id(4), role: 'owner' }

test('la quota è condivisa fra istanze, separata per azione e non cresce dopo un rifiuto', async () => {
  const db = await PGlite.create()
  try {
    for (const migration of ['reference.sql', '003-pdf-upload-reservations.sql', '005-pdf-upload-rate-limits.sql']) {
      await db.exec(await readFile(new URL(`./schema/${migration}`, import.meta.url), 'utf8'))
    }
    await db.query('insert into myllo_v1.workspace (id, recovery_epoch) values ($1,$2),($3,$4)',
      [owner.workspaceId, owner.recoveryEpoch, other.workspaceId, other.recoveryEpoch])

    const transaction: RunTransaction = work => db.transaction(async connection => {
      await connection.exec('set local role myllo_pdf_sealer')
      return work(connection)
    })
    await assert.rejects(transaction(connection => connection.query('select 1 from myllo_v1.pdf_upload_quota')), { code: '42501' })
    assert.deepEqual((await transaction(connection => connection.query(
      'select myllo_v1.consume_pdf_upload_quota($1,$2,$3) as delay', [owner.workspaceId, owner.recoveryEpoch, 'reserve'],
    ))).rows, [{ delay: -1 }])

    const first = postgresPdfUploadLimit(transaction)
    const second = postgresPdfUploadLimit(transaction)
    assert.deepEqual(await Promise.all([
      first(owner, 'reserve'), second(owner, 'reserve'), first(owner, 'reserve'), second(owner, 'reserve'),
    ]), [null, null, null, null])

    const currentQuota = async () => (await db.query(
      'select scheduled_at from myllo_v1.pdf_upload_quota where workspace_id = $1 and operation_kind = $2',
      [owner.workspaceId, 'reserve'],
    )).rows[0]
    const full = await currentQuota()
    const wait = await second(owner, 'reserve')
    assert.ok(typeof wait === 'number' && wait >= 1 && wait <= 5)
    assert.deepEqual(await currentQuota(), full)
    assert.equal(await first(other, 'reserve'), null)

    assert.deepEqual(await Promise.all(Array.from({ length: 8 }, () => second(owner, 'complete'))), Array(8).fill(null))
    const completeWait = await first(owner, 'complete')
    assert.ok(typeof completeWait === 'number' && completeWait >= 1 && completeWait <= 2)

    await db.query("update myllo_v1.pdf_upload_quota set scheduled_at = clock_timestamp() - interval '1 minute' where workspace_id = $1 and operation_kind = 'reserve'", [owner.workspaceId])
    assert.equal(await first(owner, 'reserve'), null)
    await db.query('update myllo_v1.workspace set recovery_epoch = $1 where id = $2', [id(5), owner.workspaceId])
    assert.equal(await first(owner, 'reserve'), 'stale')
    const rows = await db.query<{ count: number }>('select count(*)::integer as count from myllo_v1.pdf_upload_quota')
    assert.equal(rows.rows[0]?.count, 3)
  } finally { await db.close() }
})
