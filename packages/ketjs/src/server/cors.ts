import type { IncomingMessage, ServerResponse } from 'node:http'
import { HTTP_TOKEN, isCorsOrigin } from '../kernel/cors.ts'
import type { CorsPolicy } from '../types.ts'

/** Preserve the response's other cache keys when adding or combining Vary values. */
export function vary(response: ServerResponse, value: string): void {
  const existing = String(response.getHeader('vary') ?? '')
  const fields = new Map<string, string>()
  for (const field of `${existing},${value}`.split(',')) {
    const name = field.trim()
    if (name && !fields.has(name.toLowerCase())) fields.set(name.toLowerCase(), name)
  }
  response.setHeader('vary', fields.has('*') ? '*' : [...fields.values()].join(', '))
}

/** Return true when a browser preflight has been answered without calling the route. */
export function applyCors(req: IncomingMessage, res: ServerResponse, policy: Required<CorsPolicy>): boolean {
  vary(res, 'Origin')
  if (req.method === 'OPTIONS') vary(res, 'Access-Control-Request-Method, Access-Control-Request-Headers')
  const origin = req.headers.origin
  const preflightMethod = req.headers['access-control-request-method']
  const preflight = req.method === 'OPTIONS' && origin !== undefined && preflightMethod !== undefined
  const method = preflight ? preflightMethod : req.method
  const wildcard = policy.origins.includes('*')
  const allowed =
    typeof origin === 'string' &&
    isCorsOrigin(origin) &&
    (wildcard || policy.origins.includes(origin)) &&
    typeof method === 'string' &&
    policy.methods.includes(method)

  if (preflight) {
    const raw = req.headers['access-control-request-headers']
    const headers = typeof raw === 'string' ? raw.split(',').map((header) => header.trim().toLowerCase()) : []
    if (
      !policy.preflight ||
      !allowed ||
      (raw !== undefined && typeof raw !== 'string') ||
      headers.some((header) => !HTTP_TOKEN.test(header) || !policy.headers.includes(header))
    ) {
      res.writeHead(403)
      res.end()
      return true
    }
    res.setHeader('access-control-allow-methods', policy.methods.join(', '))
    if (headers.length) res.setHeader('access-control-allow-headers', policy.headers.join(', '))
  }
  if (allowed) {
    res.setHeader('access-control-allow-origin', wildcard ? '*' : origin)
    if (policy.credentials) res.setHeader('access-control-allow-credentials', 'true')
  }
  if (!preflight) return false
  res.writeHead(204)
  res.end()
  return true
}
