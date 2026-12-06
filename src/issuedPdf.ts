import { jsPDF } from 'jspdf'

// Static instances of Archivo[wdth,wght].ttf (google/fonts@6c70c829).
// FontTools instancer: wdth=100 with wght=400 and wght=700. See archivo-OFL.txt.
import regularUrl from './assets/archivo-pdf-regular.ttf?url'
import boldUrl from './assets/archivo-pdf-bold.ttf?url'

export type IssuedPdfSnapshot = {
  reference: string
  title: string
  client: string
  issuedAt: number
  style: 'essential' | 'band'
  rows: { description: string; detail?: string; amount?: string }[]
  subtotal?: string
  discount?: string
  total: string
}

class PdfRenderingError extends Error {
  override name = 'PdfRenderingError'
}

export const issuedPdfRendererVersion = 1

const ink = '#14251b'
const muted = '#435548'
const fill = '#e9eee2'
const line = '#dbe3d7'
const fontFamily = 'Archivo'
const dateFormat = new Intl.DateTimeFormat('it-IT', { dateStyle: 'short', timeZone: 'Europe/Rome' })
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
  const [regular, bold] = await pdfFonts()
  const doc = new jsPDF({ format: 'a4', unit: 'mm', compress: true, putOnlyUsedFonts: true })
  const issuedDate = new Date(snapshot.issuedAt)
  doc.setCreationDate(issuedDate)
  doc.setLanguage('it')
  doc.setProperties({ title: `Preventivo ${snapshot.reference}`, creator: 'Myllo' })
  doc.addFileToVFS('Archivo-Regular.ttf', regular)
  doc.addFont('Archivo-Regular.ttf', fontFamily, 'normal')
  doc.addFileToVFS('Archivo-Bold.ttf', bold)
  doc.addFont('Archivo-Bold.ttf', fontFamily, 'bold')

  const margin = 18
  const right = doc.internal.pageSize.getWidth() - margin
  const bottom = doc.internal.pageSize.getHeight() - 24
  const contentWidth = right - margin
  let y = 0

  function setText(size: number, weight: 'normal' | 'bold', color: string) {
    doc.setFont(fontFamily, weight)
    doc.setFontSize(size)
    doc.setTextColor(color)
  }

  function printable(value: string) {
    const text = value.normalize('NFC').replace(/\s+/gu, ' ').trim()
    const metadata = doc.getFont().metadata as { characterToGlyph: (code: number) => number }
    if (Array.from(text).some(character => {
      const code = character.codePointAt(0)!
      return code > 0xffff || !metadata.characterToGlyph(code)
    })) {
      throw new PdfRenderingError('Il preventivo contiene caratteri non supportati dal PDF. Modifica il testo e riprova.')
    }
    return text
  }

  function page() {
    if (y) doc.addPage()
    if (snapshot.style === 'band') {
      doc.setFillColor(ink)
      doc.rect(0, 0, doc.internal.pageSize.getWidth(), 30, 'F')
    }
    const headerColor = snapshot.style === 'band' ? '#ffffff' : ink
    setText(14, 'bold', headerColor)
    doc.text('Preventivo lavori', margin, 17)
    setText(10, 'normal', headerColor)
    doc.text(printable(snapshot.reference), right, 17, { align: 'right' })
    doc.text(dateFormat.format(issuedDate), right, 23, { align: 'right' })
    y = 40
  }

  function ensureSpace(height: number) {
    if (y + height > bottom) page()
  }

  function writeText(value: string, width: number, size: number, weight: 'normal' | 'bold', color: string, step: number) {
    setText(size, weight, color)
    const wrapped = doc.splitTextToSize(printable(value), width) as string[]
    for (const piece of wrapped) {
      ensureSpace(step)
      setText(size, weight, color)
      doc.text(piece, margin, y)
      y += step
    }
  }

  page()
  writeText(snapshot.title, contentWidth, 23, 'bold', ink, 10)
  if (snapshot.client) writeText(`Per ${snapshot.client}`, contentWidth, 11, 'normal', muted, 6)
  y += 6

  for (const row of snapshot.rows) {
    ensureSpace(14)
    doc.setDrawColor(line)
    doc.line(margin, y - 5, right, y - 5)
    let descriptionWidth = contentWidth
    if (row.amount !== undefined) {
      setText(11, 'bold', ink)
      const amount = printable(row.amount)
      descriptionWidth -= doc.getTextWidth(amount) + 9
      doc.text(amount, right, y, { align: 'right' })
    }
    writeText(row.description, descriptionWidth, 11, 'bold', ink, 5.5)
    if (row.detail) writeText(row.detail, descriptionWidth, 10, 'normal', muted, 5)
    y += 7
  }

  function summaryItem(label: string, value: string) {
    setText(11, 'normal', muted)
    doc.text(label, margin, y)
    doc.text(printable(value), right, y, { align: 'right' })
    y += 6
  }

  ensureSpace(15 + (snapshot.subtotal !== undefined ? 6 : 0) + (snapshot.discount !== undefined ? 6 : 0))
  if (snapshot.subtotal !== undefined) summaryItem('Subtotale', snapshot.subtotal)
  if (snapshot.discount !== undefined) summaryItem('Sconto', `− ${snapshot.discount}`)
  doc.setFillColor(fill)
  doc.roundedRect(margin - 2, y - 6, contentWidth + 4, 14, 2, 2, 'F')
  setText(11, 'bold', ink)
  doc.text('Totale prima dell’eventuale IVA', margin + 2, y + 2)
  doc.text(printable(snapshot.total), right - 2, y + 2, { align: 'right' })

  const totalPages = doc.getNumberOfPages()
  for (let current = 1; current <= totalPages; current++) {
    doc.setPage(current)
    setText(9, 'normal', muted)
    doc.text(`Pagina ${current} di ${totalPages}`, right, bottom + 12, { align: 'right' })
  }

  return doc.output('blob')
}
