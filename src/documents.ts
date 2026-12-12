import type { IssuedPdfSnapshot } from './issuedPdf'
import { defaultPresentation, displayTitle, estimate, euro, previewProblem, quantityText, type Draft } from './quote'

export type ArchivedDocument = {
  id: string
  draftId: string
  draftRevision: number
  calculationVersion: number
  rendererVersion: number
  sha256: string
  snapshot: IssuedPdfSnapshot
  pdf: Blob
}

export function visibleQuote(draft: Draft, amounts: ReturnType<typeof estimate>) {
  const appearance = draft.presentation ?? defaultPresentation
  return {
    title: displayTitle(draft),
    client: draft.client.trim(),
    style: appearance.style,
    rows: amounts.rows.map(({ line, room, unit, quantity, rate, amount }) => {
      const symbol = unit === 'sqm' ? 'm²' : 'h'
      return {
        description: room ? `${room.name} · ${line.label}` : line.label,
        detail: appearance.showMeasures && unit !== 'fixed' && quantity !== null && rate !== null
          ? `${quantityText(quantity)} ${symbol} × ${euro(rate)}/${symbol}` : undefined,
        amount: appearance.showRowAmounts && amount !== null ? euro(amount) : undefined,
      }
    }),
    subtotal: amounts.discount > 0 && amounts.subtotal !== null ? euro(amounts.subtotal) : undefined,
    discount: amounts.discount > 0 ? euro(amounts.discount) : undefined,
    total: amounts.total !== null ? euro(amounts.total) : '—',
  } satisfies Omit<IssuedPdfSnapshot, 'reference' | 'issuedAt'>
}

export async function pdfDigest(pdf: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await pdf.arrayBuffer())
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function prepareDocument(draft: Draft): Promise<ArchivedDocument> {
  if (previewProblem(draft)) throw new Error('incomplete-draft')
  const id = crypto.randomUUID()
  const amounts = estimate(draft)
  const snapshot = {
    ...visibleQuote(draft, amounts),
    reference: `P-${id.toUpperCase()}`,
    issuedAt: Date.now(),
  }
  const { renderIssuedPdf, issuedPdfRendererVersion } = await import('./issuedPdf')
  const pdf = await renderIssuedPdf(snapshot)
  return {
    id,
    draftId: draft.id,
    draftRevision: draft.revision + 1,
    calculationVersion: amounts.version,
    rendererVersion: issuedPdfRendererVersion,
    sha256: await pdfDigest(pdf),
    snapshot,
    pdf,
  }
}
