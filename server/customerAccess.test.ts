import { createHash } from 'node:crypto'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createCustomerAccess, customerAccessTtl, customerTokenDigest, isCustomerAccessRecord,
  verifyCustomerAccess,
} from './customerAccess.ts'

const bytes = new TextEncoder().encode('%PDF-1.4\nsealed test copy')
const sha256 = (value: Uint8Array) => createHash('sha256').update(value).digest('hex')
const now = 1_800_000_000_000

test('creates a random URL-safe 32-byte bearer token and stores only its digest', () => {
  const first = createCustomerAccess({ draftId: 'draft-1', documentId: 'pdf-1', pdfBytes: bytes }, sha256(bytes), now + 86_400_000, now)
  const second = createCustomerAccess({ draftId: 'draft-1', documentId: 'pdf-1', pdfBytes: bytes }, sha256(bytes), now + 86_400_000, now)
  assert.match(first.token, /^[A-Za-z0-9_-]{43}$/)
  assert.notEqual(first.token, second.token)
  assert.equal(first.record.tokenDigest, customerTokenDigest(first.token))
  assert.equal(Object.hasOwn(first.record, 'token'), false)
  assert.equal(Object.isFrozen(first.record), true)
  assert.equal(isCustomerAccessRecord(first.record), true)
})

test('verifies token, expiry, byte length and exact PDF integrity', () => {
  const { record, token } = createCustomerAccess(
    { draftId: 'draft-1', documentId: 'pdf-1', pdfBytes: bytes }, sha256(bytes), now + 60_000, now,
  )
  assert.equal(verifyCustomerAccess(record, token, bytes, now), true)
  assert.equal(verifyCustomerAccess(record, token, bytes, now + 60_000), false)
  assert.equal(verifyCustomerAccess(record, `${token}x`, bytes, now), false)
  assert.equal(verifyCustomerAccess(record, token, new TextEncoder().encode('different PDF bytes'), now), false)
  assert.equal(verifyCustomerAccess(record, token, new Uint8Array(), now), false)
})

test('refuses to create a link unless the PDF matches its sealed digest', () => {
  assert.throws(() => createCustomerAccess(
    { draftId: 'draft-1', documentId: 'pdf-1', pdfBytes: bytes }, '0'.repeat(64), now + 60_000, now,
  ), /copia archiviata/)
})

test('enforces the documented provisional TTL range and no implicit expiry', () => {
  const document = { draftId: 'draft-1', documentId: 'pdf-1', pdfBytes: bytes }
  for (const ttl of [customerAccessTtl.minimumMs - 1, customerAccessTtl.maximumMs + 1, 0]) {
    assert.throws(() => createCustomerAccess(document, sha256(bytes), now + ttl, now), /scadenza/)
  }
  assert.equal(customerAccessTtl.minimumMs, 60_000)
})

test('rejects malformed or extended persisted records', () => {
  const { record } = createCustomerAccess(
    { draftId: 'draft-1', documentId: 'pdf-1', pdfBytes: bytes }, sha256(bytes), now + 60_000, now,
  )
  assert.equal(isCustomerAccessRecord({ ...record, token: 'secret' }), false)
  assert.equal(isCustomerAccessRecord({ ...record, tokenDigest: 'not-a-digest' }), false)
  assert.equal(isCustomerAccessRecord({ ...record, expiresAt: now + customerAccessTtl.maximumMs + 1 }), false)
})

test('rifiuta prima della creazione link file senza intestazione PDF o oltre il limite pubblico', () => {
  const absentHeader = new TextEncoder().encode('testo con impronta coerente')
  const oversized = new Uint8Array(4_000_001)
  oversized.set(bytes)
  for (const pdfBytes of [absentHeader, oversized]) {
    assert.throws(() => createCustomerAccess(
      { draftId: 'draft-1', documentId: 'pdf-1', pdfBytes }, sha256(pdfBytes), now + 60_000, now,
    ), /4 MB/)
  }
})
