import { PdfRenderingError, renderIssuedPdfBytes } from './issuedPdfRenderer.ts'
import type { IssuedPdfSnapshot } from './issuedPdfSnapshot.ts'

// Static instances of Archivo[wdth,wght].ttf (google/fonts@6c70c829).
// FontTools instancer: wdth=100 with wght=400 and wght=700. See archivo-OFL.txt.
import regularUrl from './assets/archivo-pdf-regular.ttf?url'
import boldUrl from './assets/archivo-pdf-bold.ttf?url'

export { issuedPdfRendererVersion } from './issuedPdfRenderer.ts'
export type { IssuedPdfSnapshot } from './issuedPdfSnapshot.ts'

let fonts: Promise<[string, string]> | undefined

async function loadFont(url: string) {
  const response = await fetch(url)
  if (!response.ok) throw new PdfRenderingError('Il carattere del PDF non è disponibile. Riprova dopo aver riaperto Myllo.')
  const bytes = new Uint8Array(await response.arrayBuffer())
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192))
  }
  return btoa(binary)
}

function pdfFonts() {
  fonts ??= Promise.all([loadFont(regularUrl), loadFont(boldUrl)]).catch(error => {
    fonts = undefined
    throw error
  })
  return fonts
}

export async function renderIssuedPdf(snapshot: IssuedPdfSnapshot): Promise<Blob> {
  const bytes = await renderIssuedPdfBytes(snapshot, await pdfFonts())
  return new Blob([bytes], { type: 'application/pdf' })
}
