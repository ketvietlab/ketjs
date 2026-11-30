import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  bootDeployment,
  compose,
  createKetServer,
  cspNonce,
  defineDeployment,
  defineModule,
  document,
  httpRoutes,
  json,
  navigablePage,
  page,
  raw,
  sqliteAdapter,
  text,
  withHeaders,
} from '@ketvietlab/ketjs'
import type { CorsPolicy, SecurityHeaders } from '@ketvietlab/ketjs'
import { html, renderIsland, trustedMarkup } from '@ketvietlab/ketjs-view'

const origin = 'https://client.example.test'
const invalidCors = { origins: ['*'], credentials: true }
const env = { HOST: '127.0.0.1', KET_LOG: 'null', KET_SQLITE: ':memory:' }

test('CORS composition rejects wildcard credentials and mismatched binding methods', () => {
  const check = (routes: Parameters<typeof defineModule>[0]['routes'], diagnostic: RegExp) => {
    const module = defineModule({ name: 'invalid_cors', routes })
    assert.throws(() => compose([module], { headless: true }), diagnostic)
  }
  const wildcardDiagnostic = /E_HTTP_CORS_POLICY.*wildcard/
  check({ '/ordinary': { cors: invalidCors, handler: () => () => text('unused') } }, wildcardDiagnostic)
  check(
    httpRoutes({ profile: 'cors', cors: invalidCors }, { 'GET /bound': 'invalid_cors.get' }),
    wildcardDiagnostic,
  )
  check(
    httpRoutes(
      { profile: 'cors' },
      { 'GET /bound': { call: 'invalid_cors.get', cors: { origins: [origin], methods: ['POST'] } } },
    ),
    /E_HTTP_CORS_POLICY.*binding method GET/,
  )
})

test('CORS preflight checks route, origin, method and headers before authentication or handler execution', async (t) => {
  let identityLookups = 0
  const cors: CorsPolicy = { origins: [origin], credentials: true, headers: ['Authorization', 'X-Client'] }
  const module = defineModule({
    name: 'cors_fixture',
    functions: {
      read: {
        input: { id: 'id' },
        output: { ok: 'bool' },
        returns: 'one',
        effects: [],
        handler: () => ({ ok: true }),
      },
    },
    routes: {
      ...httpRoutes(
        { profile: 'fixture', cors },
        {
          'POST /bound/{id}': 'cors_fixture.read',
          'GET /closed': { call: 'cors_fixture.read', cors: false, operationId: 'fixture.closed' },
        },
      ),
      '/manual': {
        anonymous: true,
        cors: { origins: ['*'], preflight: false },
        handler: () => () => json({ ok: true }),
      },
    },
  })
  const boot = await bootDeployment(
    defineDeployment({
      name: 'cors_fixture',
      headless: true,
      modules: [module],
      serve: {
        resolveIdentity: async () => {
          identityLookups++
          return null
        },
        permissions: async () => [],
        routes: () => ({
          '/ordinary/{id}': {
            cors: { origins: [origin], methods: ['GET'] },
            handler: (_url, _req, params) =>
              withHeaders(json(params), { Vary: 'Accept, origin', 'Access-Control-Allow-Origin': '*' }),
          },
        }),
      },
    }),
    { env, port: 0 },
  )
  t.after(() => boot.close())
  const base = `http://127.0.0.1:${boot.port}`
  const preflight = (headers: Record<string, string> = {}, path = '/bound/item') =>
    fetch(base + path, {
      method: 'OPTIONS',
      headers: { origin, 'access-control-request-method': 'POST', ...headers },
    })

  const allowed = await preflight({ 'access-control-request-headers': 'authorization, X-CLIENT' })
  assert.equal(allowed.status, 204)
  assert.equal(allowed.headers.get('access-control-allow-origin'), origin)
  assert.equal(allowed.headers.get('access-control-allow-methods'), 'POST')
  assert.equal(allowed.headers.get('access-control-allow-headers'), 'authorization, x-client')
  assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true')
  assert.equal(
    allowed.headers.get('vary'),
    'Origin, Access-Control-Request-Method, Access-Control-Request-Headers',
  )

  const rejectedHeaders: Record<string, string>[] = [
    { origin: 'https://other.example.test' },
    { origin: 'null' },
    { 'access-control-request-headers': 'authorization, x-no' },
    { 'access-control-request-method': 'GET' },
  ]
  for (const headers of rejectedHeaders) {
    const denied = await preflight(headers)
    assert.equal(denied.status, 403)
    assert.equal(denied.headers.get('access-control-allow-origin'), null)
    assert.equal(denied.headers.get('access-control-allow-credentials'), null)
  }
  assert.equal((await preflight({ 'access-control-request-method': 'GET' }, '/manual')).status, 403)
  const wildcard = await fetch(`${base}/manual`, { headers: { origin } })
  assert.equal(wildcard.headers.get('access-control-allow-origin'), '*')
  assert.equal(wildcard.headers.get('access-control-allow-credentials'), null)
  const unlistedHead = await fetch(`${base}/manual`, { method: 'HEAD', headers: { origin } })
  assert.equal(unlistedHead.headers.get('access-control-allow-origin'), null)
  assert.equal(identityLookups, 0)

  const actual = await fetch(`${base}/bound/item`, { method: 'POST', headers: { origin } })
  assert.equal(actual.status, 401)
  assert.equal(actual.headers.get('access-control-allow-origin'), origin)
  assert.equal(identityLookups, 1)

  const ordinary = await fetch(`${base}/ordinary/item`, { headers: { origin } })
  assert.deepEqual(await ordinary.json(), { id: 'item' })
  assert.equal(ordinary.headers.get('access-control-allow-origin'), origin)
  assert.equal(ordinary.headers.get('vary'), 'Origin, Accept')
  const disallowed = await fetch(`${base}/ordinary/item`, {
    headers: { origin: 'https://other.example.test' },
  })
  assert.equal(disallowed.headers.get('access-control-allow-origin'), null)
  assert.equal(disallowed.headers.get('vary'), 'Origin, Accept')
  const noOrigin = await fetch(`${base}/ordinary/item`)
  assert.equal(noOrigin.headers.get('access-control-allow-origin'), null)
  assert.equal(noOrigin.headers.get('vary'), 'Origin, Accept')
  const disabled = await preflight({ 'access-control-request-method': 'GET' }, '/closed')
  assert.equal(disabled.status, 405)
  assert.equal(disabled.headers.get('access-control-allow-origin'), null)
  assert.equal(disabled.headers.get('vary'), null)
})

