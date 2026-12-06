import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'

/** Local-lab technical bounds only; a product default expiry is intentionally not set here. */
export const maxPublicPdfBytes = 4_000_000

export const customerAccessTtl = {
  minimumMs: 60_000,
  maximumMs: 365 * 24 * 60 * 60 * 1000,
} as const

export type CustomerAccessRecord = Readonly<{
  id: string
  draftId: string
  documentId: string
  tokenDigest: string
  pdfSha256: string
  pdfBytes: number
  issuedAt: number
  expiresAt: number
}>

export type CreateCustomerAccessInput = {
  draftId: string
  documentId: string
  pdfBytes: Uint8Array
}

export class CustomerAccessError extends Error {
  constructor(message: string) { super(message); this.name = 'CustomerAccessError' }
}

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
}

function validTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    && value <= 8_640_000_000_000_000
}

function validSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

function canonicalToken(token: string): boolean {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return false
  const decoded = Buffer.from(token, 'base64url')
  return decoded.byteLength === 32 && decoded.toString('base64url') === token
}

/** Lookup digest of a canonical, random 32-byte URL-safe token. */
export function customerTokenDigest(token: string): string {
  if (!canonicalToken(token)) throw new CustomerAccessError('Il link privato non è valido.')
  return digest(Buffer.from(token, 'base64url'))
}

/** Create a link record after confirming the bytes match the sealed PDF's known digest. */
export function createCustomerAccess(
  document: CreateCustomerAccessInput,
  expectedPdfSha256: string,
  expiresAt: number,
  now = Date.now(),
): { record: CustomerAccessRecord; token: string } {
  if (!validId(document.draftId) || !validId(document.documentId) || !(document.pdfBytes instanceof Uint8Array)) {
    throw new CustomerAccessError('Il documento da condividere non è valido.')
  }
  if (document.pdfBytes.byteLength < 5 || document.pdfBytes.byteLength > maxPublicPdfBytes
    || new TextDecoder().decode(document.pdfBytes.subarray(0, 5)) !== '%PDF-') {
    throw new CustomerAccessError('Il PDF non è valido o supera 4 MB.')
  }
  if (!validSha256(expectedPdfSha256) || digest(document.pdfBytes) !== expectedPdfSha256) {
    throw new CustomerAccessError('Il PDF non corrisponde alla copia archiviata e verificata.')
  }
  if (!validTimestamp(now) || !validTimestamp(expiresAt)
    || expiresAt - now < customerAccessTtl.minimumMs || expiresAt - now > customerAccessTtl.maximumMs) {
    throw new CustomerAccessError('La scadenza del link deve essere tra un minuto e un anno.')
  }
  const token = randomBytes(32).toString('base64url')
  const record: CustomerAccessRecord = Object.freeze({
    id: randomUUID(), draftId: document.draftId, documentId: document.documentId,
    tokenDigest: customerTokenDigest(token), pdfSha256: expectedPdfSha256,
    pdfBytes: document.pdfBytes.byteLength, issuedAt: now, expiresAt,
  })
  return { record, token }
}

/** Validate a restored/persisted access row before trusting it. It deliberately contains no bearer token. */
export function isCustomerAccessRecord(value: unknown): value is CustomerAccessRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Partial<CustomerAccessRecord>
  const keys = Object.keys(value)
  return keys.length === 8 && keys.every(key => ['id', 'draftId', 'documentId', 'tokenDigest', 'pdfSha256', 'pdfBytes', 'issuedAt', 'expiresAt'].includes(key))
    && validId(record.id) && validId(record.draftId) && validId(record.documentId)
    && validSha256(record.tokenDigest) && validSha256(record.pdfSha256)
    && typeof record.pdfBytes === 'number' && Number.isSafeInteger(record.pdfBytes) && record.pdfBytes >= 5 && record.pdfBytes <= maxPublicPdfBytes
    && validTimestamp(record.issuedAt) && validTimestamp(record.expiresAt)
    && record.expiresAt - record.issuedAt >= customerAccessTtl.minimumMs
    && record.expiresAt - record.issuedAt <= customerAccessTtl.maximumMs
}

/** Authenticate the bearer token and verify expiry plus the exact immutable PDF bytes before serving. */
export function verifyCustomerAccess(
  record: CustomerAccessRecord,
  token: string,
  pdfBytes: Uint8Array,
  now = Date.now(),
): boolean {
  if (!isCustomerAccessRecord(record) || !validTimestamp(now) || now < record.issuedAt || now >= record.expiresAt
    || !(pdfBytes instanceof Uint8Array) || pdfBytes.byteLength !== record.pdfBytes) return false
  try {
    const supplied = Buffer.from(customerTokenDigest(token), 'hex')
    const expected = Buffer.from(record.tokenDigest, 'hex')
    return timingSafeEqual(supplied, expected) && digest(pdfBytes) === record.pdfSha256
  } catch {
    return false
  }
}
