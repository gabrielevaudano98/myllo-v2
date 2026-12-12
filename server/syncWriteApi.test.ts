import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseSyncPartyBatch } from './syncCommands.ts'
import { createSyncWriteLeaseCodec } from './syncWriteLease.ts'
import { syncWriteApi } from './syncWriteApi.ts'

const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`
const origin = 'https://fixture.invalid'
const now = Date.UTC(2026, 11, 12)
const session = { workspaceId: id(1), issuer: origin, subject: 'fixture', expiresAt: now + 60_000 }
const device = { deviceId: id(2), recoveryEpoch: id(3) }
const lease = createSyncWriteLeaseCodec(Buffer.alloc(32, 4))
const scope = { ...session, ...device }
const leaseToken = lease.issue(scope, now).writeLease
const start = { schemaVersion: 1, opId: id(10), writeLease: leaseToken }
const create = { ...start, kind: 'record.create', record: { entity: 'party', id: id(11), version: 0, data: { name: 'Cliente' } } }
const patch = { ...start, opId: id(12), kind: 'record.patch', entity: 'party', id: id(11), baseVersion: 1, edits: [{ path: '/email', value: 'prova@example.invalid' }] }
const batch = { ...device, origin: { kind: 'workspace' }, commands: [create, patch] }

test('il formato in scrittura accetta solo mutazioni cliente supportate', () => {
  assert.deepEqual(parseSyncPartyBatch(batch), { ...device, commands: [create, patch] })
  assert.ok(parseSyncPartyBatch({ ...batch, commands: [{ ...patch, baseVersion: 0 }] }))
  for (const command of [
    { ...create, kind: 'revision.capture' },
    { ...create, workspaceId: id(12) },
    { ...create, record: { ...create.record, data: { name: 'Cliente', ownerId: id(12) } } },
    { ...create, record: { ...create.record, data: { name: '' } } },
    { ...create, record: { ...create.record, data: { name: 'Cliente\0' } } },
    { ...create, record: { ...create.record, data: { name: '\uD800' } } },
    { ...patch, edits: [{ path: '/name', value: null }] },
    { ...patch, baseVersion: -1 },
    { ...patch, edits: [{ path: '/name/value', value: 'Cliente' }] },
    { ...patch, edits: [{ path: '/email', value: 'non-email' }] },
    { ...patch, edits: [...patch.edits, ...patch.edits] },
    { ...patch, dependsOn: [patch.opId] },
  ]) assert.equal(parseSyncPartyBatch({ ...batch, commands: [command] }), null)
  assert.equal(parseSyncPartyBatch({ ...batch, origin: { kind: 'guest_import', associationId: id(13) } }), null)
  assert.equal(parseSyncPartyBatch({ ...batch, commands: Array(51).fill(create) }), 'too_large')
})

test('l’API emette il lease solo per un dispositivo autorizzato e rifiuta l’epoca precedente', async () => {
  const handle = syncWriteApi({
    verifySession: async request => {
      if (request.headers.has('authorization')) assert.equal(request.headers.has('cookie'), false)
      return session
    },
    authorizeDevice: async (account, candidate) => {
      assert.deepEqual(account, session)
      if (candidate.deviceId !== device.deviceId) return 'not_authorized'
      return candidate.recoveryEpoch === device.recoveryEpoch ? 'authorized' : 'stale_epoch'
    },
    applyCommands: async () => assert.fail('Unexpected write'),
    writeLeases: lease, browserOrigins: new Set([origin]), clock: () => now,
  })
  const request = (body: object, headers: HeadersInit) => handle(new Request(origin + '/v1/sync/leases', {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  }))
  const issue = await request(device, { authorization: 'Bearer fixture', cookie: 'ignored=1' })
  assert.equal(issue.status, 201)
  assert.equal(issue.headers.get('cache-control'), 'private, no-store')
  const response = await issue.json()
  assert.equal(response.recoveryEpoch, device.recoveryEpoch)
  assert.equal(lease.verify(response.writeLease, scope, now), true)
  assert.equal(lease.verify(response.writeLease, { ...scope, deviceId: id(20) }, now), false)
  assert.equal((await request({ ...device, recoveryEpoch: id(20) }, { authorization: 'Bearer fixture' })).status, 410)
  assert.equal((await request({ ...device, deviceId: id(20) }, { authorization: 'Bearer fixture' })).status, 403)
  assert.equal((await request(device, { cookie: 'session=1', 'sec-fetch-site': 'same-origin' })).status, 403)
  assert.equal((await request(device, { cookie: 'session=1', origin })).status, 201)
})

test('l’API controlla tipo, dimensione e ambito prima di chiamare il writer', async () => {
  let writes = 0
  const receipts = [create, patch].map((command, index) => ({
    opId: command.opId, status: 'applied' as const, committedThrough: String(index + 1),
  }))
  const handle = syncWriteApi({
    verifySession: async () => session,
    authorizeDevice: async () => 'authorized',
    applyCommands: async (_account, value) => {
      writes++
      assert.deepEqual(value, { ...device, commands: [create, patch] })
      return { kind: 'applied', receipts }
    },
    writeLeases: lease, browserOrigins: new Set([origin]), clock: () => now,
  })
  const send = (body: string, extra?: Record<string, string>) => handle(new Request(origin + '/v1/sync/commands', {
    method: 'POST', body, headers: { authorization: 'Bearer fixture', 'content-type': 'application/json', ...extra },
  }))
  assert.equal((await send('x'.repeat(262145))).status, 413)
  assert.equal((await send(JSON.stringify(batch), { 'content-length': '262145' })).status, 413)
  assert.equal((await send(JSON.stringify(batch), { 'content-encoding': 'gzip' })).status, 422)
  assert.equal((await send(JSON.stringify(batch), { origin: 'https://other.invalid' })).status, 403)
  assert.equal((await send(JSON.stringify({ ...batch, commands: Array(51).fill(create) }))).status, 413)
  assert.equal(writes, 0)
  const applied = await send(JSON.stringify(batch))
  assert.equal(applied.status, 200)
  assert.deepEqual(await applied.json(), { receipts })
  assert.equal(writes, 1)
})
