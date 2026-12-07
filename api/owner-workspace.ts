import type { IncomingMessage, ServerResponse } from 'node:http'
import { ownerWorkspaceRuntime } from '../server/ownerWorkspaceRuntime.ts'

let runtime: ReturnType<typeof ownerWorkspaceRuntime>

export default async function handle(request: IncomingMessage, response: ServerResponse) {
  response.setHeader('Cache-Control', 'private, no-store')
  response.setHeader('X-Robots-Tag', 'noindex, nofollow')
  response.setHeader('X-Content-Type-Options', 'nosniff')
  if (request.method !== 'GET') {
    response.setHeader('Allow', 'GET')
    response.statusCode = 405
    response.end()
    return
  }

  runtime ??= ownerWorkspaceRuntime(process.env)
  if (!runtime) {
    response.setHeader('Content-Type', 'application/problem+json')
    response.setHeader('Retry-After', '5')
    response.statusCode = 503
    response.end(JSON.stringify({
      type: 'about:blank', title: 'Servizio temporaneamente non disponibile.', status: 503, code: 'service_unavailable',
    }))
    return
  }

  const authorization = request.headersDistinct.authorization
  const headers = authorization?.length === 1 ? { authorization: authorization[0] } : undefined
  const result = await runtime(new Request('https://myllo.invalid/v1/workspaces/self', { headers }))
  response.statusCode = result.status
  const contentType = result.headers.get('content-type')
  if (contentType) response.setHeader('Content-Type', contentType)
  response.end(await result.text())
}
