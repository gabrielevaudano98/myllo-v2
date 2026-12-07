import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { pdfUploadApi, type PdfUploadApiDependencies } from './pdfUploadApi.ts'

const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`
const workspaceId = id(1), documentId = id(2), epoch = id(3)
const site = 'https://app.myllo.example', storage = 'https://storage.myllo.example'
const bytes = Buffer.from('%PDF-1.7\nSynthetic fixture\n%%EOF')
const sha256 = createHash('sha256').update(bytes).digest('hex')
const origin = { kind: 'workspace' }
const metadata = { documentId, sha256, bytes: bytes.length, mediaType: 'application/pdf' }
const begin = '/v1/documents'
const complete = `/v1/documents/${documentId}/complete`

function fixture() {
  const calls: string[] = []
  const claims = new Map<string, string>()
  let recoveryEpoch = epoch
  let staged = false
  let identity: { workspaceId: string; documentId: string; key: string; version: string } | undefined
  let metadataReserved = false

  const dependencies: PdfUploadApiDependencies = {
    clock: () => Date.UTC(2026, 10, 1),
    verifySession: async request => request.headers.get('authorization') === 'Bearer android'
      || request.headers.get('cookie') === 'session=owner'
      ? { workspaceId, expiresAt: Date.UTC(2026, 10, 2), issuer: 'fixture', subject: 'owner' } : null,
    findOwnedWorkspace: async () => ({ workspaceId, recoveryEpoch, role: 'owner' }),
    browserOrigins: new Set([site]),
    storageOrigins: new Set([storage]),
    limit: async () => null,
    claimOperation: async operation => {
      calls.push('claim')
      const previous = claims.get(operation.idempotencyKey)
      const canonical = JSON.stringify(operation)
      if (previous && previous !== canonical) return 'conflict'
      claims.set(operation.idempotencyKey, canonical)
      return 'accepted'
    },
    signStagingPut: async input => {
      calls.push('sign')
      assert.equal(input.key, `staging/pdf/${workspaceId}/${epoch}/${documentId}`)
      assert.equal(input.mediaType, 'application/pdf')
      assert.equal(input.sha256, sha256)
      assert.equal(input.byteCount, bytes.length)
      return { uploadUrl: `${storage}/temporary?signature=fixture`, requiredHeaders: { 'Content-Type': 'application/pdf' } }
    },
    repository: {
      reserve: async scope => {
        calls.push('reserve')
        assert.deepEqual(scope, { workspaceId, documentId, recoveryEpoch: epoch })
        metadataReserved = true
        return true
      },
      ports: {
        loadReservation: async scope => {
          calls.push('load')
          if (!metadataReserved || scope.documentId !== documentId) return null
          const record = {
            scope, stagingKey: `staging/pdf/${workspaceId}/${epoch}/${documentId}`,
            sha256, byteCount: bytes.length,
          }
          return identity ? { ...record, state: 'verified', sealed: identity } : { ...record, state: 'awaiting_bytes' }
        },
        findSealedVersion: async () => identity?.version ?? null,
        readStagedPdf: async () => staged ? { mediaType: 'application/pdf', bytes } : null,
        createSealedPdf: async () => 'v1',
        readSealedPdf: async () => ({ version: 'v1', bytes }),
        commitIfCurrent: async (_reservation, sealed) => {
          identity = sealed
          calls.push('confirm')
          return true
        },
      },
    },
  }

  return { calls, dependencies, setStaged: () => { staged = true }, changeEpoch: () => { recoveryEpoch = id(7) } }
}

function request(path: string, value: unknown, key = id(4), overrides: Record<string, string | null> = {}) {
  const headers = new Headers({
    'content-type': 'application/json', 'origin': site, 'cookie': 'session=owner',
    'idempotency-key': key, 'x-myllo-recovery-epoch': epoch,
  })
  for (const [name, header] of Object.entries(overrides)) {
    if (header === null) headers.delete(name)
    else headers.set(name, header)
  }
  return new Request(site + path, { method: 'POST', headers, body: JSON.stringify(value) })
}

test('prenota un PUT privato, completa con la stessa chiave dopo l’upload e restituisce solo il riepilogo', async () => {
  const { calls, dependencies, setStaged } = fixture()
  const api = pdfUploadApi(dependencies)
  const reservation = await api(request(begin, { origin, document: metadata }))
  assert.equal(reservation.status, 201)
  assert.equal(reservation.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(await reservation.json(), {
    uploadUrl: `${storage}/temporary?signature=fixture`, method: 'PUT',
    requiredHeaders: { 'content-type': 'application/pdf' }, expiresAt: '2026-11-01T00:05:00.000Z',
  })
  assert.equal((await api(request(complete, { origin }))).status, 409)
  assert.equal((await api(request(begin, { origin, document: { ...metadata, sha256: 'a'.repeat(64) } }))).status, 409)

  const waiting = await api(request(complete, { origin }, id(5)))
  assert.deepEqual(await waiting.json(), { id: documentId, sha256, state: 'awaiting_bytes' })
  setStaged()
  const uploaded = await api(request(complete, { origin }, id(5)))
  assert.deepEqual(await uploaded.json(), { id: documentId, sha256, state: 'verified' })
  const retry = await api(request(complete, { origin }, id(5)))
  assert.deepEqual(await retry.json(), { id: documentId, sha256, state: 'verified' })
  assert.equal((await api(request(begin, { origin, document: metadata }))).status, 409)
  assert.equal(calls.filter(call => call === 'sign').length, 1)
})

test('richiede origine controllata con cookie e accetta bearer Android senza origine', async () => {
  const { calls, dependencies } = fixture()
  const api = pdfUploadApi(dependencies)
  const body = { origin, document: metadata }
  assert.equal((await api(request(begin, body, id(4), { origin: 'https://other.example' }))).status, 403)
  assert.equal((await api(request(begin, body, id(4), { origin: null }))).status, 403)
  assert.equal((await api(request(begin, body, id(4), { origin: null, authorization: 'Bearer invalid' }))).status, 401)
  assert.equal((await api(request(begin, body, id(4), { origin: null, cookie: null }))).status, 401)
  assert.deepEqual(calls, [])
  assert.equal((await api(request(begin, body, id(4), { origin: null, authorization: 'Bearer android' }))).status, 201)
})

test('blocca metadati eccedenti, scope dal client, import ospite ed epoca obsoleta prima di prenotare', async () => {
  const { calls, dependencies, changeEpoch } = fixture()
  const api = pdfUploadApi(dependencies)
  for (const document of [
    { ...metadata, workspaceId: id(8) }, { ...metadata, bytes: 4 },
    { ...metadata, sha256: 'a'.repeat(2048) }, { ...metadata, mediaType: 'image/png' },
  ]) assert.equal((await api(request(begin, { origin, document }))).status, 422)
  assert.equal((await api(request(begin, { origin, document: metadata }, 'not-a-uuid'))).status, 422)
  const guest = { kind: 'guest_import', associationId: id(9), deviceId: id(10) }
  assert.equal((await api(request(begin, { origin: guest, document: metadata }))).status, 403)
  changeEpoch()
  assert.equal((await api(request(begin, { origin, document: metadata }))).status, 410)
  assert.deepEqual(calls, [])
})

test('il limite e la destinazione autorizzata falliscono senza esporre credenziali', async () => {
  const { calls, dependencies } = fixture()
  const body = { origin, document: metadata }
  const limited = await pdfUploadApi({ ...dependencies, limit: async () => 11 })(request(begin, body))
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get('retry-after'), '11')
  assert.equal((await pdfUploadApi({ ...dependencies, limit: async () => 'stale' })(request(begin, body))).status, 410)
  assert.deepEqual(calls, [])
  const responses: Awaited<ReturnType<PdfUploadApiDependencies['signStagingPut']>>[] = [
    { uploadUrl: 'https://other.example/?signature=secret', requiredHeaders: { 'content-type': 'application/pdf' } },
    { uploadUrl: `${storage}/?signature=secret`, requiredHeaders: { 'content-type': 'application/pdf', authorization: 'secret' } },
  ]
  for (const signed of responses) {
    const unavailable = await pdfUploadApi({ ...dependencies, signStagingPut: async () => signed })(request(begin, body))
    assert.equal(unavailable.status, 503)
    assert.doesNotMatch(await unavailable.text(), /secret/)
  }
})


test('ricontrolla proprietà ed epoca prima di restituire un URL o lo stato dopo lo storage', async () => {
  const beginning = fixture()
  const changed = await pdfUploadApi({
    ...beginning.dependencies,
    signStagingPut: async input => {
      beginning.changeEpoch()
      return beginning.dependencies.signStagingPut(input)
    },
  })(request(begin, { origin, document: metadata }))
  assert.equal(changed.status, 410)
  assert.doesNotMatch(await changed.text(), /signature|temporary/)

  const revoked = fixture()
  let owner = true
  const refused = await pdfUploadApi({
    ...revoked.dependencies,
    findOwnedWorkspace: async session => owner ? revoked.dependencies.findOwnedWorkspace(session) : null,
    signStagingPut: async input => {
      owner = false
      return revoked.dependencies.signStagingPut(input)
    },
  })(request(begin, { origin, document: metadata }))
  assert.equal(refused.status, 403)

  const completing = fixture()
  const api = pdfUploadApi(completing.dependencies)
  assert.equal((await api(request(begin, { origin, document: metadata }))).status, 201)
  completing.dependencies.repository.ports.readStagedPdf = async () => {
    completing.changeEpoch()
    return null
  }
  assert.equal((await api(request(complete, { origin }, id(5)))).status, 410)
})
