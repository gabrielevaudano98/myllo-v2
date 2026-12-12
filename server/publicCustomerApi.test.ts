import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createCustomerAccess } from './customerAccess.ts'
import { publicCustomerApi } from './publicCustomerApi.ts'

test('il link privato consulta solo i byte attestati e risponde in modo neutro a revoca e scadenza', async () => {
  const validPdf = new TextEncoder().encode('%PDF-1.7\nSynthetic fixture\n%%EOF')
  const sha256 = createHash('sha256').update(validPdf).digest('hex')
  const initialTime = 100
  const expiresAt = initialTime + 65_000
  const { record, token } = createCustomerAccess({ draftId: 'draft', documentId: 'pdf', pdfBytes: validPdf }, sha256, expiresAt, initialTime)
  let now = initialTime
  let revokedAt: number | null = null
  let bytes = validPdf
  let lookupCount = 0
  let reads = 0
  let revokeDuringRead = false
  const handle = publicCustomerApi({
    async findAccessByDigest(digest) {
      lookupCount++
      return digest === record.tokenDigest ? { record, revokedAt } : null
    },
    async readAttestedPdf(id) {
      assert.equal(id, record.id)
      reads++
      if (revokeDuringRead) revokedAt = now
      return bytes
    },
  }, () => now)
  const call = (path: string, method = 'GET') => handle(new Request('https://fixture.invalid' + path, { method }))
  const path = `/p/${token}`
  const html = await call(path)
  assert.equal(html.status, 200)
  assert.match(await html.text(), /Scarica PDF/)
  assert.equal(html.headers.get('cache-control'), 'private, no-store')
  assert.equal(html.headers.get('referrer-policy'), 'no-referrer')
  const pdf = await call(path + '/document.pdf')
  assert.equal(pdf.headers.get('content-disposition'), 'attachment; filename="preventivo.pdf"')
  assert.deepEqual(new Uint8Array(await pdf.arrayBuffer()), validPdf)
  const inline = await call(path + '/document.pdf?view=inline', 'HEAD')
  assert.match(inline.headers.get('content-disposition') ?? '', /^inline/)
  assert.equal((await inline.arrayBuffer()).byteLength, 0)
  assert.equal((await call(path + '/document.pdf', 'POST')).status, 404)
  const absent = await call('/p/non-valido')
  const absentBody = await absent.text()
  assert.equal(absent.status, 404)
  assert.equal(lookupCount, 6)

  revokedAt = now
  assert.equal(await (await call(path)).text(), absentBody)
  revokedAt = null
  now = expiresAt
  assert.equal(await (await call(path + '/document.pdf')).text(), absentBody)
  assert.equal(reads, 3)
  now = initialTime
  revokeDuringRead = true
  assert.equal(await (await call(path + '/document.pdf')).text(), absentBody)
  revokeDuringRead = false
  revokedAt = null
  bytes = new Uint8Array(validPdf)
  bytes[10] ^= 1
  assert.equal(await (await call(path)).text(), absentBody)
  assert.equal(await (await call(path + '/document.pdf')).text(), absentBody)
})
