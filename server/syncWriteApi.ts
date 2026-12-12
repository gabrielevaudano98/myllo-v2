import { parseSyncDeviceScope, parseSyncPartyBatch, type ApplySyncCommands, type SyncDeviceScope } from './syncCommands.ts'
import { syncHttpEndpoint, syncHttpJson, syncHttpProblem, type SyncHttpAccess } from './syncHttp.ts'
import { syncLimits } from './sync.ts'
import type { createSyncWriteLeaseCodec } from './syncWriteLease.ts'
import { WorkspaceError, type VerifiedSession } from './workspace.ts'

type SyncWriteApiDependencies = SyncHttpAccess & {
  applyCommands: ApplySyncCommands
  writeLeases: Pick<ReturnType<typeof createSyncWriteLeaseCodec>, 'issue'>
  authorizeDevice(session: VerifiedSession, scope: SyncDeviceScope): Promise<'authorized' | 'not_authorized' | 'stale_epoch'>
}

const invalid = () => syncHttpProblem(422, 'invalid_sync_request', 'I dati di sincronizzazione non sono validi o non sono supportati.')
const oversized = () => syncHttpProblem(413, 'sync_request_too_large', 'Il gruppo di modifiche da inviare è troppo grande.')
const stale = () => syncHttpProblem(410, 'sync_bootstrap_required', 'Scarica una nuova copia dello spazio prima di inviare altre modifiche.')

async function readJson(request: Request): Promise<{ kind: 'json'; value: unknown } | { kind: 'invalid' | 'too_large' }> {
  if (!request.body || request.headers.has('content-encoding')
    || request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    return { kind: 'invalid' }
  }
  const contentLength = request.headers.get('content-length')
  if (contentLength !== null && !/^\d+$/u.test(contentLength)) return { kind: 'invalid' }
  if (contentLength !== null && Number(contentLength) > syncLimits.requestBytes) return { kind: 'too_large' }
  const reader = request.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0
  let json = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > syncLimits.requestBytes) return { kind: 'too_large' }
      json += decoder.decode(value, { stream: true })
    }
    return { kind: 'json', value: JSON.parse(json + decoder.decode()) }
  } catch {
    return { kind: 'invalid' }
  } finally {
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export function syncWriteApi({ applyCommands, writeLeases, authorizeDevice, ...access }: SyncWriteApiDependencies) {
  const clock = access.clock ?? Date.now
  function deviceEndpoint<T extends SyncDeviceScope>(
    path: string, parse: (value: unknown) => T | 'too_large' | null,
    handle: (session: VerifiedSession, data: T) => Response | Promise<Response>,
  ) {
    return syncHttpEndpoint(path, 'POST', access, async (session, request) => {
      const json = await readJson(request)
      if (json.kind !== 'json') return json.kind === 'too_large' ? oversized() : invalid()
      const data = parse(json.value)
      if (data === 'too_large') return oversized()
      if (!data) return invalid()
      const { deviceId, recoveryEpoch } = data
      const authorized = await authorizeDevice(session, { deviceId, recoveryEpoch })
      if (session.expiresAt <= clock()) throw new WorkspaceError(401)
      if (authorized === 'not_authorized') throw new WorkspaceError(403)
      if (authorized === 'stale_epoch') return stale()
      return handle(session, data)
    })
  }

  const issue = deviceEndpoint('/v1/sync/leases', parseSyncDeviceScope, (session, { deviceId, recoveryEpoch }) => {
    const { issuer, subject, workspaceId } = session
    const issued = writeLeases.issue({ deviceId, recoveryEpoch, issuer, subject, workspaceId }, clock())
    return syncHttpJson({ ...issued, recoveryEpoch }, 201)
  })
  const apply = deviceEndpoint('/v1/sync/commands', parseSyncPartyBatch, async (session, batch) => {
    const result = await applyCommands(session, batch)
    if (result.kind === 'not_authorized') throw new WorkspaceError(403)
    if (result.kind === 'stale_epoch') return stale()
    return syncHttpJson({ receipts: result.receipts })
  })
  return (request: Request) => new URL(request.url).pathname === '/v1/sync/leases' ? issue(request) : apply(request)
}
