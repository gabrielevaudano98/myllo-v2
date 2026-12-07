import { maxPrivatePdfBytes, sealUploadedPdf, type PdfSealingPorts } from './pdfSealing.ts'
import { requireWorkspace, uuid, WorkspaceError, type FindOwnedWorkspace, type SessionVerifier, type Workspace } from './workspace.ts'

type UploadScope = Parameters<PdfSealingPorts['loadReservation']>[0]
type PdfRepository = {
  ports: PdfSealingPorts
  reserve(scope: UploadScope, sha256: string, byteCount: number): Promise<boolean>
}
type Document = { documentId: string; sha256: string; bytes: number; mediaType: 'application/pdf' }
type Operation = { workspaceId: string; recoveryEpoch: string; idempotencyKey: string } & (
  | { kind: 'reserve'; document: Document }
  | { kind: 'complete'; documentId: string }
)

export type PdfUploadApiDependencies = {
  verifySession: SessionVerifier
  findOwnedWorkspace: FindOwnedWorkspace
  repository: PdfRepository
  browserOrigins: ReadonlySet<string>
  storageOrigins: ReadonlySet<string>
  // Persist the operation identity before side effects. Exact retries are accepted.
  claimOperation(operation: Operation): Promise<'accepted' | 'conflict' | 'stale'>
  // Return retry delay in seconds when the workspace has exceeded its quota.
  limit(workspace: Workspace, kind: Operation['kind']): Promise<number | 'stale' | null>
  // Sign only the specified private staging PUT and bind the supplied constraints.
  signStagingPut(input: {
    key: string; mediaType: 'application/pdf'; sha256: string; byteCount: number; expiresAt: number
  }): Promise<{ uploadUrl: string; requiredHeaders: Record<string, string> }>
  clock?: () => number
}

const headers = {
  'cache-control': 'private, no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-robots-tag': 'noindex, nofollow',
}
const uploadWindowMs = 5 * 60 * 1000
const maxMetadataBytes = 2048
const stagingHeaders = new Set(['content-type', 'if-none-match', 'x-amz-checksum-sha256', 'x-amz-content-sha256'])

function canonicalId(value: unknown): value is string {
  return typeof value === 'string' && uuid.test(value) && value === value.toLowerCase()
}

function exactObject(value: unknown, keys: string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

function documentMetadata(value: unknown): Document | null {
  if (!exactObject(value, ['documentId', 'sha256', 'bytes', 'mediaType'])
    || !canonicalId(value.documentId) || typeof value.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.sha256)
    || typeof value.bytes !== 'number' || !Number.isSafeInteger(value.bytes) || value.bytes < 5
    || value.bytes > maxPrivatePdfBytes || value.mediaType !== 'application/pdf') return null
  return { documentId: value.documentId, sha256: value.sha256, bytes: value.bytes, mediaType: value.mediaType }
}

function problem(status: number, code: string, title: string, retryAfter?: number) {
  return Response.json({ type: 'about:blank', title, status, code }, {
    status,
    headers: {
      ...headers, 'content-type': 'application/problem+json',
      ...(retryAfter === undefined ? {} : { 'retry-after': String(retryAfter) }),
    },
  })
}

const invalid = () => problem(422, 'invalid_upload', 'I dati del caricamento non sono validi.')
const stale = () => problem(410, 'recovery_epoch_changed', 'Lo stato dello spazio è cambiato. Aggiorna i dati e riprova.')
const unavailable = () => problem(503, 'service_unavailable', 'Servizio temporaneamente non disponibile.', 5)
const conflict = () => problem(409, 'document_conflict', 'Il PDF non corrisponde alla prenotazione.')

