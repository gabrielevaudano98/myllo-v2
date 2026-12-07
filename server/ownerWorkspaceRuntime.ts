import { attachDatabasePool } from '@vercel/functions'
import { Pool } from 'pg'
import { neonSessionVerifier } from './neonSession.ts'
import { ownerApi } from './ownerApi.ts'
import { postgresOwnerIdentity } from './postgresOwnerIdentity.ts'
import type { RunTransaction } from './postgresWorkspace.ts'

const stagingDatabase = 'myllo_staging'
const runtimeRole = 'myllo_owner_runtime'
const neonEndpoint = /^(ep-[a-z0-9-]+)\.(c-\d+\.eu-central-1\.aws\.neon\.tech)$/u

export function readOwnerWorkspaceConfig(env: NodeJS.ProcessEnv) {
  const credential = env.MYLLO_OWNER_DATABASE_URL
  const baseUrl = env.MYLLO_NEON_AUTH_BASE_URL
  const jwksUrl = env.MYLLO_NEON_AUTH_JWKS_URL
  if (!credential || !baseUrl || !jwksUrl) return null

  try {
    const db = new URL(credential)
    const auth = new URL(baseUrl)
    const keys = new URL(jwksUrl)
    const host = neonEndpoint.exec(db.hostname)
    const pass = decodeURIComponent(db.password)
    const options = [...db.searchParams.keys()]
    if (!host || db.protocol !== 'postgresql:' || (db.port && db.port !== '5432') || db.hash
      || decodeURIComponent(db.username) !== runtimeRole || !pass
      || decodeURIComponent(db.pathname.slice(1)) !== stagingDatabase
      || options.length !== 1 || db.searchParams.get('sslmode') !== 'verify-full') return null

    const endpoint = host[1].replace(/-pooler$/u, '')
    if (auth.protocol !== 'https:' || auth.port || auth.username || auth.password || auth.search || auth.hash
      || auth.hostname !== `${endpoint}.neonauth.${host[2]}` || auth.pathname !== `/${stagingDatabase}/auth`
      || keys.href !== `${auth.href}/.well-known/jwks.json`) return null

    return {
      authBaseUrl: auth.href, jwksUrl: keys.href,
      database: { host: db.hostname, port: 5432, database: stagingDatabase, user: runtimeRole, password: pass },
    }
  } catch {
    return null
  }
}

/** Run the lookup on one connection with a read-only transaction. */
export function ownerLookupTransaction(pool: Pick<Pool, 'connect'>): RunTransaction {
  return async work => {
    const client = await pool.connect()
    let discard = false
    try {
      await client.query('BEGIN READ ONLY')
      const result = await work({
        async query<T>(query: string, values?: unknown[]) {
          const result = await client.query(query, values)
          return { rows: result.rows as T[] }
        },
      })
      const committed = await client.query('COMMIT')
      if (committed.command !== 'COMMIT') throw new Error('Owner lookup transaction did not commit')
      return result
    } catch (error) {
      try {
        await client.query('ROLLBACK')
      } catch {
        discard = true
      }
      throw error
    } finally {
      client.release(discard)
    }
  }
}

export function ownerWorkspaceRuntime(env: NodeJS.ProcessEnv) {
  const config = readOwnerWorkspaceConfig(env)
  if (!config) return null
  const pool = new Pool({
    ...config.database,
    ssl: { rejectUnauthorized: true },
    enableChannelBinding: true,
    max: 2,
    connectionTimeoutMillis: 2500,
    statement_timeout: 2500,
    query_timeout: 3000,
  })
  // Idle connection failures are handled by pg; a request gets a neutral error.
  pool.on('error', () => undefined)
  attachDatabasePool(pool)
  const identity = postgresOwnerIdentity(ownerLookupTransaction(pool))
  const verify = neonSessionVerifier({
    authBaseUrl: config.authBaseUrl, jwksUrl: config.jwksUrl, resolveOwnedWorkspace: identity.resolveOwnedWorkspace,
  })
  return ownerApi(verify, identity.findOwnedWorkspace)
}
