import { customerTokenDigest, isCustomerAccessRecord, maxPublicPdfBytes, verifyCustomerAccess, type CustomerAccessRecord } from './customerAccess.ts'


type ResolvedAccess = {
  record: CustomerAccessRecord
  revokedAt: number | null
}

type CustomerStorage = {
  /** A purpose-specific index for public reads. Owners and generic data are outside this port. */
  findAccessByDigest(digest: string): Promise<ResolvedAccess | null>
  /** Resolves the exact immutable, attested object behind this access, including its workspace. */
  readAttestedPdf(accessId: string): Promise<Uint8Array | null>
}

const publicHeaders = {
  'cache-control': 'private, no-store',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex, nofollow, noarchive',
  'x-content-type-options': 'nosniff',
}

const pageHeaders = {
  ...publicHeaders,
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': "default-src 'none'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
}

const unavailablePage = '<!doctype html><html lang="it"><meta charset="utf-8"><title>Preventivo non disponibile</title><h1>Preventivo non disponibile</h1><p>Chiedi un nuovo link a chi ti ha inviato il preventivo.</p></html>'

export function publicCustomerApi(storage: CustomerStorage, clock = Date.now) {
  return async (request: Request): Promise<Response> => {
    const unavailable = () => new Response(request.method === 'HEAD' ? null : unavailablePage, { status: 404, headers: pageHeaders })
    if (request.method !== 'GET' && request.method !== 'HEAD') return unavailable()
    const url = new URL(request.url)
    const match = /^\/p\/([A-Za-z0-9_-]{43})(\/document\.pdf)?$/.exec(url.pathname)
    if (!match) return unavailable()
    const [, token, download] = match

    try {
      const digest = customerTokenDigest(token)
      const access = await storage.findAccessByDigest(digest)
      const now = clock()
      if (!access || access.revokedAt !== null || !isCustomerAccessRecord(access.record)
        || access.record.tokenDigest !== digest || access.record.issuedAt > now || access.record.expiresAt <= now
        || access.record.pdfBytes < 5 || access.record.pdfBytes > maxPublicPdfBytes) return unavailable()
      const stored = await storage.readAttestedPdf(access.record.id)
      if (!stored || stored.byteLength !== access.record.pdfBytes) return unavailable()
      const bytes = new Uint8Array(stored)
      if (new TextDecoder().decode(bytes.subarray(0, 5)) !== '%PDF-' || !verifyCustomerAccess(access.record, token, bytes, clock())) return unavailable()

      const latest = await storage.findAccessByDigest(digest)
      if (!latest || latest.revokedAt !== null || !isCustomerAccessRecord(latest.record)
        || latest.record.id !== access.record.id || latest.record.documentId !== access.record.documentId
        || latest.record.pdfSha256 !== access.record.pdfSha256 || latest.record.tokenDigest !== digest
        || latest.record.expiresAt <= clock()) return unavailable()

      if (download) {
        const inline = url.searchParams.get('view') === 'inline'
        return new Response(request.method === 'HEAD' ? null : bytes, {
          headers: {
            ...publicHeaders,
            'content-type': 'application/pdf',
            'content-length': String(bytes.byteLength),
            'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="preventivo.pdf"`,
            'content-security-policy': "default-src 'none'; frame-ancestors 'self'",
          },
        })
      }

      const path = `/p/${token}/document.pdf`
      const content = `<!doctype html><html lang="it"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Preventivo Myllo</title><h1>Il tuo preventivo</h1><p><a href="${path}">Scarica PDF</a></p><iframe title="Preventivo PDF" src="${path}?view=inline" width="100%" height="720"></iframe></html>`
      return new Response(request.method === 'HEAD' ? null : content, { headers: pageHeaders })
    } catch {
      return unavailable()
    }
  }
}