const counter = () => () => html`<button type="button">Clicks</button>`
const island = () => trustedMarkup(renderIsland('counter', counter, {}))

const sandboxed = "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox"
const previewPolicy = "script-src 'self'; frame-ancestors https://builder.example.test; sandbox allow-scripts"

const securityServer = async (securityHeaders?: SecurityHeaders) => {
  const adapter = sqliteAdapter(':memory:')
  const server = await createKetServer({
    adapter,
    manifest: compose([], { headless: true }),
    securityHeaders,
    renderErrorPage: async () => '<!doctype html><title>Error</title>',
    routes: {
      '/': (_url, req) =>
        withHeaders(
          navigablePage(req, {
            title: 'Security fixture',
            slots: { main: () => html`${island()}` },
            document: () =>
              document({
                lang: 'en',
                body: html`<form method="post" action="/submit"><button>Save</button></form>
                ${island()}
                <script nonce=${cspNonce(req)}>globalThis.trusted = true</script>
                <script>globalThis.legacy = true</script>`,
              }),
          }),
          { 'Cache-Control': 'public, max-age=30' },
        ),
      '/theme.svg': () =>
        withHeaders(raw('<svg xmlns="http://www.w3.org/2000/svg"/>', { type: 'image/svg+xml' }), {
          'Content-Security-Policy': sandboxed,
          'Cache-Control': 'public, max-age=31536000, immutable',
        }),
      '/preview': () =>
        withHeaders(page({ body: html`${island()}` }), { 'Content-Security-Policy': previewPolicy }),
      '/preview-explicit-frame-header': () =>
        withHeaders(page({ body: html`${island()}` }), {
          'Content-Security-Policy': previewPolicy,
          'X-Frame-Options': 'SAMEORIGIN',
        }),
      '/custom-nonce': (_url, req) =>
        withHeaders(page({ body: html`${island()}` }), {
          'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${cspNonce(req)}'`,
          'Cache-Control': 'public, max-age=30',
        }),
      '/submit': (_url, req) =>
        req.method === 'POST' ? text('Saved') : text('Method not allowed', { status: 405 }),
      '/fail': () => {
        throw new Error('test error page')
      },
    },
  })
  const port = await server.listen(0, '127.0.0.1')
  return {
    at: `http://127.0.0.1:${port}`,
    close: async () => {
      await server.close()
      await adapter.close()
    },
  }
}

test('route CSP preserves sandboxed assets and explicit framing while keeping shared nonces private', async (t) => {
  const server = await securityServer()
  t.after(server.close)

  const theme = await fetch(`${server.at}/theme.svg`)
  assert.equal(theme.headers.get('content-security-policy'), sandboxed)
  assert.equal(theme.headers.get('cache-control'), 'public, max-age=31536000, immutable')
  assert.equal(theme.headers.get('x-frame-options'), 'DENY')
  await theme.text()

  const preview = await fetch(`${server.at}/preview`)
  assert.equal(preview.headers.get('content-security-policy'), previewPolicy)
  assert.equal(preview.headers.get('x-frame-options'), null)
  assert.doesNotMatch(await preview.text(), / nonce=/)

  const explicitFrame = await fetch(`${server.at}/preview-explicit-frame-header`)
  assert.equal(explicitFrame.headers.get('x-frame-options'), 'SAMEORIGIN')
  await explicitFrame.text()

  const custom = await fetch(`${server.at}/custom-nonce`)
  const policy = custom.headers.get('content-security-policy') ?? ''
  const nonce = /^default-src 'none'; script-src 'nonce-([^']+)'$/.exec(policy)?.[1]
  assert.ok(nonce)
  assert.equal(custom.headers.get('cache-control'), 'no-store')
  assert.ok((await custom.text()).includes(`src="/_ket/islands.js" nonce="${nonce}"`))
})

test('security headers protect markup and share a fresh nonce with the island bootstrap', async (t) => {
  const server = await securityServer()
  t.after(server.close)
  const first = await fetch(server.at, { headers: { 'x-forwarded-proto': 'https' } })
  assert.equal(first.headers.get('strict-transport-security'), null)
  assert.equal(first.headers.get('x-frame-options'), 'DENY')
  assert.equal(first.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(first.headers.get('cache-control'), 'no-store')
  const policy = first.headers.get('content-security-policy') ?? ''
  const nonce = /'nonce-([^']+)'/.exec(policy)?.[1]
  assert.ok(nonce && Buffer.from(nonce, 'base64').byteLength === 16)
  assert.match(policy, /frame-ancestors 'none'/)
  assert.match(policy, /form-action 'self'/)
  assert.match(policy, /script-src-attr 'none'/)
  const htmlBody = await first.text()
  assert.match(htmlBody, /data-ket-island|<ket-island/)
  assert.ok(htmlBody.includes(`<script type="module" src="/_ket/islands.js" nonce="${nonce}"></script>`))
  assert.ok(htmlBody.includes(`<script nonce="${nonce}">globalThis.trusted = true</script>`))
  assert.ok(htmlBody.includes('<script>globalThis.legacy = true</script>'))
  assert.match(htmlBody, /<form method="post" action="\/submit">/)

  const second = await fetch(server.at)
  assert.notEqual(second.headers.get('content-security-policy'), policy)
  const secondNonce = /'nonce-([^']+)'/.exec(second.headers.get('content-security-policy') ?? '')?.[1]
  assert.ok(secondNonce && secondNonce !== nonce)
  assert.ok((await second.text()).includes(`src="/_ket/islands.js" nonce="${secondNonce}"`))

  const fragments = await fetch(server.at, { headers: { 'x-ket-navigation': 'fragment-v1' } })
  assert.equal(fragments.headers.get('vary'), 'X-Ket-Navigation')
  assert.doesNotMatch(await fragments.text(), /<script/)
  const saved = await fetch(`${server.at}/submit`, { method: 'POST', headers: { origin: server.at } })
  assert.equal(await saved.text(), 'Saved')
  assert.equal(saved.headers.get('content-security-policy'), null)
  assert.equal(saved.headers.get('access-control-allow-origin'), null)

  const failed = await fetch(`${server.at}/fail`, { headers: { accept: 'text/html' } })
  assert.equal(failed.status, 500)
  assert.match(failed.headers.get('content-security-policy') ?? '', /'nonce-/)
  assert.equal(failed.headers.get('cache-control'), 'no-store')
})

