import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'
import { createSyncBootstrapCursorCodec } from './syncBootstrapCursor.ts'
import { createSyncFeedCursorCodec } from './syncFeedCursor.ts'
import { createSyncWriteLeaseCodec, type SyncWriteLeaseScope } from './syncWriteLease.ts'

const key = Buffer.alloc(32, 3)
const scope: SyncWriteLeaseScope = {
  workspaceId: '4c879a63-15b3-4733-9eb3-11780be85d40',
  recoveryEpoch: 'f4390c31-ab5c-4c65-90df-87b8c5fcad42',
  deviceId: '2ae50934-3ad7-4e31-b038-4011ece995db',
  issuer: 'https://auth.example.invalid',
  subject: 'offline-owner@example.invalid',
}
const now = Date.UTC(2026, 11, 12, 12)
const maxLifetimeMs = 30 * 86_400_000
const otherId = 'c03148e2-a1d8-47d7-af9b-b28ba2779203'

test('il lease scade al confine incluso e il rinnovo non invalida quello precedente', () => {
  const source = Uint8Array.from(key)
  const codec = createSyncWriteLeaseCodec(source)
  const first = codec.issue(scope, now, 10)
  const next = codec.issue(scope, now + 5, 10)
  source.fill(0)
  assert.equal(first.expiresAt, new Date(now + 10).toISOString())
  assert.equal(codec.verify(first.writeLease, scope, now - 1), false)
  assert.equal(codec.verify(first.writeLease, scope, now), true)
  assert.equal(codec.verify(first.writeLease, scope, now + 9), true)
  assert.equal(codec.verify(next.writeLease, scope, now + 9), true)
  assert.equal(codec.verify(first.writeLease, scope, now + 10), false)
  assert.equal(codec.verify(next.writeLease, scope, now + 10), true)
  assert.equal(codec.verify(next.writeLease, scope, now + 15), false)
  assert.equal(codec.issue(scope, now).expiresAt, new Date(now + maxLifetimeMs).toISOString())

  for (const invalid of [-1, 0, 0.1, maxLifetimeMs + 1, NaN, Infinity]) {
    assert.throws(() => codec.issue(scope, now, invalid), RangeError)
  }
  assert.throws(() => codec.issue(scope, Date.UTC(10_000, 0, 1)), RangeError)
  assert.throws(() => createSyncWriteLeaseCodec(new Uint8Array(31)), RangeError)
  assert.equal(codec.verify(first.writeLease, scope, NaN), false)
})

test('il lease è vincolato a workspace, epoca, dispositivo e identità senza esporre issuer o subject', () => {
  const codec = createSyncWriteLeaseCodec(key)
  const { writeLease } = codec.issue(scope, now)
  const [body, signature] = writeLease.split('.')
  const decoded = Buffer.from(body, 'base64url').toString('utf8')
  assert.equal(decoded.includes(scope.issuer), false)
  assert.equal(decoded.includes(scope.subject), false)

  for (const field of ['workspaceId', 'recoveryEpoch', 'deviceId'] as const) {
    assert.equal(codec.verify(writeLease, { ...scope, [field]: otherId }, now), false)
    assert.throws(() => codec.issue({ ...scope, [field]: scope[field].toUpperCase() }, now), TypeError)
  }
  assert.equal(codec.verify(writeLease, { ...scope, issuer: 'https://other.invalid' }, now), false)
  assert.equal(codec.verify(writeLease, { ...scope, subject: 'other-owner@example.invalid' }, now), false)
  assert.equal(codec.verify(writeLease, { ...scope, subject: '' }, now), false)

  const otherBody = codec.issue({ ...scope, deviceId: otherId }, now).writeLease.split('.')[0]
  assert.equal(codec.verify(`${otherBody}.${signature}`, { ...scope, deviceId: otherId }, now), false)
  const wrongKey = createSyncWriteLeaseCodec(Buffer.alloc(32, 4))
  assert.equal(wrongKey.verify(writeLease, scope, now), false)
})

test('un lease di scrittura non è un cursore di lettura anche con la stessa chiave', () => {
  const codec = createSyncWriteLeaseCodec(key)
  const feed = createSyncFeedCursorCodec(key)
  const bootstrap = createSyncBootstrapCursorCodec(key)
  const { writeLease } = codec.issue(scope, now)
  assert.equal(feed.decode(writeLease), null)
  assert.equal(bootstrap.decode(writeLease), null)
  assert.equal(codec.verify(feed.encode({ ...scope, sequence: '1' }), scope, now), false)
  assert.equal(codec.verify(bootstrap.encode({ ...scope, snapshotId: otherId, offset: 1 }), scope, now), false)
  const [body] = writeLease.split('.')
  const readSignature = createHmac('sha256', key)
    .update('myllo:v1:sync:changes:cursor\0')
    .update(body)
    .digest('base64url')
  assert.equal(codec.verify(`${body}.${readSignature}`, scope, now), false)
})
