import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { neonSessionVerifier } from './neonSession.ts'
import { ownerApi } from './ownerApi.ts'
import { postgresOwnerIdentity } from './postgresOwnerIdentity.ts'
import type { RunTransaction } from './postgresWorkspace.ts'

const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`
const issuer = 'https://auth.myllo.example'
const now = Date.UTC(2026, 11, 6)

test('un JWT verificato risolve solo una membership attiva e mantiene lo scope separato', async () => {
  const db = await PGlite.create()
  try {
    for (const migration of ['reference.sql', '006-owner-workspace-lookup.sql']) {
      await db.exec(await readFile(new URL(`./schema/${migration}`, import.meta.url), 'utf8'))
    }
    const a = { workspaceId: id(1), principalId: id(11), epoch: id(21), subject: 'a' }
    const b = { workspaceId: id(2), principalId: id(12), epoch: id(22), subject: 'b' }
    for (const { workspaceId, principalId, epoch, subject } of [a, b]) {
      await db.query('insert into myllo_v1.workspace (id,recovery_epoch) values ($1,$2)', [workspaceId, epoch])
      await db.query('insert into myllo_v1.principal (id) values ($1)', [principalId])
      await db.query('insert into myllo_v1.login_identity values ($1,$2,$3)', [issuer, subject, principalId])
      await db.query("insert into myllo_v1.workspace_member (workspace_id,principal_id,role) values ($1,$2,'owner')", [workspaceId, principalId])
    }

    const transaction: RunTransaction = work => db.transaction(async connection => {
      await connection.exec('set local role myllo_owner_session')
      return work(connection)
    })
    for (const table of ['workspace_member', 'login_identity', 'workspace']) {
      await assert.rejects(transaction(connection => connection.query(`select 1 from myllo_v1.${table}`)), { code: '42501' })
    }
    const scoped = await transaction(async connection => {
      await connection.query("select set_config('app.workspace_id',$1,true), set_config('app.owner_principal_id',$2,true)", [b.workspaceId, b.principalId])
      const result = await connection.query<{ workspace: { workspaceId: string } }>(
        'select myllo_v1.owner_workspace_for_identity($1,$2,null) as workspace', [issuer, a.subject],
      )
      assert.equal(result.rows[0]?.workspace.workspaceId, a.workspaceId)
      return (await connection.query(`
        select current_setting('app.workspace_id', true) as workspace, current_setting('app.owner_principal_id', true) as principal
      `)).rows
    })
    assert.deepEqual(scoped, [{ workspace: b.workspaceId, principal: b.principalId }])

    const identity = postgresOwnerIdentity(transaction)
    assert.equal(await identity.resolveOwnedWorkspace({ issuer: 'https://different.example', subject: a.subject }), null)
    assert.equal(await identity.findOwnedWorkspace({
      issuer, subject: a.subject, workspaceId: b.workspaceId, expiresAt: now + 60_000,
    }), null)

    const keys = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true })
    const key = { ...await exportJWK(keys.publicKey), alg: 'EdDSA', kid: 'sample' }
    const token = (subject: string) => new SignJWT({
      id: subject, banned: false, role: 'authenticated',
    }).setProtectedHeader({ alg: 'EdDSA', kid: 'sample' }).setIssuer(issuer).setAudience(issuer)
      .setSubject(subject).setIssuedAt(now / 1000).setExpirationTime(now / 1000 + 60).sign(keys.privateKey)
    const verify = neonSessionVerifier({
      authBaseUrl: issuer + '/staging/auth', jwksUrl: issuer + '/staging/auth/.well-known/jwks.json',
      clock: () => now, resolveOwnedWorkspace: identity.resolveOwnedWorkspace,
      fetch: async () => Response.json({ keys: [key] }),
    })
    const api = ownerApi(verify, identity.findOwnedWorkspace, () => now)
    const headersA = { authorization: `Bearer ${await token(a.subject)}`, 'x-workspace-id': b.workspaceId }
    const headersB = { authorization: `Bearer ${await token(b.subject)}`, 'x-workspace-id': a.workspaceId }
    const url = 'https://myllo.example/v1/workspaces/self?workspaceId=' + b.workspaceId
    assert.deepEqual(await (await api(new Request(url, { headers: headersA }))).json(),
      { workspaceId: a.workspaceId, role: 'owner', recoveryEpoch: a.epoch })
    assert.deepEqual(await (await api(new Request(url, { headers: headersB }))).json(),
      { workspaceId: b.workspaceId, role: 'owner', recoveryEpoch: b.epoch })

    const restoredEpoch = id(23)
    await db.query('update myllo_v1.workspace set recovery_epoch = $1 where id = $2', [restoredEpoch, a.workspaceId])
    assert.deepEqual(await (await api(new Request(url, { headers: headersA }))).json(),
      { workspaceId: a.workspaceId, role: 'owner', recoveryEpoch: restoredEpoch })

    await db.query('insert into myllo_v1.workspace (id) values ($1)', [id(3)])
    await db.query("insert into myllo_v1.workspace_member (workspace_id,principal_id,role) values ($1,$2,'owner')", [id(3), a.principalId])
    assert.equal((await api(new Request(url, { headers: headersA }))).status, 403)

    await db.query('update myllo_v1.workspace_member set revoked_at = now() where workspace_id = $1', [b.workspaceId])
    assert.equal((await api(new Request(url, { headers: headersB }))).status, 403)
  } finally { await db.close() }
})
