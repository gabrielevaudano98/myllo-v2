import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bootstrapLimits, syncBootstrap, type BootstrapScope, type BootstrapSnapshotStore, type BootstrapState } from './syncBootstrap.ts'
import { syncBootstrapApi } from './syncBootstrapApi.ts'
import { createSyncBootstrapCursorCodec } from './syncBootstrapCursor.ts'
import { createSyncFeedCursorCodec } from './syncFeedCursor.ts'
import type { VerifiedSession } from './workspace.ts'

const workspaceId = 'c5704e79-3f26-45c8-8b78-8f91f7d8c2f0'
const recoveryEpoch = 'ae70b0db-ea8d-4c69-b83b-0647d7258895'
const newerEpoch = '8458acf5-a6cc-4fb9-8ee8-ad1417bed185'
const sequence = '9007199254740993'
const origin = 'https://fixture.invalid'
const url = origin + '/v1/sync/bootstrap'

function fixture(initialState: BootstrapState) {
  const key = Buffer.alloc(32, 3)
  let now = 100
  let captures = 0
  let state = initialState
  let scope: BootstrapScope | null = { recoveryEpoch, sequence, firstRetained: '1' }
  const session: VerifiedSession = { workspaceId, issuer: origin, subject: 'fixture', expiresAt: Number.MAX_SAFE_INTEGER }
  const cursors = createSyncBootstrapCursorCodec(key)
  const feedCursors = createSyncFeedCursorCodec(key)
  const snapshots = new Map<string, Parameters<BootstrapSnapshotStore['put']>[0]>()
  const readBootstrap = syncBootstrap({
    capture: async () => {
      captures++
      return scope && { recoveryEpoch: scope.recoveryEpoch, sequence: scope.sequence, state }
    },
    scope: async () => scope,
    snapshots: {
      put: async item => {
        assert.ok(!snapshots.has(item.id))
        snapshots.set(item.id, structuredClone(item))
      },
      get: async (scopeId, id) => {
        const found = snapshots.get(id)
        return found?.workspaceId === scopeId ? structuredClone(found) : null
      },
    },
    cursors, feedCursors, clock: () => now,
  })
  const handle = syncBootstrapApi({
    readBootstrap, cursors, clock: () => now, verifySession: async () => session, browserOrigins: new Set([origin]),
  })
  return {
    session, readBootstrap, cursors, feedCursors, snapshots, handle,
    captures: () => captures,
    setScope: (value: BootstrapScope | null) => { scope = value },
    setState: (value: BootstrapState) => { state = value },
    setTime: (value: number) => { now = value },
    get: (query = '') => handle(new Request(url + '?' + query, { headers: { authorization: 'Bearer fixture' } })),
  }
}

const empty: BootstrapState = { records: [], revisions: [], activities: [], assets: [], access: [], commercialHeads: [] }

test('il bootstrap mantiene la copia tra pagine e consegna il cursore del feed solo alla fine', async () => {
  const state = { ...empty, records: [{ title: 'Prima bozza' }, { title: 'Seconda bozza' }], commercialHeads: [{ version: 1 }] }
  const local = fixture(state)
  const start = await local.get('limit=2')
  assert.equal(start.status, 200)
  assert.equal(start.headers.get('cache-control'), 'private, no-store')
  const page = await start.json()
  assert.deepEqual({ ...page, nextCursor: null }, { ...empty, records: state.records, recoveryEpoch, nextCursor: null, resumeCursor: null })
  assert.equal(local.snapshots.size, 1)

  local.setState({ ...empty, records: [{ title: 'Modifica successiva' }] })
  local.setScope({ recoveryEpoch, sequence: '9007199254740994', firstRetained: '1' })
  const response = await local.get('cursor=' + page.nextCursor + '&limit=1')
  assert.equal(response.status, 200)
  const last = await response.json()
  assert.deepEqual({ ...last, resumeCursor: null }, { ...empty, commercialHeads: state.commercialHeads, recoveryEpoch, nextCursor: null, resumeCursor: null })
  assert.deepEqual(local.feedCursors.decode(last.resumeCursor), { workspaceId, recoveryEpoch, sequence })
  assert.equal(local.cursors.decode(last.resumeCursor), null)
  assert.equal(local.captures(), 1)
  assert.deepEqual(await (await local.get('cursor=' + page.nextCursor + '&limit=1')).json(), last)
})

