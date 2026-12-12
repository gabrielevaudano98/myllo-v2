import { createHmac, timingSafeEqual } from 'node:crypto'

export type SyncFeedCursor = { workspaceId: string; recoveryEpoch: string; sequence: string }

const domain = 'myllo:v1:sync:changes:cursor\0'
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const payloadPattern = new RegExp(`^(${uuid})/(${uuid})/(0|[1-9][0-9]{0,18})$`, 'u')
const maxSequence = 9_223_372_036_854_775_807n
const tokenPattern = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/u

function readPayload(payload: string): SyncFeedCursor | null {
  const parsed = payloadPattern.exec(payload)
  if (!parsed || parsed[0] !== payload || BigInt(parsed[3]) > maxSequence) return null
  const [, workspaceId, recoveryEpoch, sequence] = parsed
  return { workspaceId, recoveryEpoch, sequence }
}

function canonicalBase64url(value: string) {
  const decoded = Buffer.from(value, 'base64url')
  return decoded.toString('base64url') === value ? decoded : null
}

export function createSyncFeedCursorCodec(key: Uint8Array) {
  if (key.byteLength < 32) throw new RangeError('Sync feed cursor keys require at least 32 bytes')
  const secret = Buffer.from(key)
  const sign = (body: string) => createHmac('sha256', secret).update(domain).update(body).digest()

  return {
    encode(cursor: SyncFeedCursor): string {
      const { workspaceId, recoveryEpoch, sequence } = cursor
      const payload = `${workspaceId}/${recoveryEpoch}/${sequence}`
      const parsed = readPayload(payload)
      if (!parsed || parsed.workspaceId !== workspaceId || parsed.recoveryEpoch !== recoveryEpoch || parsed.sequence !== sequence) {
        throw new TypeError('Invalid sync feed cursor')
      }
      const body = Buffer.from(payload).toString('base64url')
      return `${body}.${sign(body).toString('base64url')}`
    },

    decode(token: string): SyncFeedCursor | null {
      if (typeof token !== 'string' || token.length > 512) return null
      const parsed = tokenPattern.exec(token)
      if (!parsed || parsed[0] !== token) return null
      const [, body, encodedSignature] = parsed
      const signature = canonicalBase64url(encodedSignature)
      if (signature?.length !== 32 || !timingSafeEqual(signature, sign(body))) return null
      const payload = canonicalBase64url(body)
      return payload ? readPayload(payload.toString('utf8')) : null
    },
  }
}
