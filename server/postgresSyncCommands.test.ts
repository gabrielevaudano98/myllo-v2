import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { postgresSyncCommands } from './postgresSyncCommands.ts'
import { postgresSyncFeed } from './postgresSyncFeed.ts'
import type { RunTransaction } from './postgresWorkspace.ts'
import type { SyncPartyBatch, SyncPartyCommand, SyncWireReceipt, SyncWriteResult } from './syncCommands.ts'
import { createSyncWriteLeaseCodec } from './syncWriteLease.ts'
import { syncWriteApi } from './syncWriteApi.ts'
import type { VerifiedSession } from './workspace.ts'

const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`
const workspaceId = id(1), otherWorkspaceId = id(2), epoch = id(3), oldEpoch = id(4), deviceId = id(5), otherDeviceId = id(6)
const issuedAt = Date.UTC(2026, 0, 1)
const owner: VerifiedSession = { workspaceId, issuer: 'https://auth.example.invalid', subject: 'a', expiresAt: issuedAt + 60_000 }

function receipts(result: SyncWriteResult): readonly SyncWireReceipt[] {
  if (result.kind !== 'applied') assert.fail(`Expected receipts from writer, got ${result.kind}`)
  return result.receipts
}

test('PostgreSQL applica i comandi cliente con ricevute, fusione per campo e feed atomico', async () => {
  const db = await PGlite.create()
  try {
    for (const migration of ['reference.sql', '007-sync-feed-receipts.sql']) {
      await db.exec(await readFile(new URL(`./schema/${migration}`, import.meta.url), 'utf8'))
    }
    await db.query('insert into myllo_v1.workspace (id,recovery_epoch) values ($1,$3),($2,$3)', [workspaceId, otherWorkspaceId, epoch])
    await db.query('insert into myllo_v1.principal values ($1),($2)', [id(10), id(11)])
    await db.query("insert into myllo_v1.login_identity values ($1,'a',$2),($1,'alternate',$2),($1,'b',$3)",
      [owner.issuer, id(10), id(11)])
    await db.query("insert into myllo_v1.workspace_member (workspace_id,principal_id,role) values ($1,$2,'owner'),($3,$4,'owner')",
      [workspaceId, id(10), otherWorkspaceId, id(11)])
    await db.exec(`
      create role myllo_test_commands nologin nobypassrls;
      grant usage on schema myllo_v1 to myllo_test_commands;
      grant select on myllo_v1.workspace,myllo_v1.workspace_member,myllo_v1.login_identity to myllo_test_commands;
      grant update (last_change) on myllo_v1.workspace to myllo_test_commands;
      grant update (revoked_at) on myllo_v1.workspace_member to myllo_test_commands;
      grant update (principal_id) on myllo_v1.login_identity to myllo_test_commands;
      grant select,insert,update on myllo_v1.domain_record,myllo_v1.record_field_version to myllo_test_commands;
      grant select,insert on myllo_v1.command_receipt,myllo_v1.change_commit,myllo_v1.change_event to myllo_test_commands;
    `)
    const run: RunTransaction = work => db.transaction(async tx => {
      await tx.exec('set local role myllo_test_commands')
      return work(tx)
    })
    let now = issuedAt + 1
    const lease = createSyncWriteLeaseCodec(new Uint8Array(32).fill(5))
    const { writeLease } = lease.issue({ ...owner, recoveryEpoch: epoch, deviceId }, issuedAt, 100)
    const apply = postgresSyncCommands(run, lease, () => now)
    const batch = (...commands: SyncPartyCommand[]): SyncPartyBatch => ({ recoveryEpoch: epoch, deviceId, commands })
    const create = (op: number, record: number, name: string, dependsOn?: string[]): SyncPartyCommand =>
      ({ opId: id(op), kind: 'record.create', schemaVersion: 1, writeLease,
        ...(dependsOn ? { dependsOn } : {}),
        record: { entity: 'party', id: id(record), version: 0, data: { name } } })
    const patch = (op: number, baseVersion: number, path: string, value: string): SyncPartyCommand => ({
      opId: id(op), kind: 'record.patch', schemaVersion: 1, writeLease, entity: 'party',
      id: id(90), baseVersion, edits: [{ path, value }],
    })
    const created = create(20, 90, 'Cliente')
    const onlyName = [{ opId: id(20), status: 'applied', committedThrough: '1' }]
    const handle = syncWriteApi({
      verifySession: async () => owner, applyCommands: apply, writeLeases: lease, browserOrigins: new Set(), clock: () => now,
      authorizeDevice: async (_account, candidate) => candidate.deviceId === deviceId ? 'authorized' : 'not_authorized',
    })
    const submit = (body: SyncPartyBatch) => handle(new Request('https://fixture.invalid/v1/sync/commands', {
      method: 'POST', headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, origin: { kind: 'workspace' } }),
    }))
    const first = await submit(batch(created))
    assert.equal(first.status, 200)
    assert.deepEqual(await first.json(), { receipts: onlyName })
    const replay = await submit(batch(created))
    assert.equal(replay.status, 200)
    assert.deepEqual(await replay.json(), { receipts: onlyName })
    assert.deepEqual(await apply(owner, { ...batch(created), recoveryEpoch: oldEpoch }), { kind: 'stale_epoch' })
    assert.deepEqual(await apply({ ...owner, workspaceId: otherWorkspaceId }, batch(created)), { kind: 'not_authorized' })
    for (const [session, repeated] of [
      [owner, { ...batch(created), deviceId: otherDeviceId }],
      [{ ...owner, subject: 'alternate' }, batch(created)],
      [owner, batch(create(20, 90, 'Altro nome'))],
    ] as const) {
      assert.deepEqual(receipts(await apply(session, repeated)),
        [{ opId: id(20), status: 'rejected', code: 'OP_ID_REUSED' }])
    }

    assert.deepEqual(receipts(await apply(owner, batch(
      patch(21, 1, '/email', 'cliente@example.invalid'), patch(22, 1, '/phone', '+3900000'),
      patch(23, 1, '/email', 'diverso@example.invalid'), patch(24, 1, '/email', 'cliente@example.invalid'),
      patch(25, 3, '/name', ' '),
    ))), [
      { opId: id(21), status: 'applied', committedThrough: '2' },
      { opId: id(22), status: 'applied', committedThrough: '3' },
      { opId: id(23), status: 'conflict', code: 'VERSION_CONFLICT',
        conflicts: [{ path: '/email', serverVersion: 3, entity: 'party', id: id(90) }] },
      { opId: id(24), status: 'applied', committedThrough: '3' },
      { opId: id(25), status: 'rejected', code: 'INVALID_COMMAND' },
    ])

    const predecessor = create(30, 100, 'Dipendenza')
    const dependent = create(31, 101, 'Cliente dipendente', [id(30)])
    assert.deepEqual(receipts(await apply(owner, batch(dependent))),
      [{ opId: id(31), status: 'dependency_pending', code: 'DEPENDENCY_PENDING' }])
    assert.deepEqual(receipts(await apply(owner, batch(predecessor, dependent))), [
      { opId: id(30), status: 'applied', committedThrough: '4' },
      { opId: id(31), status: 'applied', committedThrough: '5' },
    ])

    // The dependency ledger is scope-bound even when the owner has another login.
    const alternate = { ...owner, subject: 'alternate' }
    const alternateLease = lease.issue({ ...alternate, recoveryEpoch: epoch, deviceId }, issuedAt, 100)
    assert.deepEqual(receipts(await apply(alternate, batch({
      ...create(32, 102, 'Altra identità', [id(30)]), writeLease: alternateLease.writeLease,
    }))), [{ opId: id(32), status: 'dependency_pending', code: 'DEPENDENCY_PENDING' }])

    const read = postgresSyncFeed(run)
    const page = await read(owner, null, 100)
    if (page.kind !== 'page') assert.fail(`Expected feed page, got ${page.kind}`)
    assert.equal(page.sequence, '5')
    assert.deepEqual(page.groups.map(group => group.commitId), [20, 21, 22, 30, 31].map(id))
    assert.deepEqual(page.groups[2].events, [{ kind: 'record', sequence: '3',
      record: { entity: 'party', id: id(90), version: 3,
        data: { name: 'Cliente', email: 'cliente@example.invalid', phone: '+3900000' } } }])

    const interrupted: RunTransaction = work => run(tx => work({
      query(sql, values) {
        if (sql.includes('insert into myllo_v1.change_event') && values?.[2] === id(40)) throw new Error('injected feed failure')
        return tx.query(sql, values)
      },
    }))
    const alreadyCommitted = create(43, 113, 'Da conservare')
    const missing = create(40, 110, 'Da ripetere')
    const notAttempted = create(44, 114, 'Dopo il guasto')
    const interruptedBatch = batch(alreadyCommitted, missing, notAttempted)
    await assert.rejects(postgresSyncCommands(interrupted, lease, () => now)(owner, interruptedBatch), /injected feed failure/)
    assert.deepEqual((await db.query('select committed_through::text as sequence from myllo_v1.command_receipt where operation_id = $1', [id(43)])).rows,
      [{ sequence: '6' }])
    assert.deepEqual((await db.query('select operation_id from myllo_v1.command_receipt where operation_id = $1', [id(40)])).rows, [])
    assert.deepEqual((await db.query('select id from myllo_v1.domain_record where id = $1', [id(110)])).rows, [])
    assert.deepEqual((await db.query('select operation_id from myllo_v1.change_commit where operation_id = $1', [id(40)])).rows, [])
    assert.deepEqual((await db.query('select operation_id from myllo_v1.command_receipt where operation_id = $1', [id(44)])).rows, [])
    assert.deepEqual(receipts(await apply(owner, interruptedBatch)), [
      { opId: id(43), status: 'applied', committedThrough: '6' },
      { opId: id(40), status: 'applied', committedThrough: '7' },
      { opId: id(44), status: 'applied', committedThrough: '8' },
    ])

    const expiresDuringWrite: RunTransaction = work => run(tx => work({
      async query<T>(sql: string, values?: unknown[]) {
        const result = await tx.query<T>(sql, values)
        if (sql.includes('update myllo_v1.workspace set last_change')) now = owner.expiresAt
        return result
      },
    }))
    const unfinished = create(42, 112, 'Sessione scaduta')
    await assert.rejects(postgresSyncCommands(expiresDuringWrite, lease, () => now)(owner, batch(unfinished)), { status: 401 })
    assert.deepEqual((await db.query('select operation_id from myllo_v1.command_receipt where operation_id = $1', [id(42)])).rows, [])
    assert.deepEqual((await db.query('select id from myllo_v1.domain_record where id = $1', [id(112)])).rows, [])

    now = issuedAt + 1
    const expiresWhileWaiting: RunTransaction = work => run(tx => work({
      async query<T>(sql: string, values?: unknown[]) {
        const result = await tx.query<T>(sql, values)
        if (sql.includes('for update of w')) now = owner.expiresAt
        return result
      },
    }))
    await assert.rejects(postgresSyncCommands(expiresWhileWaiting, lease, () => now)(owner, batch(created)), { status: 401 })

    now = issuedAt + 100
    assert.deepEqual(receipts(await apply(owner, batch(created, create(41, 111, 'Lease scaduta')))), [
      ...onlyName, { opId: id(41), status: 'reconciliation_required', code: 'RECONCILIATION_REQUIRED' },
    ])
    await db.query('update myllo_v1.workspace_member set revoked_at = now() where workspace_id = $1', [workspaceId])
    assert.deepEqual(await apply(owner, batch(created)), { kind: 'not_authorized' })
  } finally { await db.close() }
})
