import assert from 'node:assert/strict'
import { test } from 'node:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { neonSessionVerifier } from './neonSession.ts'
import { ownerApi } from './ownerApi.ts'

const providerOrigin = 'https://auth.myllo.example'
const authBaseUrl = providerOrigin + '/myllo_staging/auth'
const jwksUrl = authBaseUrl + '/.well-known/jwks.json'
const workspaceId = '00000000-0000-4000-8000-000000000001'
const recoveryEpoch = '00000000-0000-4000-8000-000000000002'
const now = Date.UTC(2026, 11, 6)
const seconds = now / 1000
const subject = 'provider-account-fixture'

async function fixture() {
  const keys = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true })
  const publicKey = { ...await exportJWK(keys.publicKey), alg: 'EdDSA', kid: 'sample' }
  const resolutions: { issuer: string; subject: string }[] = []
  const options = {
    authBaseUrl, jwksUrl, clock: () => now,
    fetch: async (target: Parameters<typeof fetch>[0]) => {
      assert.equal(String(target), jwksUrl)
      return Response.json({ keys: [publicKey] })
    },
    resolveOwnedWorkspace: async (identity: { issuer: string; subject: string }) => {
      resolutions.push(identity)
      return identity.subject === subject ? workspaceId : null
    },
  }
  const sign = (override: Record<string, unknown> = {}, privateKey = keys.privateKey) => new SignJWT({
    sub: subject, id: subject, banned: false, role: 'authenticated',
    iss: providerOrigin, aud: providerOrigin, iat: seconds, exp: seconds + 900,
    ...override,
  }).setProtectedHeader({ alg: 'EdDSA', kid: 'sample' }).sign(privateKey)

  return { options, sign, resolutions }
}

function request(token?: string) {
  const headers = token ? { authorization: `Bearer ${token}`, 'x-workspace-id': 'untrusted' } : undefined
  return new Request('https://myllo.example/v1/workspaces/self?workspaceId=untrusted', { headers })
}

test('valida un bearer Neon e ricava il workspace dall’identità verificata', async () => {
  const { options, sign, resolutions } = await fixture()
  const verifier = neonSessionVerifier(options)
  const api = ownerApi(verifier, async () => ({ workspaceId, role: 'owner', recoveryEpoch }), () => now)
  const valid = await sign({ email: 'private@example.invalid', workspaceId: 'untrusted', o: { id: 'foreign-org' } })

  assert.deepEqual(await verifier(request(valid)), { issuer: providerOrigin, subject, workspaceId, expiresAt: now + 900_000 })
  const response = await api(request(valid))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { workspaceId, role: 'owner', recoveryEpoch })
  assert.deepEqual(resolutions, [{ issuer: providerOrigin, subject }, { issuer: providerOrigin, subject }])
})

test('rifiuta firma o claim non validi prima di interrogare il workspace', async () => {
  const { options, sign, resolutions } = await fixture()
  const verifier = neonSessionVerifier(options)
  const foreign = await generateKeyPair('EdDSA', { crv: 'Ed25519' })
  const [, payload, signature] = (await sign()).split('.')
  const extension = Buffer.from(JSON.stringify({
    alg: 'EdDSA', kid: 'sample', crit: ['unsupported'], unsupported: true,
  })).toString('base64url')
  for (const token of [
    await sign({ iss: 'https://other.example' }),
    await sign({ aud: authBaseUrl }),
    await sign({ iat: seconds - 900, exp: seconds }),
    await sign({ exp: seconds + 901 }),
    await sign({ exp: undefined }),
    await sign({ iat: seconds + 1 }),
    await sign({ id: 'different-user' }),
    await sign({ banned: true }),
    await sign({ role: 'anonymous' }),
    await sign({}, foreign.privateKey),
    [extension, payload, signature].join('.'),
    'a.b.c',
    'invalid',
  ]) assert.equal(await verifier(request(token)), null)
  assert.equal(await verifier(request()), null)
  assert.deepEqual(resolutions, [])
})

test('distingue una sessione valida senza workspace e una chiave provider indisponibile', async () => {
  const { options, sign } = await fixture()
  const unbound = await sign({ sub: 'not-assigned', id: 'not-assigned' })
  const missingWorkspace = ownerApi(neonSessionVerifier(options), async () => null, () => now)
  assert.equal((await missingWorkspace(request(unbound))).status, 403)

  const unavailable = neonSessionVerifier({ ...options, fetch: async () => new Response(null, { status: 503 }) })
  await assert.rejects(unavailable(request(await sign())), /Neon Auth keys unavailable/)
  assert.throws(() => neonSessionVerifier({ ...options, jwksUrl: 'https://foreign.example/.well-known/jwks.json' }), TypeError)
  assert.throws(() => neonSessionVerifier({ ...options, jwksUrl: providerOrigin + '/other/auth/.well-known/jwks.json' }), TypeError)
})
