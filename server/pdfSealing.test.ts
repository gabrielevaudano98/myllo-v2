import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { maxPrivatePdfBytes, sealUploadedPdf, type PdfSealingPorts } from './pdfSealing.ts'

const scope = {
  workspaceId: '00000000-0000-4000-8000-000000000001',
  documentId: '00000000-0000-4000-8000-000000000002',
  recoveryEpoch: '00000000-0000-4000-8000-000000000003',
}
const pdf = Buffer.from('%PDF-1.7\nSynthetic fixture\n%%EOF')
const sha256 = createHash('sha256').update(pdf).digest('hex')
const candidate = {
  workspaceId: scope.workspaceId,
  documentId: scope.documentId,
  key: `sealed/pdf/${scope.workspaceId}/${scope.documentId}/${sha256}`,
}
const sealed = { ...candidate, version: 'v1' }
const waiting = {
  scope, stagingKey: 'staging/private-locator', byteCount: pdf.length, sha256, state: 'awaiting_bytes',
} as const

function fixture() {
  const calls: string[] = []
  const ports: PdfSealingPorts = {
    loadReservation: async () => waiting,
    findSealedVersion: async identity => {
      assert.deepEqual(identity, candidate)
      calls.push('find')
      return null
    },
    readStagedPdf: async (key, maxBytes) => {
      assert.equal(key, waiting.stagingKey)
      assert.equal(maxBytes, pdf.length)
      calls.push('staging')
      return { bytes: pdf, mediaType: 'application/pdf' }
    },
    createSealedPdf: async (identity, bytes) => {
      assert.deepEqual(identity, candidate)
      assert.deepEqual(bytes, pdf)
      calls.push('create')
      return sealed.version
    },
    readSealedPdf: async (identity, maxBytes) => {
      assert.deepEqual(identity, sealed)
      assert.equal(maxBytes, pdf.length)
      calls.push('read')
      return { bytes: pdf, version: sealed.version }
    },
    commitIfCurrent: async (reservation, identity) => {
      assert.equal(reservation.scope.recoveryEpoch, scope.recoveryEpoch)
      assert.deepEqual(identity, sealed)
      calls.push('commit')
      return true
    },
  }
  return { calls, ports }
}

test('sigilla gli stessi byte verificati, rilegge la versione esatta e poi conferma il database', async () => {
  const { calls, ports } = fixture()
  assert.equal(await sealUploadedPdf(scope, ports), 'sealed')
  assert.deepEqual(calls, ['find', 'staging', 'create', 'read', 'commit'])
})

test('recupera un sigillo interrotto e rilegge un sigillo confermato senza usare lo staging', async () => {
  const { calls, ports } = fixture()
  assert.equal(await sealUploadedPdf(scope, {
    ...ports,
    findSealedVersion: async () => sealed.version,
  }), 'sealed')
  assert.deepEqual(calls, ['read', 'commit'])

  calls.length = 0
  assert.equal(await sealUploadedPdf(scope, {
    ...ports,
    loadReservation: async () => ({ ...waiting, state: 'verified', sealed }),
  }), 'sealed')
  assert.deepEqual(calls, ['read', 'commit'])
})

test('non crea oggetti con upload incompleto, media errato o hash diverso', async () => {
  const { calls, ports } = fixture()
  assert.equal(await sealUploadedPdf(scope, { ...ports, readStagedPdf: async () => null }), 'awaiting_bytes')
  assert.equal(await sealUploadedPdf(scope, {
    ...ports,
    readStagedPdf: async () => ({ mediaType: 'application/pdf', bytes: pdf.subarray(0, 7) }),
  }), 'mismatch')
  assert.equal(await sealUploadedPdf(scope, {
    ...ports,
    readStagedPdf: async () => ({ mediaType: 'image/png', bytes: pdf }),
  }), 'mismatch')
  const altered = Buffer.from(pdf)
  altered[altered.length - 1] ^= 1
  assert.equal(await sealUploadedPdf(scope, {
    ...ports,
    readStagedPdf: async () => ({ mediaType: 'application/pdf', bytes: altered }),
  }), 'mismatch')
  assert.deepEqual(calls, ['find', 'find', 'find', 'find'])
})

test('un provider senza generazione o con lettura divergente non produce la conferma', async () => {
  const { calls, ports } = fixture()
  assert.equal(await sealUploadedPdf(scope, { ...ports, createSealedPdf: async () => 'null' }), 'mismatch')
  assert.equal(await sealUploadedPdf(scope, {
    ...ports,
    readSealedPdf: async () => ({ version: 'v2', bytes: pdf }),
  }), 'mismatch')
  assert.equal(await sealUploadedPdf(scope, {
    ...ports,
    readSealedPdf: async () => ({ version: sealed.version, bytes: Buffer.alloc(pdf.length) }),
  }), 'mismatch')
  assert.equal(await sealUploadedPdf(scope, { ...ports, readSealedPdf: async () => null }), 'unavailable')
  assert.ok(!calls.includes('commit'))
})

test('isola la prenotazione e conserva la prova quando il commit trova l’epoca superata', async () => {
  const { calls, ports } = fixture()
  assert.equal(await sealUploadedPdf({ ...scope, recoveryEpoch: scope.documentId }, ports), 'unavailable')
  assert.equal(await sealUploadedPdf(scope, {
    ...ports,
    loadReservation: async () => ({ ...waiting, byteCount: maxPrivatePdfBytes + 1 }),
  }), 'mismatch')
  assert.deepEqual(calls, [])
  assert.equal(await sealUploadedPdf(scope, { ...ports, commitIfCurrent: async () => false }), 'stale')
  assert.deepEqual(calls, ['find', 'staging', 'create', 'read'])
})

test('converge su un solo sigillo dopo retry concorrenti e sovrascrittura tardiva dello staging', async () => {
  const { ports } = fixture()
  const staging = Buffer.from(pdf)
  let stored: Buffer | undefined
  let confirmations = 0
  let writes = 0
  const concurrent: PdfSealingPorts = {
    ...ports,
    readStagedPdf: async () => ({ mediaType: 'application/pdf', bytes: Buffer.from(staging) }),
    createSealedPdf: async (_candidate, bytes) => {
      if (!stored) {
        stored = Buffer.from(bytes)
        writes += 1
        staging.fill(0)
      }
      return sealed.version
    },
    readSealedPdf: async () => stored ? { version: sealed.version, bytes: stored } : null,
    commitIfCurrent: async () => { confirmations += 1; return true },
  }
  assert.deepEqual(await Promise.all([sealUploadedPdf(scope, concurrent), sealUploadedPdf(scope, concurrent)]), ['sealed', 'sealed'])
  assert.deepEqual(stored, pdf)
  assert.equal(writes, 1)
  assert.equal(confirmations, 2)
})
