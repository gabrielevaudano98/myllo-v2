import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { ownerApi } from './ownerApi.ts'
import { postgresWorkspaceLookup, type RunTransaction } from './postgresWorkspace.ts'
import type { VerifiedSession } from './workspace.ts'

test('API workspace verifica sessione, proprietà, scadenza, revoca e isolamento SQL', async () => {
  const db = await PGlite.create()
  try {
    await db.exec(await readFile(new URL('./schema/reference.sql', import.meta.url), 'utf8'))
    const id = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`
    const workspaceA = id(1), workspaceB = id(2)
    const principalA = id(3), principalB = id(4)
    for (const [workspace, principal, subject] of [
      [workspaceA, principalA, 'fixture-a'], [workspaceB, principalB, 'fixture-b'],
    ]) {
      await db.query('insert into myllo_v1.workspace (id) values ($1)', [workspace])
      await db.query('insert into myllo_v1.principal (id) values ($1)', [principal])
      await db.query("insert into myllo_v1.login_identity values ('fixture', $1, $2)", [subject, principal])
      await db.query("insert into myllo_v1.workspace_member (workspace_id, principal_id, role) values ($1,$2,'owner')", [workspace, principal])
      await db.query("insert into myllo_v1.domain_record (workspace_id, entity, id, version, data) values ($1,'party',$2,1,'{}')", [workspace, id(workspace === workspaceA ? 5 : 6)])
    }
    await db.exec(`
      create role myllo_fixture_service nosuperuser nobypassrls;
      grant usage on schema myllo_v1 to myllo_fixture_service;
      grant select on myllo_v1.workspace, myllo_v1.workspace_member, myllo_v1.login_identity, myllo_v1.domain_record to myllo_fixture_service;
    `)
    const tx: RunTransaction = work => db.transaction(async connection => {
      await connection.exec('set local role myllo_fixture_service')
      return work(connection)
    })
    const now = 100
    const sessionA = { issuer: 'fixture', subject: 'fixture-a', expiresAt: now + 1, workspaceId: workspaceA }
    const sessions = new Map<string, VerifiedSession>([
      ['A', sessionA], ['B', { ...sessionA, subject: 'fixture-b', workspaceId: workspaceB }],
      ['foreign-workspace', { ...sessionA, workspaceId: workspaceB }],
      ['wrong-issuer', { ...sessionA, issuer: 'altro' }],
      ['expired', { ...sessionA, expiresAt: now }],
    ])
    const lookup = postgresWorkspaceLookup(tx)
    const handle = ownerApi(async request => sessions.get(request.headers.get('authorization') ?? '') ?? null, lookup, () => now)
    const request = (header: string) => handle(new Request('https://fixture.invalid/v1/workspaces/self?workspaceId=' + workspaceB, {
      headers: { authorization: header, 'x-workspace-id': workspaceB },
    }))
    for (const [header, expected] of [['A', workspaceA], ['B', workspaceB]]) {
      const response = await request(header)
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('cache-control'), 'private, no-store')
      const body = await response.json()
      assert.equal(body.workspaceId, expected)
      assert.equal(body.role, 'owner')
      assert.equal(typeof body.recoveryEpoch, 'string')
    }
    assert.equal((await request('absent')).status, 401)
    assert.equal((await request('expired')).status, 401)
    assert.equal((await request('wrong-issuer')).status, 403)
    assert.equal((await request('foreign-workspace')).status, 403)
    assert.equal(await tx(async connection => {
      await connection.query("select set_config('app.workspace_id', $1, true)", [workspaceA])
      return (await connection.query('select workspace_id from myllo_v1.domain_record')).rows.length
    }), 1)
    assert.equal(await tx(async connection => (await connection.query('select id from myllo_v1.domain_record')).rows.length), 0)
    await db.query('update myllo_v1.workspace_member set revoked_at = now() where workspace_id = $1', [workspaceA])
    assert.equal((await request('A')).status, 403)
    assert.equal((await request('B')).status, 200)
  } finally { await db.close() }
})