test('con scadenza, ripristino o ritenzione il bootstrap chiede di ricominciare e la revoca nega la lettura', async () => {
  const local = fixture({ ...empty, records: [{ title: 'A' }, { title: 'B' }] })
  const first = await (await local.get('limit=1')).json()
  const params = 'cursor=' + first.nextCursor
  const current = { sequence, recoveryEpoch, firstRetained: '1' }

  local.setScope({ ...current, recoveryEpoch: newerEpoch })
  assert.equal((await local.get(params)).status, 410)
  local.setScope({ ...current, sequence: '9007199254740997', firstRetained: '9007199254740995' })
  assert.equal((await local.get(params)).status, 410)
  local.setScope(null)
  assert.equal((await local.get(params)).status, 403)
  local.setScope(current)
  const cursor = local.cursors.decode(first.nextCursor)!
  assert.deepEqual(await local.readBootstrap({ ...local.session, subject: 'other' }, cursor, 100), { kind: 'not_authorized' })
  assert.equal((await local.get(params + '&cursor=' + first.nextCursor)).status, 422)
  assert.equal((await local.get('cursor=' + local.feedCursors.encode({ workspaceId, recoveryEpoch, sequence }))).status, 422)
  assert.equal((await local.get('limit=501')).status, 422)
  local.setTime(100 + bootstrapLimits.lifetimeMs)
  assert.equal((await local.get(params)).status, 410)
})

test('il bootstrap limita le pagine in byte e non persiste snapshot vuoti o non utilizzabili', async () => {
  const local = fixture(empty)
  const first = await (await local.get()).json()
  assert.equal(first.nextCursor, null)
  assert.deepEqual(local.feedCursors.decode(first.resumeCursor), { workspaceId, recoveryEpoch, sequence })
  assert.equal(local.snapshots.size, 0)

  const large = { title: 'à'.repeat(200_000) }
  local.setState({ ...empty, records: [large, large, large] })
  const page = await (await local.get()).json()
  assert.equal(page.records.length, 2)
  assert.ok(page.nextCursor)
  assert.equal(page.resumeCursor, null)
  local.setState({ ...empty, records: [{ title: 'ok' }, { title: 'x'.repeat(1024 * 1024) }] })
  assert.equal((await local.get('limit=1')).status, 503)
  assert.equal(local.snapshots.size, 1)
})

test('il bootstrap ricontrolla la titolarità anche prima di salvare o consegnare la prima pagina', async () => {
  const local = fixture(empty)
  let allowed = false
  let stored = 0
  const bootstrap = syncBootstrap({
    capture: async () => ({ recoveryEpoch, sequence, state: { ...empty, records: [{ title: 'A' }, { title: 'B' }] } }),
    scope: async () => allowed ? { recoveryEpoch, sequence, firstRetained: '1' } : null,
    snapshots: {
      get: async () => assert.fail('Lettura di una copia dopo revoca'),
      put: async () => {
        stored++
        allowed = false
      },
    },
    cursors: local.cursors, feedCursors: local.feedCursors,
  })
  assert.deepEqual(await bootstrap(local.session, null, 2), { kind: 'not_authorized' })
  assert.deepEqual(await bootstrap(local.session, null, 1), { kind: 'not_authorized' })
  assert.equal(stored, 0)
  allowed = true
  assert.deepEqual(await bootstrap(local.session, null, 1), { kind: 'not_authorized' })
  assert.equal(stored, 1)
  const cursor = { workspaceId, recoveryEpoch, snapshotId: newerEpoch, offset: 1 }
  assert.deepEqual(await bootstrap(local.session, cursor, 1), { kind: 'not_authorized' })
})
