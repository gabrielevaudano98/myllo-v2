import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseLocalBackup, BackupPayloadError } from './backupPayload.ts'
import { newDraft } from './quote.ts'

async function fixture() {
  const draft = { ...newDraft('flat'), revision: 1 }
  const bytes = Buffer.from('%PDF-1.7\nSynthetic fixture\n%%EOF')
  const digest = Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex')
  return {
    format: 'myllo-local-backup', version: 1, drafts: [draft], documents: [{
      id: 'pdf', draftId: draft.id, draftRevision: 1, calculationVersion: 3, rendererVersion: 1,
      sha256: digest, pdfBase64: bytes.toString('base64'),
      snapshot: { reference: 'P-PROVA', title: 'Prova', client: '', issuedAt: Date.now(),
        style: 'essential', rows: [{ description: 'Tinteggiatura' }], total: '€ 350,00' },
    }],
  }
}

test('restituisce i byte PDF già verificati senza ricalcolarli', async () => {
  const backup = await fixture()
  const restored = await parseLocalBackup(JSON.stringify(backup))
  assert.equal(restored.documents[0].pdf.type, 'application/pdf')
  assert.equal(Buffer.from(await restored.documents[0].pdf.arrayBuffer()).toString('base64'), backup.documents[0].pdfBase64)
})

test('rifiuta un PDF con hash divergente e un archivio con ID duplicati', async () => {
  const backup = await fixture()
  const badHash = structuredClone(backup)
  badHash.documents[0].sha256 = 'a'.repeat(64)
  await assert.rejects(parseLocalBackup(JSON.stringify(badHash)), BackupPayloadError)
  backup.drafts.push(backup.drafts[0])
  await assert.rejects(parseLocalBackup(JSON.stringify(backup)), BackupPayloadError)
})

test('il formato v2 conserva listino e clienti e continua a leggere v1', async () => {
  const prior = await fixture()
  assert.equal((await parseLocalBackup(JSON.stringify(prior))).catalog, undefined)
  const next = {
    ...prior, version: 2,
    catalog: [{ id: 'list-1', unit: 'fixed', name: 'Sopralluogo', price: '0' }],
    settings: { crm: {
      revision: 1,
      clients: [{ id: 'client', name: 'Cliente prova', email: '', phone: '' }],
      jobs: [{ id: 'job', clientId: 'client', title: 'Tinteggiatura', location: '', notes: '', channel: 'none', createdAt: 1 }],
    } },
  }
  const recovered = await parseLocalBackup(JSON.stringify(next))
  assert.equal(recovered.catalog?.[0].price, '0')
  assert.equal(recovered.settings?.crm?.jobs[0].clientId, 'client')
  next.catalog.push(next.catalog[0])
  await assert.rejects(parseLocalBackup(JSON.stringify(next)), BackupPayloadError)
})
