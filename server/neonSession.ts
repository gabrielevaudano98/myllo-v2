import { createRemoteJWKSet, customFetch, decodeProtectedHeader, errors, jwtVerify, type JWTPayload } from 'jose'
import { uuid, WorkspaceError, type SessionVerifier } from './workspace.ts'

type ProviderIdentity = Readonly<{ issuer: string; subject: string }>

type NeonSessionOptions = {
  authBaseUrl: string
  jwksUrl: string
  resolveOwnedWorkspace(identity: ProviderIdentity): Promise<string | null>
  clock?: () => number
  fetch?: typeof globalThis.fetch
}

const bearer = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i
const maxAuthorizationLength = 8192
const maxLifeSeconds = 15 * 60

function invalidToken(error: unknown) {
  return error instanceof errors.JWTExpired || error instanceof errors.JWTClaimValidationFailed
    || error instanceof errors.JWTInvalid || error instanceof errors.JWSInvalid
    || error instanceof errors.JWSSignatureVerificationFailed || error instanceof errors.JOSEAlgNotAllowed
    || error instanceof errors.JWKSNoMatchingKey
}

/** Verify short-lived Managed Better Auth bearer tokens for one configured Neon branch. */
export function neonSessionVerifier(options: NeonSessionOptions): SessionVerifier {
  const base = new URL(options.authBaseUrl)
  const keys = new URL(options.jwksUrl)
  const expectedPath = base.pathname.replace(/\/$/u, '') + '/.well-known/jwks.json'
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash
    || keys.origin !== base.origin || keys.username || keys.password || keys.search || keys.hash
    || keys.pathname !== expectedPath) {
    throw new TypeError('Invalid Neon Auth configuration')
  }
  const clock = options.clock ?? Date.now
  const getKey = createRemoteJWKSet(keys, {
    timeoutDuration: 2500,
    ...(options.fetch ? { [customFetch]: options.fetch } : {}),
  })

  return async request => {
    const header = request.headers.get('authorization')
    if (!header || header.length > maxAuthorizationLength) return null
    const token = bearer.exec(header)?.[1]
    if (!token) return null

    try {
      // Managed Better Auth uses no critical JWT extensions.
      if (decodeProtectedHeader(token).crit !== undefined) return null
    } catch {
      return null
    }

    const verificationAt = clock()
    let payload: JWTPayload
    try {
      const result = await jwtVerify(token, getKey, {
        algorithms: ['EdDSA'],
        issuer: base.origin,
        audience: base.origin,
        requiredClaims: ['sub', 'iat', 'exp'],
        currentDate: new Date(verificationAt),
      })
      payload = result.payload
    } catch (error) {
      if (invalidToken(error)) return null
      throw new Error('Neon Auth keys unavailable')
    }

    const { sub, iat, exp } = payload
    if (typeof sub !== 'string' || sub.trim() !== sub || !sub || sub.length > 256 || payload.id !== sub
      || payload.banned !== false || payload.role === 'anonymous'
      || typeof iat !== 'number' || typeof exp !== 'number' || !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)
      || iat * 1000 > verificationAt || exp <= iat || exp - iat > maxLifeSeconds) return null

    const identity = { issuer: base.origin, subject: sub }
    const workspaceId = await options.resolveOwnedWorkspace(identity)
    const expiresAt = exp * 1000
    if (expiresAt <= clock()) return null
    if (!workspaceId || !uuid.test(workspaceId) || workspaceId !== workspaceId.toLowerCase()) {
      throw new WorkspaceError(403)
    }
    return { ...identity, workspaceId, expiresAt }
  }
}
