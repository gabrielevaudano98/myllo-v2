import type { IncomingMessage, ServerResponse } from 'node:http'
import { attachDatabasePool } from '@vercel/functions'
import { Pool } from 'pg'

let pool: Pool | undefined

function stagingPool() {
  const credential = process.env.MYLLO_STAGING_READONLY_URL
  if (!credential) return null
  const url = new URL(credential)
  if (url.protocol !== 'postgresql:' || !url.hostname.endsWith('.aws.neon.tech')
    || url.pathname !== '/myllo_staging' || url.searchParams.get('sslmode') !== 'verify-full') return null

  if (!pool) {
    pool = new Pool({ connectionString: credential, max: 1, connectionTimeoutMillis: 2500, statement_timeout: 2500 })
    attachDatabasePool(pool)
  }
  return pool
}

export default async function handle(request: IncomingMessage, response: ServerResponse) {
  response.setHeader('Cache-Control', 'private, no-store')
  response.setHeader('Content-Type', 'application/json; charset=utf-8')
  response.setHeader('X-Robots-Tag', 'noindex, nofollow')
  if (request.method !== 'GET') {
    response.setHeader('Allow', 'GET')
    response.statusCode = 405
    response.end()
    return
  }
  let ready = false
  try {
    const db = stagingPool()
    if (db) {
      // A metadata-only read proves that the migration exists and the runtime
      // account can see its receipt, without reading any workspace records.
      const result = await db.query<{ ready: boolean }>(
        "select exists (select 1 from myllo_migrations.schema_migration where migration_id = $1) as ready",
        ['001-myllo-v1-reference'],
      )
      ready = result.rows[0]?.ready === true
    }
  } catch {
    // Infrastructure errors can contain credentials. Keep this response neutral.
  }
  response.statusCode = ready ? 200 : 503
  response.end(JSON.stringify({ ready }))
}
