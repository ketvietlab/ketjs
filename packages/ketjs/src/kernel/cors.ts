import type { CorsPolicy } from '../types.ts'
import { KetError } from './errors.ts'

export const HTTP_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

export function isCorsOrigin(value: string): boolean {
  if (!/^https?:\/\//.test(value)) return false
  try {
    return new URL(value).origin === value
  } catch {
    return false
  }
}

/** Validate declarations and copy their lists before they enter the manifest or server. */
export function composeCors(policy: CorsPolicy, path: string, method?: string): Required<CorsPolicy> {
  const invalid = (reason: string): never => {
    throw new KetError({ code: 'E_HTTP_CORS_POLICY', message: `CORS for route "${path}" ${reason}` })
  }
  const list = (value: unknown, valid: (item: string) => boolean, name: string): string[] => {
    if (!Array.isArray(value) || ![...value].every((item) => typeof item === 'string' && valid(item)))
      return invalid(`needs a list of valid ${name}`)
    return [...new Set(value)]
  }

  if (!policy || typeof policy !== 'object') return invalid('needs a policy object')
  const origins = list(policy.origins, (origin) => origin === '*' || isCorsOrigin(origin), 'origins')
  if (origins.length === 0) return invalid('needs at least one origin')
  if (origins.includes('*') && (origins.length !== 1 || policy.credentials === true))
    return invalid('requires a sole wildcard origin and credentials disabled when using "*"')
  const methods = list(
    policy.methods === undefined ? [method ?? 'GET'] : policy.methods,
    (value) => value !== '*' && value === value.toUpperCase() && HTTP_TOKEN.test(value),
    'methods',
  )
  if (methods.length === 0 || (method !== undefined && (methods.length !== 1 || methods[0] !== method)))
    return invalid(
      method === undefined ? 'needs at least one method' : `may only allow the binding method ${method}`,
    )
  const headers = list(
    policy.headers === undefined ? [] : policy.headers,
    (value) => value !== '*' && HTTP_TOKEN.test(value),
    'header names',
  )
  if (policy.credentials !== undefined && typeof policy.credentials !== 'boolean')
    return invalid('needs a boolean credentials setting')
  if (policy.preflight !== undefined && typeof policy.preflight !== 'boolean')
    return invalid('needs a boolean preflight setting')

  return {
    origins,
    methods,
    headers: [...new Set(headers.map((header) => header.toLowerCase()))],
    credentials: policy.credentials === true,
    preflight: policy.preflight !== false,
  }
}
