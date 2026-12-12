import { createHmac, timingSafeEqual } from 'node:crypto'

export const cursorUuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const tokenPattern = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/u

function canonicalBase64url(value: string) {
  const decoded = Buffer.from(value, 'base64url')
  return decoded.toString('base64url') === value ? decoded : null
}

export function createSyncCursorToken(key: Uint8Array, route: 'changes' | 'bootstrap') {
  return createSyncSignedToken(key, `${route}:cursor`)
}

export function createSyncSignedToken(key: Uint8Array, purpose: 'changes:cursor' | 'bootstrap:cursor' | 'write-lease') {
  if (key.byteLength < 32) throw new RangeError('Sync signing keys require at least 32 bytes')
  const secret = Buffer.from(key)
  const domain = `myllo:v1:sync:${purpose}\0`
  const sign = (body: string) => createHmac('sha256', secret).update(domain).update(body).digest()

  return {
    encode(payload: string): string {
      const body = Buffer.from(payload).toString('base64url')
      return `${body}.${sign(body).toString('base64url')}`
    },

    decode(token: string): string | null {
      if (typeof token !== 'string' || token.length > 512) return null
      const parsed = tokenPattern.exec(token)
      if (!parsed || parsed[0] !== token) return null
      const [, body, encodedSignature] = parsed
      const signature = canonicalBase64url(encodedSignature)
      if (signature?.length !== 32 || !timingSafeEqual(signature, sign(body))) return null
      return canonicalBase64url(body)?.toString('utf8') ?? null
    },
  }
}
