import { createHash } from 'node:crypto'
import type { PdfAttestationPorts, SealedPdfIdentity } from './pdfAttestation.ts'

export const maxPrivatePdfBytes = 20_000_000

type UploadScope = Readonly<{ workspaceId: string; documentId: string; recoveryEpoch: string }>

type UploadReservation = Readonly<{
  scope: UploadScope
  stagingKey: string
  byteCount: number
  sha256: string
}> & (
  | Readonly<{ state: 'awaiting_bytes' }>
  | Readonly<{ state: 'verified'; sealed: SealedPdfIdentity }>
)

type SealedCandidate = Readonly<Omit<SealedPdfIdentity, 'version'>>

export type PdfSealingPorts = {
  // Resolve only an authorized reservation bound to its original recovery epoch.
  // Tombstoned objects are unavailable.
  loadReservation(scope: UploadScope): Promise<UploadReservation | null>
  // Storage adapters enforce the byte cap while streaming, before returning a buffer.
  readStagedPdf(key: string, maxBytes: number): Promise<{ mediaType: string; bytes: Uint8Array } | null>
  findSealedVersion(candidate: SealedCandidate): Promise<string | null>
  // Atomically create only. On a conflict, return the existing immutable generation.
  createSealedPdf(candidate: SealedCandidate, bytes: Uint8Array): Promise<string>
  readSealedPdf: PdfAttestationPorts['readSealedPdf']
  // Compare the entire reservation and current epoch in the same DB transaction as the write.
  // An identical committed receipt also succeeds. A stale write leaves the original and new object intact.
  commitIfCurrent(reservation: UploadReservation, sealed: SealedPdfIdentity): Promise<boolean>
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u
const sha256Hex = /^[a-f0-9]{64}$/u
const pdfHeader = Buffer.from('%PDF-')

function matchesBytes(bytes: Buffer, reservation: UploadReservation) {
  return bytes.length === reservation.byteCount && bytes.subarray(0, pdfHeader.length).equals(pdfHeader)
    && createHash('sha256').update(bytes).digest('hex') === reservation.sha256
}

export async function sealUploadedPdf(
  scope: UploadScope,
  ports: PdfSealingPorts,
): Promise<'sealed' | 'unavailable' | 'awaiting_bytes' | 'mismatch' | 'stale'> {
  const request = { ...scope }
  if (![request.workspaceId, request.documentId, request.recoveryEpoch].every(id => typeof id === 'string' && uuid.test(id))) return 'unavailable'
  try {
    const found = await ports.loadReservation({ ...request })
    if (!found || found.scope.workspaceId !== request.workspaceId || found.scope.documentId !== request.documentId
      || found.scope.recoveryEpoch !== request.recoveryEpoch) return 'unavailable'

    const reservation = structuredClone(found)
    const { byteCount, sha256, stagingKey } = reservation
    const candidate = {
      workspaceId: request.workspaceId,
      documentId: request.documentId,
      key: `sealed/pdf/${request.workspaceId}/${request.documentId}/${sha256}`,
    }
    if (!Number.isSafeInteger(byteCount) || byteCount < pdfHeader.length || byteCount > maxPrivatePdfBytes
      || !sha256Hex.test(sha256) || !stagingKey || stagingKey.startsWith('sealed/')) return 'mismatch'

    let version: string | null
    if (reservation.state === 'verified') {
      if (reservation.sealed.workspaceId !== candidate.workspaceId || reservation.sealed.documentId !== candidate.documentId
        || reservation.sealed.key !== candidate.key) return 'mismatch'
      version = reservation.sealed.version
    } else {
      version = await ports.findSealedVersion({ ...candidate })
      if (version === null) {
        const staged = await ports.readStagedPdf(stagingKey, byteCount)
        if (!staged) return 'awaiting_bytes'
        if (staged.mediaType !== 'application/pdf' || staged.bytes.byteLength !== byteCount) return 'mismatch'
        const bytes = Buffer.from(staged.bytes)
        if (!matchesBytes(bytes, reservation)) return 'mismatch'
        version = await ports.createSealedPdf({ ...candidate }, bytes)
      }
    }

    if (!version || version === 'null') return 'mismatch'
    const sealed = { ...candidate, version }
    const original = await ports.readSealedPdf({ ...sealed }, byteCount)
    if (!original) return 'unavailable'
    if (original.version !== version || original.bytes.byteLength !== byteCount
      || !matchesBytes(Buffer.from(original.bytes), reservation)) return 'mismatch'

    return await ports.commitIfCurrent(reservation, sealed) ? 'sealed' : 'stale'
  } catch {
    return 'unavailable'
  }
}
