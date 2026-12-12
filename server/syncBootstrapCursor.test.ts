import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'
import { createSyncBootstrapCursorCodec } from './syncBootstrapCursor.ts'
import { createSyncFeedCursorCodec } from './syncFeedCursor.ts'

const key = Buffer.alloc(32, 7)
const cursor = {
  workspaceId: '4c879a63-15b3-4733-9eb3-11780be85d40',
  recoveryEpoch: 'f4390c31-ab5c-4c65-90df-87b8c5fcad42',
  snapshotId: '2ae50934-3ad7-4e31-b038-4011ece995db',
  offset: Number.MAX_SAFE_INTEGER,
}

test('il cursore bootstrap conserva i tre identificativi e l’offset', () => {
  const source = Uint8Array.from(key)
  const codec = createSyncBootstrapCursorCodec(source)
  const token = codec.encode(cursor)
  source.fill(0)
  assert.equal(codec.encode(cursor), token)
  assert.deepEqual(codec.decode(token), cursor)
  for (const offset of [0, -1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => codec.encode({ ...cursor, offset }), TypeError)
  }
  for (const field of ['workspaceId', 'recoveryEpoch', 'snapshotId'] as const) {
    assert.throws(() => codec.encode({ ...cursor, [field]: cursor[field].toUpperCase() }), TypeError)
  }
})

test('una firma valida nel dominio feed non autorizza un cursore bootstrap', () => {
  const codec = createSyncBootstrapCursorCodec(key)
  const feed = createSyncFeedCursorCodec(key)
  const bootstrapToken = codec.encode(cursor)
  const feedToken = feed.encode({ workspaceId: cursor.workspaceId, recoveryEpoch: cursor.recoveryEpoch, sequence: '1' })
  assert.equal(feed.decode(bootstrapToken), null)
  assert.equal(codec.decode(feedToken), null)

  const [bootstrapBody] = bootstrapToken.split('.')
  const feedSignature = createHmac('sha256', key)
    .update('myllo:v1:sync:changes:cursor\0')
    .update(bootstrapBody)
    .digest('base64url')
  assert.equal(codec.decode(`${bootstrapBody}.${feedSignature}`), null)
  assert.equal(createSyncBootstrapCursorCodec(Buffer.alloc(32, 9)).decode(bootstrapToken), null)
})
