import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { postgresSyncBootstrap } from './postgresSyncBootstrap.ts'
import type { RunTransaction } from './postgresWorkspace.ts'
import { syncBootstrap, type BootstrapSnapshotStore } from './syncBootstrap.ts'
import { syncBootstrapApi } from './syncBootstrapApi.ts'
import { createSyncBootstrapCursorCodec } from './syncBootstrapCursor.ts'
import { createSyncFeedCursorCodec } from './syncFeedCursor.ts'
import type { VerifiedSession } from './workspace.ts'

const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`
const workspaceId = id(1), otherWorkspaceId = id(2), epoch = id(3), otherEpoch = id(4)
const owner: VerifiedSession = { workspaceId, issuer: 'https://auth.example.invalid', subject: 'a', expiresAt: Date.now() + 60_000 }

test('cattura i dati del titolare e il watermark senza proiettare colonne private o stato parziale', async () => {
  const db = await PGlite.create()
  try {
    await db.exec(await readFile(new URL('./schema/reference.sql', import.meta.url), 'utf8'))
    await db.query('insert into myllo_v1.workspace (id,recovery_epoch,last_change,first_retained_change) values ($1,$3,30,10),($2,$4,1,1)',
      [workspaceId, otherWorkspaceId, epoch, otherEpoch])
    await db.query('insert into myllo_v1.principal values ($1),($2)', [id(10), id(11)])
    await db.query("insert into myllo_v1.login_identity values ($1,'a',$2),($1,'b',$3)", [owner.issuer, id(10), id(11)])
    await db.query("insert into myllo_v1.workspace_member (workspace_id,principal_id,role) values ($1,$2,'owner'),($3,$4,'owner')",
      [workspaceId, id(10), otherWorkspaceId, id(11)])
    await db.query(`insert into myllo_v1.domain_record (workspace_id,entity,id,version,data,deleted_at)
      values ($1,'party',$2,2,'{"name":"Cliente"}',null),($1,'party',$3,4,'{"name":"Cancellato"}',now()),
             ($4,'party',$5,1,'{"name":"Estraneo"}',null),($1,'job',$6,1,'{"title":"Lavoro","state":"open"}',null)`,
    [workspaceId, id(20), id(21), otherWorkspaceId, id(22), id(23)])
    const quote = { jobId: id(23), draftId: id(25), archived: false }
    await db.query(`insert into myllo_v1.domain_record (workspace_id,entity,id,version,data,job_id)
      values ($1,'quote',$2,1,$3,$4)`, [workspaceId, id(24), quote, id(23)])
    await db.query(`insert into myllo_v1.work_activity
      (workspace_id,id,job_id,actor_id,kind,body,occurred_at)
      values ($1,$2,$3,$4,'enquiry_contacted','{"channel":"phone","note":"Richiamare"}','2026-01-02T15:00:00+02')`,
    [workspaceId, id(26), id(23), id(10)])
    await db.query('insert into myllo_v1.quote_access_head (workspace_id,quote_id,version) values ($1,$2,0)', [workspaceId, id(24)])
    await db.query('insert into myllo_v1.quote_commercial_head (workspace_id,quote_id,version) values ($1,$2,1)', [workspaceId, id(24)])
    await db.query(`insert into myllo_v1.artifact (workspace_id,id,kind,media_type,staging_key,sha256,byte_count,state)
      values ($1,$2,'private_room_photo','image/jpeg','synthetic-private-staging-key',$3,1,'awaiting_bytes')`,
    [workspaceId, id(30), 'f'.repeat(64)])

    await db.exec(`
      create role myllo_test_bootstrap nologin nobypassrls;
      grant usage on schema myllo_v1 to myllo_test_bootstrap;
      grant select on myllo_v1.workspace,myllo_v1.workspace_member,myllo_v1.login_identity,
        myllo_v1.domain_record,myllo_v1.work_activity,myllo_v1.quote_access_head,
        myllo_v1.quote_commercial_head to myllo_test_bootstrap;
      grant select (workspace_id) on myllo_v1.quote_revision,myllo_v1.customer_access to myllo_test_bootstrap;
      grant select (workspace_id,kind,state) on myllo_v1.artifact to myllo_test_bootstrap;
    `)
    const run: RunTransaction = work => db.transaction(async tx => {
      await tx.exec('set local role myllo_test_bootstrap')
      const result = await work(tx)
      if (result !== null) {
        const { rows } = await tx.query("select current_setting('transaction_isolation') as isolation, current_setting('transaction_read_only') as readonly")
        assert.deepEqual(rows, [{ isolation: 'repeatable read', readonly: 'on' }])
      }
      return result
    })
    const { capture, scope } = postgresSyncBootstrap(run)
    assert.deepEqual(await scope(owner), { recoveryEpoch: epoch, sequence: '30', firstRetained: '10' })
    assert.deepEqual(await capture(owner), { recoveryEpoch: epoch, sequence: '30', state: {
      records: [
        { entity: 'job', id: id(23), version: 1, data: { title: 'Lavoro', state: 'open' } },
        { entity: 'party', id: id(20), version: 2, data: { name: 'Cliente' } },
        { entity: 'quote', id: id(24), version: 1, data: quote },
      ],
      activities: [{ id: id(26), jobId: id(23), kind: 'enquiry_contacted', revisionId: null,
        occurredAt: '2026-01-02T13:00:00+00:00', correctionOf: null, channel: 'phone', note: 'Richiamare' }],
      access: [{ quoteId: id(24), version: 0, status: 'absent', accessId: null, revisionId: null, expiresAt: null }],
      commercialHeads: [{ quoteId: id(24), version: 1, revisionId: null }], assets: [], revisions: [],
    } })
    assert.equal(await capture({ ...owner, workspaceId: otherWorkspaceId }), null)
    assert.equal(await scope({ ...owner, subject: 'b' }), null)

    let saved: Parameters<BootstrapSnapshotStore['put']>[0] | undefined
    const key = Buffer.alloc(32, 3)
    const cursors = createSyncBootstrapCursorCodec(key)
    const feedCursors = createSyncFeedCursorCodec(key)
    const readBootstrap = syncBootstrap({
      capture, scope, cursors, feedCursors,
      snapshots: {
        put: async item => { saved = structuredClone(item) },
        get: async (scopeId, snapshotId) => saved?.workspaceId === scopeId && saved.id === snapshotId ? structuredClone(saved) : null,
      },
    })
    const handle = syncBootstrapApi({ readBootstrap, cursors, verifySession: async () => owner, browserOrigins: new Set() })
    const get = (params: string) => handle(new Request('https://fixture.invalid/v1/sync/bootstrap?' + params, {
      headers: { authorization: 'Bearer fixture' },
    }))
    const first = await get('limit=1')
    assert.equal(first.status, 200)
    const initial = await first.json()
    assert.equal(initial.records[0].entity, 'job')
    assert.equal(initial.resumeCursor, null)
    await db.query("update myllo_v1.domain_record set data = '{\"name\":\"Nuovo nome\"}' where workspace_id = $1 and id = $2",
      [workspaceId, id(20)])
    await db.query('update myllo_v1.workspace set last_change = 31 where id = $1', [workspaceId])
    const second = await get('cursor=' + initial.nextCursor)
    assert.equal(second.status, 200)
    const restored = await second.json()
    assert.equal(restored.records[0].data.name, 'Cliente')
    assert.equal(restored.nextCursor, null)
    assert.deepEqual(feedCursors.decode(restored.resumeCursor), { workspaceId, recoveryEpoch: epoch, sequence: '30' })

    await db.query("update myllo_v1.domain_record set data = data || jsonb_build_object('tokenHash','synthetic-private-hash') where workspace_id = $1 and id = $2",
      [workspaceId, id(20)])
    await assert.rejects(capture(owner), /Dati dello snapshot non supportati/)
    await db.query("update myllo_v1.domain_record set data = jsonb_build_object('name', repeat('x', 6 * 1024 * 1024)) where workspace_id = $1 and id = $2",
      [workspaceId, id(20)])
    await assert.rejects(capture(owner), /snapshot supera il limite/)
    await db.query("update myllo_v1.domain_record set data = '{\"name\":\"Cliente\"}' where workspace_id = $1 and id = $2",
      [workspaceId, id(20)])

    await db.query(`insert into myllo_v1.quote_revision (workspace_id,quote_id,id,origin,snapshot)
      values ($1,$2,$3,'legacy','{}')`, [workspaceId, id(24), id(31)])
    await assert.rejects(capture(owner), /Dati dello snapshot non supportati/)
    await db.query('delete from myllo_v1.quote_revision where workspace_id = $1 and id = $2', [workspaceId, id(31)])
    await db.query("update myllo_v1.artifact set state = 'tombstoned' where workspace_id = $1 and id = $2", [workspaceId, id(30)])
    await assert.rejects(capture(owner), /Dati dello snapshot non supportati/)
    await db.query('update myllo_v1.workspace_member set revoked_at = now() where workspace_id = $1', [workspaceId])
    assert.equal(await capture(owner), null)
    assert.equal(await scope(owner), null)
    assert.equal((await get('cursor=' + initial.nextCursor)).status, 403)
  } finally { await db.close() }
})
