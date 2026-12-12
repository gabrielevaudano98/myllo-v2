import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import {
  issuedPdfRendererVersion,
  renderIssuedPdfBytes,
} from '../src/issuedPdfRenderer.ts'
import type { IssuedPdfSnapshot } from '../src/issuedPdfSnapshot.ts'
import { verifyIssuedPdf } from './verifyIssuedPdf.ts'

const snapshot: IssuedPdfSnapshot = {
  reference: 'P-PROVA',
  issuedAt: Date.UTC(2026, 9, 24, 22, 30),
  title: 'Tinteggiatura appartamento',
  client: 'Cliente di prova',
  style: 'band',
  rows: [{ description: 'Soggiorno · Pittura lavabile', detail: '25 m²', amount: '€ 450,00' }],
  total: '€ 450,00',
}

test('il replay produce gli stessi byte con un fuso diverso', async () => {
  const fonts = await Promise.all([
    readFile(new URL('../src/assets/archivo-pdf-regular.ttf', import.meta.url), 'base64'),
    readFile(new URL('../src/assets/archivo-pdf-bold.ttf', import.meta.url), 'base64'),
  ])
  const previous = process.env.TZ
  try {
    process.env.TZ = 'Europe/Rome'
    const original = new Uint8Array(await renderIssuedPdfBytes(snapshot, fonts))
    process.env.TZ = 'America/Los_Angeles'
    assert.equal(await verifyIssuedPdf(snapshot, issuedPdfRendererVersion, original), true)
    assert.equal(await verifyIssuedPdf(snapshot, 1, original), false)
    assert.equal(await verifyIssuedPdf({
      ...snapshot,
      rows: [{ ...snapshot.rows[0], detail: '30 m²' }],
    }, issuedPdfRendererVersion, original), false)

    assert.equal(await verifyIssuedPdf({ ...snapshot, media: ['private-photo'] }, issuedPdfRendererVersion, original), false)

    const altered = original.slice()
    altered[altered.length - 1] ^= 1
    assert.equal(await verifyIssuedPdf(snapshot, issuedPdfRendererVersion, altered), false)
    assert.equal(await verifyIssuedPdf(snapshot, issuedPdfRendererVersion, original.subarray(0, 100)), false)
  } finally {
    if (previous === undefined) delete process.env.TZ
    else process.env.TZ = previous
  }
})
