import assert from 'node:assert/strict'
import { IncomingMessage, type ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { test } from 'node:test'
import type { Pool } from 'pg'
import handle from '../api/owner-workspace.ts'
import { ownerLookupTransaction, readOwnerWorkspaceConfig } from './ownerWorkspaceRuntime.ts'

const dbHost = 'ep-fixture-pooler.c-10.eu-central-1.aws.neon.tech'
const authUrl = 'https://ep-fixture.neonauth.c-10.eu-central-1.aws.neon.tech/myllo_staging/auth'
const env = {
  MYLLO_OWNER_DATABASE_URL: `postgresql://myllo_owner_runtime:test%21@${dbHost}/myllo_staging?sslmode=verify-full`,
  MYLLO_NEON_AUTH_BASE_URL: authUrl,
  MYLLO_NEON_AUTH_JWKS_URL: authUrl + '/.well-known/jwks.json',
}

test('la configurazione accetta il solo ruolo applicativo sul branch di staging UE', () => {
  const valid = readOwnerWorkspaceConfig(env)
  assert.equal(valid?.database.user, 'myllo_owner_runtime')
  assert.equal(valid?.database.host, dbHost)
  assert.equal(valid?.database.password, 'test!')
  assert.equal(valid?.jwksUrl, env.MYLLO_NEON_AUTH_JWKS_URL)
  assert.equal(readOwnerWorkspaceConfig({}), null)
  for (const credential of [
    env.MYLLO_OWNER_DATABASE_URL.replace('owner_runtime', 'migrator'),
    env.MYLLO_OWNER_DATABASE_URL.replace('verify-full', 'require'),
    env.MYLLO_OWNER_DATABASE_URL.replace('myllo_staging', 'myllo_production'),
    env.MYLLO_OWNER_DATABASE_URL.replace('eu-central-1', 'us-east-1'),
    env.MYLLO_OWNER_DATABASE_URL.replace('ep-fixture', 'ep-other'),
    env.MYLLO_OWNER_DATABASE_URL + '&sslmode=verify-full',
    env.MYLLO_OWNER_DATABASE_URL + '&host=other.example',
    env.MYLLO_OWNER_DATABASE_URL + '&channel_binding=require',
  ]) assert.equal(readOwnerWorkspaceConfig({ ...env, MYLLO_OWNER_DATABASE_URL: credential }), null)
  assert.equal(readOwnerWorkspaceConfig({ ...env, MYLLO_NEON_AUTH_JWKS_URL: authUrl + '/other' }), null)
})

test('la connessione del lookup è in sola lettura e viene scartata se il rollback fallisce', async () => {
  const calls: string[] = []
  const released: boolean[] = []
  let failRollback = false
  const pool = {
    connect: async () => ({
      async query(sql: string) {
        calls.push(sql)
        if (sql === 'ROLLBACK' && failRollback) throw new Error('connection lost')
        return { command: sql, rows: [{ id: 'fixture' }] }
      },
      release: (discard: boolean) => { released.push(discard) },
    }),
  } as unknown as Pick<Pool, 'connect'>
  const run = ownerLookupTransaction(pool)
  const result = await run(tx => tx.query<{ id: string }>('SELECT fixture'))
  assert.deepEqual(result.rows, [{ id: 'fixture' }])
  assert.deepEqual(calls, ['BEGIN READ ONLY', 'SELECT fixture', 'COMMIT'])
  assert.deepEqual(released, [false])

  failRollback = true
  await assert.rejects(run(async () => { throw new Error('lookup failed') }), /lookup failed/u)
  assert.deepEqual(calls.slice(-2), ['BEGIN READ ONLY', 'ROLLBACK'])
  assert.deepEqual(released, [false, true])
})

test('la funzione risponde in modo neutro senza configurazione e rifiuta metodi diversi da GET', async () => {
  const read = async (method: string) => {
    const client = new IncomingMessage(new Socket())
    client.method = method
    const headers: Record<string, string> = {}
    let body = ''
    const result = {
      statusCode: 0,
      setHeader: (name: string, value: string) => { headers[name.toLowerCase()] = value },
      end: (content = '') => { body = content },
    }
    await handle(client, result as unknown as ServerResponse)
    return { status: result.statusCode, headers, body }
  }
  const known = Object.keys(env)
  const saved = known.map(key => process.env[key])
  try {
    known.forEach(key => { delete process.env[key] })
    const pending = await read('GET')
    assert.equal(pending.status, 503)
    assert.equal(pending.headers['cache-control'], 'private, no-store')
    assert.equal(JSON.parse(pending.body).code, 'service_unavailable')
    const method = await read('POST')
    assert.equal(method.status, 405)
    assert.equal(method.headers.allow, 'GET')
  } finally {
    known.forEach((key, index) => {
      const value = saved[index]
      if (value !== undefined) process.env[key] = value
    })
  }
})