async function readMetadata(request: Request) {
  if (!request.body || request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json'
    || request.headers.has('content-encoding')) return null
  const length = request.headers.get('content-length')
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > maxMetadataBytes)) return null

  const reader = request.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0
  let json = ''
  try {
    for (;;) {
      const result = await reader.read()
      if (result.done) break
      bytes += result.value.byteLength
      if (bytes > maxMetadataBytes) return null
      json += decoder.decode(result.value, { stream: true })
    }
    return JSON.parse(json + decoder.decode()) as unknown
  } catch {
    return null
  } finally {
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

function authenticationRequest(request: Request, allowedOrigins: ReadonlySet<string>) {
  const origin = request.headers.get('origin')
  const authHeaders = new Headers(request.headers)
  if (origin === null) {
    // An origin-less request can use Android's bearer session, never a cookie session.
    const bearer = /^Bearer [^\s,]+$/i.test(authHeaders.get('authorization') ?? '')
    if (!bearer) {
      if (authHeaders.has('cookie')) return null
      throw new WorkspaceError(401)
    }
    authHeaders.delete('cookie')
  } else if (!allowedOrigins.has(origin)) {
    return null
  }
  return new Request(request.url, { method: request.method, headers: authHeaders })
}

export function pdfUploadApi(dependencies: PdfUploadApiDependencies) {
  const { verifySession, findOwnedWorkspace, repository, clock = Date.now } = dependencies
  return async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname
    const begin = path === '/v1/documents'
    const complete = /^\/v1\/documents\/([^/]+)\/complete$/u.exec(path)
    if (!begin && !complete) return new Response(null, { status: 404, headers })
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, allow: 'POST' } })

    try {
      const authRequest = authenticationRequest(request, dependencies.browserOrigins)
      if (!authRequest) return problem(403, 'origin_forbidden', 'Origine della richiesta non autorizzata.')
      const workspace = await requireWorkspace(authRequest, verifySession, findOwnedWorkspace, clock())
      const epoch = request.headers.get('x-myllo-recovery-epoch')
      const idempotencyKey = request.headers.get('idempotency-key')
      if (!canonicalId(epoch) || !canonicalId(idempotencyKey)) return invalid()
      if (epoch !== workspace.recoveryEpoch) return stale()
      const stillCurrent = async () => {
        const latest = await requireWorkspace(authRequest, verifySession, findOwnedWorkspace, clock())
        if (latest.workspaceId !== workspace.workspaceId) throw new WorkspaceError(403)
        return latest.recoveryEpoch === epoch
      }
      const conflictOrStale = async () => await stillCurrent() ? conflict() : stale()

      const delay = await dependencies.limit(workspace, begin ? 'reserve' : 'complete')
      if (delay === 'stale') return stale()
      if (delay !== null) {
        if (!Number.isSafeInteger(delay) || delay < 1) return unavailable()
        return problem(429, 'upload_rate_limited', 'Troppi caricamenti. Riprova tra poco.', delay)
      }

      const body = await readMetadata(request)
      if (!exactObject(body, begin ? ['origin', 'document'] : ['origin'])) return invalid()
      if (exactObject(body.origin, ['kind', 'associationId', 'deviceId']) && body.origin.kind === 'guest_import'
        && canonicalId(body.origin.associationId) && canonicalId(body.origin.deviceId)) {
        return problem(403, 'upload_origin_forbidden', 'Origine del caricamento non autorizzata.')
      }
      if (!exactObject(body.origin, ['kind']) || body.origin.kind !== 'workspace') return invalid()

      const document = begin ? documentMetadata(body.document) : null
      const documentId = document?.documentId ?? complete?.[1]
      if (!canonicalId(documentId)) return invalid()

      const scope: UploadScope = { workspaceId: workspace.workspaceId, recoveryEpoch: workspace.recoveryEpoch, documentId }
      const operation = { workspaceId: scope.workspaceId, recoveryEpoch: scope.recoveryEpoch, idempotencyKey }
      const claim = await dependencies.claimOperation(document
        ? { ...operation, kind: 'reserve', document }
        : { ...operation, kind: 'complete', documentId })
      if (claim === 'stale') return stale()
      if (claim !== 'accepted') return conflict()

      if (document && !await repository.reserve(scope, document.sha256, document.bytes)) return await conflictOrStale()
      const reservation = await repository.ports.loadReservation(scope)
      if (!reservation) return await conflictOrStale()
      const privateKey = `staging/pdf/${scope.workspaceId}/${epoch}/${documentId}`
      if (reservation.scope.workspaceId !== scope.workspaceId || reservation.scope.documentId !== documentId
        || reservation.scope.recoveryEpoch !== epoch || reservation.stagingKey !== privateKey) return conflict()

      if (document) {
        if (reservation.sha256 !== document.sha256 || reservation.byteCount !== document.bytes) return conflict()
        if (reservation.state === 'verified') return problem(409, 'document_already_verified', 'Il PDF è già verificato.')
        const expiresAt = clock() + uploadWindowMs
        const signed = await dependencies.signStagingPut({
          key: privateKey, mediaType: document.mediaType, sha256: document.sha256,
          byteCount: document.bytes, expiresAt,
        })
        const url = new URL(signed.uploadUrl)
        const required = new Headers(signed.requiredHeaders)
        if (url.protocol !== 'https:' || url.username || url.password || url.hash
          || !dependencies.storageOrigins.has(url.origin)
          || required.get('content-type') !== document.mediaType
          || [...required.keys()].some(key => !stagingHeaders.has(key))) return unavailable()
        if (!await stillCurrent()) return stale()
        if (clock() >= expiresAt) return unavailable()
        return Response.json({
          uploadUrl: signed.uploadUrl, requiredHeaders: Object.fromEntries(required),
          expiresAt: new Date(expiresAt).toISOString(), method: 'PUT',
        }, { status: 201, headers })
      }

      const ports: PdfSealingPorts = { ...repository.ports, loadReservation: async () => reservation }
      const result = await sealUploadedPdf(scope, ports)
      if (result === 'unavailable') return unavailable()
      if (result === 'mismatch') return conflict()
      if (result === 'stale') return await conflictOrStale()
      if (!await stillCurrent()) return stale()
      const state = result === 'sealed' ? 'verified' : 'awaiting_bytes'
      return Response.json({ id: documentId, sha256: reservation.sha256, state }, { headers })
    } catch (error) {
      if (error instanceof WorkspaceError) {
        return problem(error.status, error.status === 401 ? 'session_required' : 'workspace_forbidden', error.message)
      }
      return unavailable()
    }
  }
}
