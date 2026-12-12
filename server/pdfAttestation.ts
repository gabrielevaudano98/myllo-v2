import { createHash } from 'node:crypto'
import canonicalize from 'canonicalize'
import { issuedPdfRendererVersion } from '../src/issuedPdfRenderer.ts'
import { isIssuedPdfSnapshot } from '../src/issuedPdfSnapshot.ts'
import { maxPublicPdfBytes } from './customerAccess.ts'
import { verifyIssuedPdf } from './verifyIssuedPdf.ts'

type RevisionScope = Readonly<{
  workspaceId: string
  quoteId: string
  revisionId: string
  recoveryEpoch: string
}>

export type SealedPdfIdentity = Readonly<{
  workspaceId: string
  documentId: string
  key: string
  version: string
}>

export type PdfRevisionForVerification = Readonly<{
  scope: RevisionScope
  origin: 'myllo' | 'legacy'
  rendererVersion: number
  calculationVersion: string
  snapshot: unknown
  snapshotSha256: string
  renderRequestSha256: string
  mediaSetSha256: string
  pdf: Readonly<{
    identity: SealedPdfIdentity
    sha256: string
    byteCount: number
  }>
}>

type PdfAttestation = Readonly<{
  scope: RevisionScope
  sealedVersion: string
  rendererVersion: number
  snapshotSha256: string
  renderRequestSha256: string
  mediaSetSha256: string
  pdfSha256: string
}>

export type PdfAttestationPorts = {
  // Resolve the verified revision and sealed artifact in the requested workspace and recovery epoch.
  loadRevision(scope: RevisionScope): Promise<PdfRevisionForVerification | null>
  // Resolve exactly this private object version. Enforce maxBytes even while reading the stream.
  readSealedPdf(identity: SealedPdfIdentity, maxBytes: number): Promise<{ version: string; bytes: Uint8Array } | null>
  // Atomically recheck the full revision, sealed identity, artifact state and recovery epoch.
  // Return true for a new receipt or an identical existing receipt while all preconditions hold.
  storeIfCurrent(revision: PdfRevisionForVerification, receipt: PdfAttestation): Promise<boolean>
}

const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')

function canonicalDigest(value: unknown): string {
  const serialized = canonicalize(value)
  if (serialized === undefined) throw new TypeError('Expected JSON')
  return sha256(serialized)
}

function sameScope(left: RevisionScope, right: RevisionScope) {
  return left.workspaceId === right.workspaceId && left.quoteId === right.quoteId
    && left.revisionId === right.revisionId && left.recoveryEpoch === right.recoveryEpoch
}

export function pdfProjectionDigests(snapshot: unknown, calculationVersion: string) {
  if (!isIssuedPdfSnapshot(snapshot) || !calculationVersion) throw new TypeError('Invalid PDF projection')

  const { rows, ...header } = snapshot
  const fields = [calculationVersion, ...Object.values(header), ...rows.flatMap(row => Object.values(row))]
  if (fields.some(value => typeof value === 'string' && /[\uD800-\uDFFF]/u.test(value))) {
    throw new TypeError('Expected well-formed Unicode')
  }

  // JSON removes absent optional fields. Canonicalization then normalizes ordering.
  const projection = JSON.parse(JSON.stringify(snapshot)) as unknown
  return {
    snapshotSha256: canonicalDigest(projection),
    renderRequestSha256: canonicalDigest({
      rendererVersion: issuedPdfRendererVersion,
      calculationVersion,
      snapshot: projection,
      media: [],
    }),
    mediaSetSha256: canonicalDigest([]),
  }
}

export async function attestSealedPdf(
  scope: RevisionScope,
  ports: PdfAttestationPorts,
): Promise<'verified' | 'unavailable' | 'mismatch' | 'stale'> {
  const request = { ...scope }
  try {
    const found = await ports.loadRevision(request)
    if (!found || !sameScope(found.scope, request)) return 'unavailable'
    const revision = structuredClone(found)
    const { pdf, snapshot, rendererVersion } = revision
    if (revision.origin !== 'myllo' || rendererVersion !== issuedPdfRendererVersion
      || pdf.identity.workspaceId !== request.workspaceId || !pdf.identity.documentId
      || !pdf.identity.key || !pdf.identity.version || !Number.isSafeInteger(pdf.byteCount)
      || pdf.byteCount < 5 || pdf.byteCount > maxPublicPdfBytes) return 'mismatch'

    let digests: ReturnType<typeof pdfProjectionDigests>
    try {
      digests = pdfProjectionDigests(snapshot, revision.calculationVersion)
    } catch (error) {
      if (error instanceof TypeError) return 'mismatch'
      throw error
    }
    if (digests.snapshotSha256 !== revision.snapshotSha256
      || digests.renderRequestSha256 !== revision.renderRequestSha256
      || digests.mediaSetSha256 !== revision.mediaSetSha256) return 'mismatch'

    const object = await ports.readSealedPdf({ ...pdf.identity }, pdf.byteCount)
    if (!object) return 'unavailable'
    if (object.version !== pdf.identity.version || object.bytes.byteLength !== pdf.byteCount) return 'mismatch'
    const bytes = Buffer.from(object.bytes)
    if (sha256(bytes) !== pdf.sha256 || !await verifyIssuedPdf(snapshot, rendererVersion, bytes)) return 'mismatch'

    const stored = await ports.storeIfCurrent(revision, {
      scope: request,
      sealedVersion: pdf.identity.version,
      rendererVersion,
      ...digests,
      pdfSha256: pdf.sha256,
    })
    return stored ? 'verified' : 'stale'
  } catch {
    return 'unavailable'
  }
}
