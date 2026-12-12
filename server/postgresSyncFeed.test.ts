import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { postgresSyncFeed } from './postgresSyncFeed.ts'
import type { RunTransaction } from './postgresWorkspace.ts'
import { syncFeedApi } from './syncFeedApi.ts'
import { createSyncFeedCursorCodec } from './syncFeedCursor.ts'
import type { VerifiedSession } from './workspace.ts'

const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`
const workspaceId = id(1), otherWorkspaceId = id(2), epoch = id(3), oldEpoch = id(4)
const owner: VerifiedSession = { workspaceId, issuer: 'https://auth.example.invalid', subject: 'a', expiresAt: Date.now() + 60_000 }

function event(sequence: string, extra?: string) {
  return {
    kind: 'record', sequence,
    record: { entity: 'draft', id: id(90), version: 1, data: { quoteId: id(91), quoteType: 'interior', currency: 'EUR', rooms: [], lines: [] } },
    ...(extra === undefined ? {} : { fixtureExtra: extra }),
  }
}

test('legge dal feed isolato per titolare, a gruppi interi e con ripresa nel range conservato', async () => {
  const db = await PGlite.create()
  try {
    for (const migration of ['reference.sql', '007-sync-feed-receipts.sql']) {
      await db.exec(await readFile(new URL(`./schema/${migration}`, import.meta.url), 'utf8'))
    }
    await db.query('insert into myllo_v1.workspace (id, recovery_epoch, last_change) values ($1,$3,3),($2,$3,1)',
      [workspaceId, otherWorkspaceId, epoch])
    await db.query('insert into myllo_v1.principal (id) values ($1),($2)', [id(10), id(11)])
    await db.query("insert into myllo_v1.login_identity values ($1,'a',$2),($1,'b',$3)",
      [owner.issuer, id(10), id(11)])
    await db.query("insert into myllo_v1.workspace_member (workspace_id,principal_id,role) values ($1,$2,'owner'),($3,$4,'owner')",
      [workspaceId, id(10), otherWorkspaceId, id(11)])

    const addGroup = (workspace: string, operation: string, first: string, last: string, events: ReturnType<typeof event>[]) =>
      db.transaction(async tx => {
        await tx.query(`insert into myllo_v1.command_receipt
          (workspace_id,recovery_epoch,operation_id,operation_family,request_hash,receipt,committed_through)
          values ($1,$2,$3,'sync',$4,'{"status":"applied"}',$5)`, [workspace, epoch, operation, 'f'.repeat(64), last])
        await tx.query(`insert into myllo_v1.change_commit
          (workspace_id,recovery_epoch,operation_id,first_sequence,through_sequence)
          values ($1,$2,$3,$4,$5)`, [workspace, epoch, operation, first, last])
        for (const entry of events) {
          await tx.query('insert into myllo_v1.change_event (workspace_id,recovery_epoch,operation_id,sequence,event) values ($1,$2,$3,$4,$5)',
            [workspace, epoch, operation, entry.sequence, entry])
        }
      })

    await addGroup(workspaceId, id(20), '1', '2', [event('1'), event('2')])
    await addGroup(workspaceId, id(21), '3', '3', [event('3')])
    await addGroup(otherWorkspaceId, id(22), '1', '1', [event('1', 'altra attività')])
    await db.exec(`
      create role myllo_test_feed nologin nobypassrls;
      grant usage on schema myllo_v1 to myllo_test_feed;
      grant select on myllo_v1.workspace,myllo_v1.workspace_member,myllo_v1.login_identity,myllo_v1.change_commit,myllo_v1.change_event to myllo_test_feed;
    `)
    const run: RunTransaction = work => db.transaction(async tx => {
      await tx.exec('set local role myllo_test_feed')
      return work(tx)
    })
    const read = postgresSyncFeed(run)
    const cursor = { workspaceId, recoveryEpoch: epoch, sequence: '2' }

    assert.deepEqual(await read(owner, null, 1), { kind: 'page', recoveryEpoch: epoch, sequence: '2', hasMore: true,
      groups: [{ commitId: id(20), firstSequence: '1', throughSequence: '2', events: [event('1'), event('2')] }] })
    assert.deepEqual(await read(owner, cursor, 1), { kind: 'page', recoveryEpoch: epoch, sequence: '3', hasMore: false,
      groups: [{ commitId: id(21), firstSequence: '3', throughSequence: '3', events: [event('3')] }] })
    assert.deepEqual(await read(owner, { ...cursor, sequence: '3' }, 100),
      { kind: 'page', recoveryEpoch: epoch, sequence: '3', hasMore: false, groups: [] })

    const cursors = createSyncFeedCursorCodec(Buffer.alloc(32, 4))
    const handle = syncFeedApi({ verifySession: async () => owner, readFeed: read, cursors, browserOrigins: new Set() })
    const get = (params: string) => handle(new Request('https://fixture.invalid/v1/sync/changes?' + params, {
      headers: { authorization: 'Bearer fixture' },
    }))
    const first = await get('limit=1')
    assert.equal(first.status, 200)
    const firstPage = await first.json()
    assert.equal(firstPage.hasMore, true)
    assert.deepEqual(firstPage.groups.map(({ commitId }: { commitId: string }) => commitId), [id(20)])
    assert.deepEqual(cursors.decode(firstPage.nextCursor), cursor)
    const second = await get('cursor=' + firstPage.nextCursor + '&limit=1')
    assert.equal(second.status, 200)
    const secondPage = await second.json()
    assert.equal(secondPage.hasMore, false)
    assert.deepEqual(secondPage.groups.map(({ commitId }: { commitId: string }) => commitId), [id(21)])
    assert.deepEqual(cursors.decode(secondPage.nextCursor), { ...cursor, sequence: '3' })

    for (const invalid of [{ ...cursor, sequence: '1' }, { ...cursor, sequence: '4' },
      { ...cursor, workspaceId: otherWorkspaceId }]) {
      assert.deepEqual(await read(owner, invalid, 1), { kind: 'invalid_cursor' })
    }
    assert.deepEqual(await read(owner, { ...cursor, recoveryEpoch: oldEpoch }, 1),
      { kind: 'bootstrap_required', recoveryEpoch: epoch })
    assert.deepEqual(await read({ ...owner, workspaceId: otherWorkspaceId }, null, 1), { kind: 'not_authorized' })

    await db.query('update myllo_v1.workspace set first_retained_change = 3 where id = $1', [workspaceId])
    assert.deepEqual(await read(owner, null, 1), { kind: 'bootstrap_required', recoveryEpoch: epoch })
    assert.deepEqual(await read(owner, { ...cursor, sequence: '1' }, 1), { kind: 'bootstrap_required', recoveryEpoch: epoch })
    assert.equal((await read(owner, cursor, 100)).kind, 'page')
    assert.equal((await get('cursor=' + cursors.encode({ ...cursor, sequence: '1' }))).status, 410)

    // Test a valid bigint boundary above Number.MAX_SAFE_INTEGER after retention.
    const big = '9007199254740993'
    await addGroup(workspaceId, id(23), big, big, [event(big)])
    await db.query('update myllo_v1.workspace set first_retained_change = $2, last_change = $2 where id = $1', [workspaceId, big])
    assert.deepEqual(await read(owner, { ...cursor, sequence: '9007199254740992' }, 1),
      { kind: 'page', recoveryEpoch: epoch, sequence: big, hasMore: false,
        groups: [{ commitId: id(23), firstSequence: big, throughSequence: big, events: [event(big)] }] })

    await db.query("update myllo_v1.change_event set event = '{\"sequence\":\"1\"}' where workspace_id = $1 and sequence = $2", [workspaceId, big])
    await assert.rejects(read(owner, { ...cursor, sequence: '9007199254740992' }, 100), /feed di sincronizzazione non è coerente/)

    await db.query('update myllo_v1.workspace set first_retained_change = 4, last_change = 6 where id = $1', [workspaceId])
    for (const sequence of ['4', '5', '6']) {
      await addGroup(workspaceId, id(30 + Number(sequence)), sequence, sequence, [event(sequence, 'x'.repeat(400_000))])
    }
    const page = await read(owner, { ...cursor, sequence: '3' }, 100)
    if (page.kind !== 'page') assert.fail('Expected a page')
    assert.equal(page.sequence, '5')
    assert.equal(page.groups.length, 2)
    assert.equal(page.hasMore, true)
    await db.query('delete from myllo_v1.change_event where workspace_id = $1 and sequence = 6', [workspaceId])
    await assert.rejects(read(owner, { ...cursor, sequence: '5' }, 100), /feed di sincronizzazione non è coerente/)

    await db.query('update myllo_v1.workspace_member set revoked_at = now() where workspace_id = $1', [workspaceId])
    assert.deepEqual(await read(owner, null, 1), { kind: 'not_authorized' })
  } finally { await db.close() }
})
