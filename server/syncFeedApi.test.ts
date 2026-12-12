import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { FeedPageResult } from './postgresSyncFeed.ts'
import { syncFeedApi } from './syncFeedApi.ts'
import { createSyncFeedCursorCodec } from './syncFeedCursor.ts'

const origin = 'https://fixture.invalid'
const route = origin + '/v1/sync/changes'
const workspaceId = 'c5704e79-3f26-45c8-8b78-8f91f7d8c2f0'
const recoveryEpoch = 'ae70b0db-ea8d-4c69-b83b-0647d7258895'
const sequence = '9007199254740993'
const cursors = createSyncFeedCursorCodec(Buffer.alloc(32, 7))
const bearer = { authorization: 'Bearer fixture' }
const session = { workspaceId, issuer: 'fixture', subject: 'owner', expiresAt: 101 }

test('il feed consegna il cursore di ripresa anche all’ultima pagina', async () => {
  const calls: unknown[] = []
  const handle = syncFeedApi({
    verifySession: async request => {
      assert.equal(request.headers.get('authorization'), bearer.authorization)
      assert.equal(request.headers.has('cookie'), false)
      return session
    },
    readFeed: async (account, cursor, limit) => {
      calls.push({ account, cursor, limit })
      return { kind: 'page', sequence, groups: [], hasMore: false, recoveryEpoch }
    },
    cursors,
    browserOrigins: new Set([origin]),
    clock: () => 100,
  })

  const initial = await handle(new Request(route, { headers: { ...bearer, cookie: 'ignored=session' } }))
  assert.equal(initial.status, 200)
  assert.equal(initial.headers.get('cache-control'), 'private, no-store')
  assert.equal(initial.headers.get('referrer-policy'), 'no-referrer')
  const checkpoint = { workspaceId, recoveryEpoch, sequence }
  const nextCursor = cursors.encode(checkpoint)
  assert.deepEqual(await initial.json(), { groups: [], hasMore: false, recoveryEpoch, nextCursor })
  const resumed = await handle(new Request(route + '?cursor=' + nextCursor + '&limit=100', { headers: bearer }))
  assert.equal(resumed.status, 200)
  assert.deepEqual(calls, [
    { account: session, cursor: null, limit: 50 },
    { account: session, cursor: checkpoint, limit: 100 },
  ])
})

test('il feed rifiuta navigazioni cross-site, query ambigue e cursori manomessi', async () => {
  let calls = 0
  const handle = syncFeedApi({
    verifySession: async () => session,
    readFeed: async () => {
      calls++
      return { kind: 'page', sequence: '0', groups: [], hasMore: false, recoveryEpoch }
    },
    cursors, browserOrigins: new Set([origin]), clock: () => 100,
  })
  for (const [headers, expected] of [
    [{}, 401],
    [{ cookie: 'fixture=1', origin: 'https://other.invalid' }, 403],
    [{ cookie: 'fixture=1', 'sec-fetch-site': 'same-site' }, 403],
    [{ cookie: 'fixture=1', 'sec-fetch-site': 'same-origin' }, 200],
    [{ cookie: 'fixture=1', origin }, 200],
    [{ cookie: 'fixture=1', authorization: 'Bearer malformed,value', origin }, 401],
  ] as const) {
    assert.equal((await handle(new Request(route, { headers }))).status, expected)
  }
  for (const params of ['limit=0', 'limit=101', 'limit=1e2', 'limit=1&limit=2', 'cursor=', 'cursor=altered&cursor=other', 'cursor=altered']) {
    const response = await handle(new Request(route + '?' + params, { headers: bearer }))
    assert.equal(response.status, 422)
  }
  assert.equal(calls, 2)
  assert.equal((await handle(new Request(route, { method: 'POST' }))).status, 405)
  assert.equal((await handle(new Request(origin + '/v1/sync/unknown'))).status, 404)
})

test('il feed chiede bootstrap per una base obsoleta e nega sessioni scadute durante il pull', async () => {
  let now = 100
  let result: FeedPageResult | Error = { kind: 'bootstrap_required', recoveryEpoch }
  const handle = syncFeedApi({
    verifySession: async () => session,
    readFeed: async () => {
      if (result instanceof Error) throw result
      return result
    },
    cursors, browserOrigins: new Set([origin]), clock: () => now,
  })
  const request = () => handle(new Request(route, { headers: bearer }))
  const stale = await request()
  assert.equal(stale.status, 410)
  assert.equal((await stale.json()).code, 'sync_bootstrap_required')
  result = { kind: 'not_authorized' }
  assert.equal((await request()).status, 403)
  result = { kind: 'invalid_cursor' }
  assert.equal((await request()).status, 422)
  result = new Error('test internal storage detail')
  const down = await request()
  assert.equal(down.status, 503)
  assert.equal(down.headers.get('retry-after'), '5')
  assert.doesNotMatch(await down.text(), /internal storage detail/)

  const expiresWhileReading = syncFeedApi({
    verifySession: async () => session,
    readFeed: async () => {
      now = session.expiresAt
      return { kind: 'page', sequence, groups: [], hasMore: false, recoveryEpoch }
    },
    cursors, browserOrigins: new Set([origin]), clock: () => now,
  })
  assert.equal((await expiresWhileReading(new Request(route, { headers: bearer }))).status, 401)
})
