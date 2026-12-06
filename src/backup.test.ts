import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BackupAuthenticationError, BackupFormatError, decodeBackup, encodeBackup } from './backup.ts'

const password = 'mio-backup-sicuro'
const payload = JSON.stringify({ version: 1, drafts: [{ id: 'draft-1', title: 'Soggiorno 🌿', amount: 71348 }] })

test('round trip cifrato conserva il payload e non espone il testo nel file', async () => {
  const file = await encodeBackup(payload, password)
  assert.equal(file.type, 'application/vnd.myllo.backup+json')
  assert.notEqual(await file.text().then(text => text.includes('Soggiorno')), true)
  assert.equal(await decodeBackup(file, password), payload)
})

test('crea salt e IV nuovi per ogni copia', async () => {
  const first = await encodeBackup(payload, password)
  const second = await encodeBackup(payload, password)
  assert.notEqual(await first.text(), await second.text())
})

test('rifiuta una passphrase errata senza rivelare i dettagli del file', async () => {
  const file = await encodeBackup(payload, password)
  await assert.rejects(() => decodeBackup(file, 'altra-passphrase'), BackupAuthenticationError)
})

test('rifiuta dati cifrati alterati con l’errore di autenticazione', async () => {
  const file = await encodeBackup(payload, password)
  const envelope = JSON.parse(await file.text())
  const bytes = Uint8Array.from(atob(envelope.ciphertext), value => value.charCodeAt(0))
  bytes[0] ^= 1
  envelope.ciphertext = btoa(String.fromCharCode(...bytes))
  await assert.rejects(
    () => decodeBackup(new Blob([JSON.stringify(envelope)]), password),
    BackupAuthenticationError,
  )
})

test('rifiuta file malformati e formati sconosciuti', async () => {
  await assert.rejects(() => decodeBackup(new Blob(['not json']), password), BackupFormatError)
  const file = await encodeBackup(payload, password)
  const envelope = JSON.parse(await file.text())
  envelope.version = 2
  await assert.rejects(() => decodeBackup(new Blob([JSON.stringify(envelope)]), password), BackupFormatError)
})

test('rifiuta input oltre i limiti prima di elaborare la crittografia', async () => {
  await assert.rejects(() => encodeBackup('x'.repeat(10 * 1024 * 1024 + 1), password), /dimensione massima/)
  await assert.rejects(() => encodeBackup(payload, 'short123'), /almeno 10/)
  await assert.rejects(() => decodeBackup(new Blob(['x'.repeat(14 * 1024 * 1024 + 1)]), password), BackupFormatError)
})
