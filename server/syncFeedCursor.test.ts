import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'
import { createSyncFeedCursorCodec, type SyncFeedCursor } from './syncFeedCursor.ts'

const key = Buffer.alloc(32, 1)
const cursor: SyncFeedCursor = {
  workspaceId: '4c879a63-15b3-4733-9eb3-11780be85d40',
  recoveryEpoch: 'f4390c31-ab5c-4c65-90df-87b8c5fcad42',
  sequence: '9223372036854775807',
}

test('il cursore conserva la precisione bigint e copia la chiave', () => {
  const source = Uint8Array.from(key)
  const codec = createSyncFeedCursorCodec(source)
  const token = codec.encode(cursor)
  source.fill(0)
  assert.equal(codec.encode(cursor), token)
  assert.deepEqual(codec.decode(token), cursor)
  const start = { ...cursor, sequence: '0' }
  assert.deepEqual(codec.decode(codec.encode(start)), start)
  assert.throws(() => createSyncFeedCursorCodec(new Uint8Array(31)), RangeError)
})

test('rifiuta manomissioni, namespace e chiavi diversi', () => {
  const codec = createSyncFeedCursorCodec(key)
  const [body, signature] = codec.encode(cursor).split('.')
  const changedBody = codec.encode({ ...cursor, sequence: '1' }).split('.')[0]
  assert.equal(codec.decode(`${changedBody}.${signature}`), null)
  const changedSignature = `${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`
  assert.equal(codec.decode(`${body}.${changedSignature}`), null)
  assert.equal(createSyncFeedCursorCodec(Buffer.alloc(32, 2)).decode(`${body}.${signature}`), null)
  const wrongDomain = createHmac('sha256', key).update('myllo:v1:other:cursor\0').update(body).digest('base64url')
  assert.equal(codec.decode(`${body}.${wrongDomain}`), null)
})

test('rifiuta token non canonici e sequenze oltre i limiti PostgreSQL', () => {
  const codec = createSyncFeedCursorCodec(key)
  const token = codec.encode(cursor)
  const [body, signature] = token.split('.')
  const base64url = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  // A 32-byte signature leaves two unused bits in the last encoded character.
  const alternate = `${signature.slice(0, -1)}${base64url[base64url.indexOf(signature.at(-1)!) + 1]}`
  assert.deepEqual(Buffer.from(alternate, 'base64url'), Buffer.from(signature, 'base64url'))
  for (const invalid of ['', token.repeat(5), `${token}\n`, `${body}=.${signature}`, `${body}.${alternate}`]) {
    assert.equal(codec.decode(invalid), null)
  }
  for (const sequence of ['-1', '00', '1e3', '9223372036854775808', '10000000000000000000', '0\n']) {
    assert.throws(() => codec.encode({ ...cursor, sequence }), TypeError)
  }
  assert.throws(() => codec.encode({ ...cursor, workspaceId: cursor.workspaceId.toUpperCase() }), TypeError)
})
