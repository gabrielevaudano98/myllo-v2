import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import {
  attestSealedPdf,
  pdfProjectionDigests,
  type PdfAttestationPorts,
  type PdfRevisionForVerification,
} from './pdfAttestation.ts'
import { issuedPdfRendererVersion, renderIssuedPdfBytes } from '../src/issuedPdfRenderer.ts'
import type { IssuedPdfSnapshot } from '../src/issuedPdfSnapshot.ts'

const scope = { workspaceId: 'ws', quoteId: 'q', revisionId: 'r', recoveryEpoch: 'epoch-1' }
const snapshot: IssuedPdfSnapshot = {
  reference: 'P-PROVA',
  issuedAt: Date.UTC(2026, 9, 24),
  title: 'Tinteggiatura',
  client: '',
  style: 'essential',
  rows: [{ description: 'Soggiorno', detail: '25 m²' }],
  total: '€ 450,00',
}
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

async function fixture() {
  const fonts = await Promise.all([
    readFile(new URL('../src/assets/archivo-pdf-regular.ttf', import.meta.url), 'base64'),
    readFile(new URL('../src/assets/archivo-pdf-bold.ttf', import.meta.url), 'base64'),
  ])
  const bytes = new Uint8Array(await renderIssuedPdfBytes(snapshot, fonts))
  const revision: PdfRevisionForVerification = {
    scope, origin: 'myllo', rendererVersion: issuedPdfRendererVersion, calculationVersion: '3', snapshot,
    ...pdfProjectionDigests(snapshot, '3'),
    pdf: {
      identity: { workspaceId: scope.workspaceId, documentId: 'doc', key: 'sealed/doc', version: 'v1' },
      sha256: hash(bytes),
      byteCount: bytes.length,
    },
  }
  return { bytes, revision }
}

test('attesta solo la versione sigillata della revisione e usa la stessa prova su retry', async () => {
  const { bytes, revision } = await fixture()
  const receipts: Parameters<PdfAttestationPorts['storeIfCurrent']>[1][] = []
  const ports: PdfAttestationPorts = {
    loadRevision: async requested => {
      assert.deepEqual(requested, scope)
      return revision
    },
    readSealedPdf: async (identity, maxBytes) => {
      assert.deepEqual(identity, revision.pdf.identity)
      assert.equal(maxBytes, bytes.length)
      return { bytes, version: 'v1' }
    },
    storeIfCurrent: async (current, receipt) => {
      assert.deepEqual(current, revision)
      receipts.push(receipt)
      return true
    },
  }
  assert.equal(await attestSealedPdf(scope, ports), 'verified')
  assert.equal(await attestSealedPdf(scope, ports), 'verified')
  assert.equal(receipts.length, 2)
  assert.deepEqual(receipts[0], receipts[1])
  assert.equal(receipts[0].pdfSha256, revision.pdf.sha256)
  assert.equal(receipts[0].sealedVersion, 'v1')
  assert.equal(await attestSealedPdf(scope, { ...ports, storeIfCurrent: async () => false }), 'stale')
})

test('rifiuta copie sostituite, troncate e PDF coerenti con il proprio hash ma diversi dal replay', async () => {
  const { bytes, revision } = await fixture()
  const altered = bytes.slice()
  altered[altered.length - 1] ^= 1
  let stores = 0
  const ports: PdfAttestationPorts = {
    loadRevision: async () => ({ ...revision, pdf: { ...revision.pdf, sha256: hash(altered) } }),
    readSealedPdf: async () => ({ bytes: altered, version: 'v1' }),
    storeIfCurrent: async () => { stores += 1; return true },
  }
  assert.equal(await attestSealedPdf(scope, ports), 'mismatch')
  assert.equal(await attestSealedPdf(scope, { ...ports, readSealedPdf: async () => ({ bytes, version: 'v2' }) }), 'mismatch')
  assert.equal(await attestSealedPdf(scope, { ...ports, readSealedPdf: async () => ({ bytes: bytes.subarray(0, 100), version: 'v1' }) }), 'mismatch')
  assert.equal(stores, 0)
})

test('isola workspace ed epoca prima di leggere lo storage e controlla i digest della proiezione', async () => {
  const { revision } = await fixture()
  let reads = 0
  const ports: PdfAttestationPorts = {
    loadRevision: async () => revision,
    readSealedPdf: async () => { reads += 1; return null },
    storeIfCurrent: async () => false,
  }
  assert.equal(await attestSealedPdf({ ...scope, workspaceId: 'other' }, ports), 'unavailable')
  assert.equal(await attestSealedPdf({ ...scope, recoveryEpoch: 'epoch-2' }, ports), 'unavailable')
  assert.equal(await attestSealedPdf(scope, {
    ...ports,
    loadRevision: async () => ({ ...revision, snapshot: { ...snapshot, total: '€ 500,00' } }),
  }), 'mismatch')
  assert.equal(await attestSealedPdf(scope, {
    ...ports,
    loadRevision: async () => ({ ...revision, mediaSetSha256: '0'.repeat(64) }),
  }), 'mismatch')
  assert.equal(reads, 0)
})

test('canonicalizza proiezione e opzionali e rifiuta Unicode non valido', () => {
  const { reference, ...fields } = snapshot
  assert.deepEqual(pdfProjectionDigests({ ...fields, reference, subtotal: undefined }, '3'), pdfProjectionDigests(snapshot, '3'))
  assert.throws(() => pdfProjectionDigests({ ...snapshot, client: '\uD800' }, '3'), TypeError)
})
