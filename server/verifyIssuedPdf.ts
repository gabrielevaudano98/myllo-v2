import { readFile } from 'node:fs/promises'
import {
  issuedPdfRendererVersion,
  renderIssuedPdfBytes,
} from '../src/issuedPdfRenderer.ts'
import { isIssuedPdfSnapshot } from '../src/issuedPdfSnapshot.ts'
import { maxPublicPdfBytes } from './customerAccess.ts'

const regularFont = new URL('../src/assets/archivo-pdf-regular.ttf', import.meta.url)
const boldFont = new URL('../src/assets/archivo-pdf-bold.ttf', import.meta.url)

/**
 * Replay a trusted, already approved customer projection against a sealed PDF.
 * Success here is one prerequisite for publication, alongside scope and digest checks.
 */
export async function verifyIssuedPdf(
  snapshot: unknown,
  rendererVersion: number,
  sealedPdf: Uint8Array,
): Promise<boolean> {
  if (rendererVersion !== issuedPdfRendererVersion || !isIssuedPdfSnapshot(snapshot) || sealedPdf.byteLength < 5
    || sealedPdf.byteLength > maxPublicPdfBytes) return false

  const expected = Buffer.from(sealedPdf)
  try {
    const fonts = await Promise.all([readFile(regularFont, 'base64'), readFile(boldFont, 'base64')])
    const rendered = await renderIssuedPdfBytes(snapshot, fonts)
    return expected.equals(Buffer.from(rendered))
  } catch {
    return false
  }
}