test('HSTS requires a trusted HTTPS request and deployments can override security defaults', async (t) => {
  const server = await securityServer({
    trustedProxies: ['127.0.0.1'],
    hsts: 'max-age=60',
    frameOptions: 'SAMEORIGIN',
    contentSecurityPolicy: { 'connect-src': "'self' https://api.example.test", 'script-src-elem': '' },
  })
  t.after(server.close)
  for (const protocol of ['http', 'https, http']) {
    const plain = await fetch(server.at, { headers: { 'x-forwarded-proto': protocol } })
    assert.equal(plain.headers.get('strict-transport-security'), null)
  }
  const secure = await fetch(server.at, { headers: { 'x-forwarded-proto': 'https' } })
  assert.equal(secure.headers.get('strict-transport-security'), 'max-age=60')
  assert.equal(secure.headers.get('x-frame-options'), 'SAMEORIGIN')
  const policy = secure.headers.get('content-security-policy') ?? ''
  assert.match(policy, /frame-ancestors 'self'/)
  assert.match(policy, /connect-src 'self' https:\/\/api\.example\.test/)
  const nonce = /'nonce-([^']+)'/.exec(policy)?.[1]
  assert.ok(nonce && policy.includes(`script-src-elem 'nonce-${nonce}'`))

  const overridden = await securityServer({
    trustedProxies: ['127.0.0.1'],
    hsts: false,
    frameOptions: false,
    contentSecurityPolicy: false,
  })
  t.after(overridden.close)
  const optedOut = await fetch(overridden.at, { headers: { 'x-forwarded-proto': 'https' } })
  assert.equal(optedOut.headers.get('x-frame-options'), null)
  assert.equal(optedOut.headers.get('strict-transport-security'), null)
  assert.equal(optedOut.headers.get('content-security-policy'), null)
  assert.equal(optedOut.headers.get('cache-control'), 'public, max-age=30')
  assert.doesNotMatch(await optedOut.text(), / nonce=/)
})
