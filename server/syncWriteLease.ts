import { createHmac } from 'node:crypto'
import { createSyncSignedToken, cursorUuid } from './syncCursorToken.ts'

export type SyncWriteLeaseScope = {
  workspaceId: string
  recoveryEpoch: string
  deviceId: string
  issuer: string
  subject: string
}

const uuid = new RegExp(`^${cursorUuid}$`, 'u')
const maxLifetimeMs = 30 * 24 * 60 * 60 * 1000
const lastInstant = Date.UTC(9999, 11, 31, 23, 59, 59, 999)

function validInstant(value: number) {
  return Number.isSafeInteger(value) && value >= 0 && value <= lastInstant
}

function validScope({ workspaceId, recoveryEpoch, deviceId, issuer, subject }: SyncWriteLeaseScope) {
  return [workspaceId, recoveryEpoch, deviceId].every(value => typeof value === 'string' && uuid.test(value))
    && typeof issuer === 'string' && issuer.length > 0 && typeof subject === 'string' && subject.length > 0
}

export function createSyncWriteLeaseCodec(key: Uint8Array) {
  const tokens = createSyncSignedToken(key, 'write-lease')
  const secret = Buffer.from(key)
  const identity = ({ issuer, subject }: SyncWriteLeaseScope) => createHmac('sha256', secret)
    .update('myllo:v1:sync:write-lease:identity\0')
    .update(JSON.stringify([issuer, subject]))
    .digest('base64url')

  return {
    issue(scope: SyncWriteLeaseScope, issuedAtMs: number, lifetimeMs = maxLifetimeMs): { writeLease: string; expiresAt: string } {
      if (!validScope(scope)) throw new TypeError('Invalid sync write lease scope')
      const expiryMs = issuedAtMs + lifetimeMs
      if (!validInstant(issuedAtMs) || !validInstant(expiryMs) || !Number.isSafeInteger(lifetimeMs)
        || lifetimeMs <= 0 || lifetimeMs > maxLifetimeMs) {
        throw new RangeError('Invalid sync write lease lifetime')
      }

      const { workspaceId, recoveryEpoch, deviceId } = scope
      const payload = `${workspaceId}/${recoveryEpoch}/${deviceId}/${identity(scope)}/${issuedAtMs}/${expiryMs}`
      return { writeLease: tokens.encode(payload), expiresAt: new Date(expiryMs).toISOString() }
    },

    verify(token: string, scope: SyncWriteLeaseScope, nowMs: number): boolean {
      if (!validInstant(nowMs) || !validScope(scope)) return false
      const payload = tokens.decode(token)
      if (!payload) return false

      const expected = `${scope.workspaceId}/${scope.recoveryEpoch}/${scope.deviceId}/${identity(scope)}/`
      if (!payload.startsWith(expected)) return false
      const parts = payload.slice(expected.length).split('/')
      if (parts.length !== 2) return false
      const [issued, expires] = parts
      const issuedAtMs = Number(issued)
      const expiryMs = Number(expires)
      return validInstant(issuedAtMs) && validInstant(expiryMs)
        && String(issuedAtMs) === issued && String(expiryMs) === expires
        && expiryMs > issuedAtMs && expiryMs - issuedAtMs <= maxLifetimeMs
        && nowMs >= issuedAtMs && nowMs < expiryMs
    },
  }
}
