import { randomBytes } from 'node:crypto'
import { validateHeaderValue } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { TLSSocket } from 'node:tls'
import { createTrustedProxyChecker } from './request.ts'

export type SecurityHeaders = {
  /** HSTS value on HTTPS requests. Defaults to max-age=31536000. */
  hsts?: string | false
  /** Proxy IPs allowed to attest HTTPS with a single X-Forwarded-Proto value. */
  trustedProxies?: readonly string[]
  /** Both X-Frame-Options and the default CSP frame-ancestors value. Defaults to DENY. */
  frameOptions?: 'DENY' | 'SAMEORIGIN' | false
  /** Override individual CSP directives on markup responses, or disable the default policy. */
  contentSecurityPolicy?: Readonly<Record<string, string>> | false
}

const nonces = new WeakMap<IncomingMessage, string>()

/** The current response's script nonce, for a trusted application-authored script. */
export const cspNonce = (request: IncomingMessage): string | undefined => nonces.get(request)

export function createHttpSecurity(options: SecurityHeaders = {}) {
  const hsts = options.hsts ?? 'max-age=31536000'
  if (hsts !== false) validateHeaderValue('Strict-Transport-Security', hsts)
  const trustedProxy = createTrustedProxyChecker(options.trustedProxies ?? [])
  const frameOptions = options.frameOptions ?? 'DENY'
  const frameAncestors = frameOptions === 'SAMEORIGIN' ? "'self'" : "'none'"
  const csp = options.contentSecurityPolicy
  const directives = new Map(
    Object.entries({
      'default-src': "'self'",
      'base-uri': "'none'",
      'object-src': "'none'",
      'form-action': "'self'",
      ...(frameOptions === false ? {} : { 'frame-ancestors': frameAncestors }),
      'script-src': "'strict-dynamic'",
      'script-src-attr': "'none'",
      'style-src': "'self' 'unsafe-inline'",
      'img-src': "'self' data: blob:",
      ...csp,
    }),
  )
  for (const [name, value] of directives) {
    if (!/^[a-z][a-z0-9-]*$/.test(name) || typeof value !== 'string' || /[;,\r\n]/.test(value))
      throw new TypeError(`invalid Content-Security-Policy directive: ${name}`)
    validateHeaderValue('Content-Security-Policy', value)
  }
  const policy = (nonce: string) =>
    [...directives]
      .map(([name, value]) => {
        if ((name === 'script-src' || name === 'script-src-elem') && value !== "'none'")
          return `${name} 'nonce-${nonce}'${value ? ` ${value}` : ''}`
        return value ? `${name} ${value}` : name
      })
      .join('; ')

  return {
    headers(request: IncomingMessage): Record<string, string> {
      const https =
        (request.socket as TLSSocket).encrypted === true ||
        (trustedProxy(request.socket.remoteAddress ?? '') && request.headers['x-forwarded-proto'] === 'https')
      return {
        'x-content-type-options': 'nosniff',
        ...(frameOptions === false ? {} : { 'x-frame-options': frameOptions }),
        ...(https && hsts !== false ? { 'strict-transport-security': hsts } : {}),
      }
    },
    start(request: IncomingMessage): string | undefined {
      if (csp === false) return undefined
      const nonce = randomBytes(16).toString('base64')
      nonces.set(request, nonce)
      return nonce
    },
    protectMarkup(
      response: ServerResponse,
      nonce: string | undefined,
      routeOwnsFrameOptions = false,
    ): string | undefined {
      const routePolicy = response.getHeader('content-security-policy')
      if (routePolicy !== undefined) {
        const explicitPolicy = String(routePolicy)
        if (
          options.frameOptions === undefined &&
          !routeOwnsFrameOptions &&
          /(?:^|[;,])\s*frame-ancestors(?:[\s;,]|$)/i.test(explicitPolicy)
        ) {
          response.removeHeader('x-frame-options')
        }
        if (nonce === undefined || !explicitPolicy.split(/[\s;,]+/).includes(`'nonce-${nonce}'`))
          return undefined
      } else {
        if (nonce === undefined) return undefined
        response.setHeader('content-security-policy', policy(nonce))
      }

      // Shared and revalidated documents would reuse a script nonce on another load.
      const cacheControl = String(response.getHeader('cache-control') ?? '')
      if (!/(?:^|,)\s*no-store\s*(?:,|$)/i.test(cacheControl)) response.setHeader('cache-control', 'no-store')
      return nonce
    },
  }
}
