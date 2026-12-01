import { test } from 'node:test'
import { createDevelopmentCloser } from '../packages/ketjs/src/server/development.ts'
import assert from 'node:assert/strict'
import {
  agentDescriptor,
  bootDeployment,
  compose,
  createKetServer,
  defineDeployment,
  defineModule,
  defineTheme,
  readConfig,
  from,
  eq,
  json,
  sqliteAdapter,
} from '@ketvietlab/ketjs'
import type { Ctx } from '@ketvietlab/ketjs'
import { createTestDeployment } from '@ketvietlab/ketjs/testing'
import { scaffold } from '../packages/ketjs/src/scaffold/index.ts'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('dev restart closes HTTP once before waiting for the worker', async () => {
  const events: string[] = []
  let releaseHttp = () => {}
  const httpClosed = new Promise<void>((resolve) => {
    releaseHttp = resolve
  })
  const close = createDevelopmentCloser(
    {
      close: async () => {
        events.push('http')
        await httpClosed
      },
    },
    {
      close: async () => {
        events.push('worker')
      },
    },
  )

  const first = close()
  const repeated = close()
  assert.equal(first, repeated)
  assert.deepEqual(events, ['http'])

  releaseHttp()
  await first
  assert.deepEqual(events, ['http', 'worker'])
})

/**
 * Configuration is read once into a value rather than looked up from process.env
 * wherever it is needed, so a misspelt variable shows up as a visible default
 * instead of an undefined that surfaces three layers down as something else.
 */
test('config: sensible defaults, so a bare `ket serve` works with nothing set', () => {
  const c = readConfig({})
  assert.equal(c.port, 3000)
  assert.equal(c.databaseUrl, null, 'SQLite unless told otherwise')
  assert.equal(c.migrateOnBoot, true)
  assert.equal(c.queueNotify, true)
  assert.equal(c.webhookSecret, null)
})

test('config: every knob is settable, and DATABASE_URL is what switches the engine', () => {
  const c = readConfig({
    PORT: '8080',
    DATABASE_URL: 'postgres://x/y',
    KET_MIGRATE: '0',
    KET_LOCALE: 'en',
    KET_COMPANY: 'acme',
    KET_QUEUE_NOTIFY: '0',
    KET_WEBHOOK_SECRET: 'provider-only-secret',
  })
  assert.equal(c.port, 8080)
  assert.equal(c.databaseUrl, 'postgres://x/y')
  assert.equal(c.migrateOnBoot, false, 'a production deploy migrates separately')
  assert.equal(c.defaultCompany, 'acme')
  assert.equal(c.queueNotify, false, 'polling remains available when notification is disabled')
  assert.equal(c.webhookSecret, 'provider-only-secret')
})

test("config: a deployment's defaults lose to the environment, and win over the framework's", () => {
  const c = readConfig({ KET_LOCALE: 'fr' }, { defaultLocale: 'vi', port: 4100, migrateOnBoot: false })
  assert.equal(c.defaultLocale, 'fr', 'the operator has the last word')
  assert.equal(c.port, 4100, 'but a deployment may move its own default')
  assert.equal(c.migrateOnBoot, false, 'a deployment may disable migrate-on-boot by default')

  assert.equal(
    readConfig({ KET_MIGRATE: '1' }, { migrateOnBoot: false }).migrateOnBoot,
    true,
    'an explicit environment value still overrides the deployment default',
  )
})

// ── the boot sequence itself ─────────────────────────────────────────────────

const notes = defineModule({
  name: 'notes',
  title: 'Notes',
  models: { Note: { scope: 'company', fields: { id: 'id', title: 'text' } } },
  functions: {
    list: {
      agent: true,
      effects: ['read:notes.Note'],
      handler: (ctx: Ctx) => ctx.db.all(from(ctx.table('notes.Note'))),
    },
    byPath: {
      input: { path: 'text' },
      effects: ['read:notes.Note'],
      handler: async (ctx: Ctx, i) => {
        const N = ctx.table('notes.Note')
        const row = await ctx.db.one(from(N).where(eq(N.id, (i.path as string).slice(1))))
        return row ? { ...row, layout: [] } : null
      },
    },
  },
  messages: { en: { 'page.notFound': 'Nothing here' } },
})

// These deployments have no authentication and pick companies with the development headers.
const memory = { KET_LOG: 'null', KET_SQLITE: ':memory:', KET_COMPANY: 'acme', KET_DEV: '1' }

test('boot: the HTTP socket binds to the default loopback or the configured HOST', async (t) => {
  const app = defineDeployment({ name: 'bind_host', modules: [], headless: true })
  for (const host of [undefined, '0.0.0.0']) {
    await t.test(host ?? 'default host', async (t) => {
      // Observe the real Node socket address without exposing the listener on the boot result.
      const address = t.mock.method(Server.prototype, 'address')
      const booted = await bootDeployment(app, { env: { ...memory, HOST: host, PORT: '0' } })
      t.after(() => booted.close())

      const bound = address.mock.calls[0]?.result
      assert.ok(bound && typeof bound === 'object')
      assert.equal(bound.address, host ?? '127.0.0.1')
      assert.equal(bound.port, booted.port)
      assert.ok(booted.port > 0)
    })
  }
})

test('boot: one declaration produces a running server, framework routes included', async (t) => {
  const app = defineDeployment({
    name: 'notesapp',
    modules: [notes],
    headless: true,
    companies: true,
    serve: {
      routes: (ctx) => ({ '/notes': async (url, req) => json(await ctx.call('notes.list', {}, url, req)) }),
    },
  })
  const booted = await bootDeployment(app, { env: memory, port: 0 })
  t.after(() => booted.close())
  const at = `http://127.0.0.1:${booted.port}`

  const health = await fetch(`${at}/_ket/health`)
  assert.equal(health.status, 200)
  assert.deepEqual(await health.json(), {
    ok: true,
    deployment: 'notesapp',
    database: 'sqlite',
    modules: ['notes'],
    locales: ['en'],
  })

  const descriptor = await fetch(`${at}/_ket/agent`)
  assert.equal(descriptor.status, 200)
  const agent = (await descriptor.json()) as { tools: Array<{ name: string }> }
  assert.ok(
    agent.tools.some((t) => t.name.startsWith('notes__')),
    'the agent surface is mounted without the deployment asking',
  )
  const manifest = await fetch(`${at}/_ket/manifest`)
  assert.equal(manifest.status, 200)
  assert.deepEqual((await manifest.json()).order, ['notes'])

  assert.deepEqual(
    await fetch(`${at}/notes`).then((r) => r.json()),
    [],
    "the deployment's own route is served alongside",
  )

  const banner = await booted.banner()
  assert.match(banner, /notesapp is running/)
  assert.match(banner, /health/)
  assert.ok(banner.includes(`${at}/_ket/agent`))
})

test('createKetServer: only KET_DEV=1 enables diagnostics', async (t) => {
  const previous = process.env.KET_DEV
  t.after(() => {
    if (previous === undefined) delete process.env.KET_DEV
    else process.env.KET_DEV = previous
  })
  const manifest = compose([notes], { headless: true, companies: true })
  for (const mode of [undefined, '0', '1']) {
    await t.test(`KET_DEV=${mode}`, async (t) => {
      if (mode === undefined) delete process.env.KET_DEV
      else process.env.KET_DEV = mode
      const adapter = sqliteAdapter()
      t.after(() => adapter.close())
      const server = await createKetServer({
        manifest,
        adapter,
        routes: { '/{section}/{page}': () => json({ page: true }) },
      })
      t.after(() => server.close())
      const port = await server.listen(0)
      const get = (path: string) => fetch(`http://127.0.0.1:${port}${path}`)

      const health = await get('/_ket/health')
      assert.equal(health.status, 200)
      if (mode === '1') {
        assert.deepEqual(await health.json(), {
          ok: true,
          database: 'sqlite',
          modules: ['notes'],
          locales: ['en'],
        })
        const descriptor = await get('/_ket/agent')
        assert.equal(descriptor.status, 200)
        assert.deepEqual(await descriptor.json(), agentDescriptor(manifest))
        const response = await get('/_ket/manifest')
        assert.equal(response.status, 200)
        assert.deepEqual(await response.json(), JSON.parse(JSON.stringify(manifest)))
        return
      }
      assert.deepEqual(await health.json(), { ok: true })
      for (const path of ['/_ket/agent', '/_ket/manifest', '/_ket/absent']) {
        const response = await get(path)
        assert.equal(response.status, 404)
        assert.deepEqual(await response.json(), { code: 'E_NOT_FOUND', message: `no route for ${path}` })
      }
      for (const path of ['/_ket/health/live', '/_ket/health/ready']) {
        const response = await get(path)
        assert.equal(response.status, 200)
        assert.deepEqual(await response.json(), { ok: true })
      }
      assert.equal((await get('/help/contact')).status, 200)
    })
  }
})

test('test deployments enable HTTP diagnostics by default', async (t) => {
  const app = defineDeployment({ name: 'notesapp', modules: [notes], headless: true, companies: true })
  const deployment = await createTestDeployment(app, { worker: false })
  t.after(() => deployment.close())
  for (const path of ['/_ket/agent', '/_ket/manifest']) {
    assert.equal((await fetch(deployment.baseUrl + path)).status, 200)
  }
  const health = await fetch(deployment.baseUrl + '/_ket/health')
  assert.equal(health.status, 200)
  assert.equal((await health.json()).deployment, 'notesapp')
})

test('boot: a theme fallback cannot render missing framework routes in production', async (t) => {
  const app = defineDeployment({
    name: 'themed_diagnostics',
    modules: [],
    theme: defineTheme({
      name: 'diagnostics_theme',
      templates: { layout: '<html><body>Theme fallback</body></html>' },
    }),
  })
  for (const mode of ['0', '1']) {
    await t.test(`KET_DEV=${mode}`, async (t) => {
      const booted = await bootDeployment(app, { env: { ...memory, KET_DEV: mode }, port: 0 })
      t.after(() => booted.close())
      const get = (path: string) => fetch(`http://127.0.0.1:${booted.port}${path}`)
      const page = await get(mode === '1' ? '/_ket/absent' : '/about')
      assert.equal(page.status, 200)
      assert.match(await page.text(), /Theme fallback/)
      if (mode === '1') return

      for (const path of ['/_ket/agent', '/_ket/manifest', '/_ket/absent']) {
        const response = await get(path)
        assert.equal(response.status, 404)
        assert.deepEqual(await response.json(), { code: 'E_NOT_FOUND', message: `no route for ${path}` })
      }
    })
  }
})

test('boot: production renders the configured theme preview and keeps introspection disabled', async (t) => {
  const pages = defineModule({
    name: 'draft_pages',
    functions: {
      resolve: { anonymous: true, input: { path: 'text' }, effects: [], handler: () => null },
      preview: {
        anonymous: true,
        input: { token: 'text' },
        effects: [],
        handler: (_ctx, { token }) =>
          token === 'draft-token' ? { id: 'draft', title: 'Draft title', layout: [] } : null,
      },
    },
  })
  const theme = defineTheme({
    name: 'draft_theme',
    templates: { layout: '<html><body><h1>{{ page.title }}</h1></body></html>' },
  })

  for (const previewPath of [undefined, '/_ket/draft-preview', '/_ket/agent']) {
    await t.test(previewPath ?? 'default preview path', async (t) => {
      const app = defineDeployment({
        name: 'themed_preview',
        modules: [pages],
        theme,
        serve: {
          pages: { resolve: 'draft_pages.resolve', previewResolve: 'draft_pages.preview', previewPath },
        },
      })
      const booted = await bootDeployment(app, { env: { ...memory, KET_DEV: '0' }, port: 0 })
      t.after(() => booted.close())
      const get = (path: string) => fetch(`http://127.0.0.1:${booted.port}${path}?token=draft-token`)

      if (previewPath !== '/_ket/agent') {
        const preview = await get(previewPath ?? '/_ket/preview')
        assert.equal(preview.status, 200)
        assert.match(await preview.text(), /<h1>Draft title<\/h1>/)
        assert.match(preview.headers.get('cache-control') ?? '', /no-store/)
      }
      for (const path of ['/_ket/agent', '/_ket/manifest', '/_ket/absent']) {
        const absent = await get(path)
        assert.equal(absent.status, 404)
        assert.deepEqual(await absent.json(), { code: 'E_NOT_FOUND', message: `no route for ${path}` })
      }
    })
  }
})

test('boot: an absent development branch header keeps branch reads unrestricted', async () => {
  const branchNotes = defineModule({
    name: 'branch_notes',
    models: { Note: { scope: 'company+branch', fields: { id: 'id', title: 'text' } } },
    functions: {
      list: {
        effects: ['read:branch_notes.Note'],
        handler: (ctx: Ctx) => ctx.db.all(from(ctx.table('branch_notes.Note'))),
      },
    },
  })
  const app = defineDeployment({ name: 'branches', modules: [branchNotes], headless: true, companies: true })
  const booted = await bootDeployment(app, { env: memory, port: 0 })
  try {
    await booted.adapter!.run(
      'INSERT INTO branch_notes_note (id, title, "companyId", "branchId") VALUES (?, ?, ?, ?), (?, ?, ?, ?)',
      ['hanoi', 'Hà Nội', 'acme', 'hanoi', 'saigon', 'Sài Gòn', 'acme', 'saigon'],
    )
    const response = await fetch(`http://127.0.0.1:${booted.port}/_ket/fn/branch_notes.list`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ket-company': 'acme' },
      body: '{}',
    })
    assert.equal(response.status, 200)
    const result = (await response.json()) as { value: Array<{ id: string }> }
    assert.deepEqual(result.value.map((row) => row.id).sort(), ['hanoi', 'saigon'])
  } finally {
    await booted.close()
  }
})

test('config: the development identity comes only from KET_DEV=1, never from deployment defaults', () => {
  assert.equal(readConfig({}).developmentIdentity, false)
  assert.equal(readConfig({ KET_DEV: '1' }).developmentIdentity, true)
  assert.equal(readConfig({ KET_DEV: 'true' }).developmentIdentity, false, 'only the exact flag enables it')
  const baked = { developmentIdentity: true } as Parameters<typeof readConfig>[1]
  assert.equal(readConfig({}, baked).developmentIdentity, false, 'a deployment cannot ship it on')
})

test('boot: without authentication, request headers choose the company only in development', async () => {
  const ledger = defineModule({
    name: 'open_ledger',
    models: { Entry: { scope: 'company', fields: { id: 'id', memo: 'text' } } },
    functions: {
      entries: {
        anonymous: true,
        output: { id: 'id', memo: 'text' },
        effects: ['read:open_ledger.Entry'],
        handler: (ctx: Ctx) => ctx.db.all(from(ctx.table('open_ledger.Entry'))),
      },
      record: {
        input: { id: 'id', memo: 'text' },
        effects: ['write:open_ledger.Entry'],
        handler: (ctx: Ctx, args) => ctx.db.insert('open_ledger.Entry', args),
      },
    },
  })
  const app = defineDeployment({ name: 'open_ledger', modules: [ledger], headless: true, companies: true })
  // Every request claims another company, as any client on the network could.
  const call = (port: number, fn: string, body: Record<string, unknown> = {}) =>
    fetch(`http://127.0.0.1:${port}/_ket/fn/open_ledger.${fn}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ket-company': 'globex' },
      body: JSON.stringify(body),
    })
  const seed = (booted: { adapter: { run: (sql: string, args: unknown[]) => Promise<unknown> } | null }) =>
    booted.adapter!.run('INSERT INTO open_ledger_entry (id, memo, "companyId") VALUES (?, ?, ?), (?, ?, ?)', [
      'a1',
      'acme row',
      'acme',
      'g1',
      'globex row',
      'globex',
    ])

  const production = await bootDeployment(app, {
    env: { KET_LOG: 'null', KET_SQLITE: ':memory:', KET_COMPANY: 'acme' },
    port: 0,
  })
  try {
    await seed(production)
    const forged = await call(production.port, 'record', { id: 'x1', memo: 'forged' })
    assert.equal(forged.status, 403, 'a function that is not anonymous is closed to a stranger')
    assert.equal(((await forged.json()) as { code: string }).code, 'E_FN_NOT_PERMITTED')
    const listed = (await (await call(production.port, 'entries')).json()) as { value: Array<{ id: string }> }
    assert.deepEqual(
      listed.value.map((row) => row.id),
      ['a1'],
      'the header is ignored; the configured company is the only one a stranger acts in',
    )
    assert.match(await production.banner(), /No authentication: every caller is anonymous in company "acme"/)
  } finally {
    await production.close()
  }

  const development = await bootDeployment(app, {
    env: { KET_LOG: 'null', KET_SQLITE: ':memory:', KET_COMPANY: 'acme', KET_DEV: '1' },
    port: 0,
  })
  try {
    await seed(development)
    assert.equal((await call(development.port, 'record', { id: 'g2', memo: 'dev write' })).status, 200)
    const listed = (await (await call(development.port, 'entries')).json()) as {
      value: Array<{ id: string }>
    }
    assert.deepEqual(listed.value.map((row) => row.id).sort(), ['g1', 'g2'])
    assert.match(
      await development.banner(),
      /Development identity: the company comes from the X-Ket-Company header/,
    )
  } finally {
    await development.close()
  }
})

test('boot: a page resolver naming a function nobody declares is refused at boot, not at the first request', async () => {
  const app = defineDeployment({
    name: 'broken',
    modules: [notes],
    companies: true,
    theme: undefined,
    serve: { pages: { resolve: 'website.getPageByPath' } },
  })
  await assert.rejects(
    () => bootDeployment(app, { env: memory, port: 0 }),
    (e: unknown) => {
      assert.equal((e as { code: string }).code, 'E_PAGE_RESOLVER_MISSING')
      return true
    },
  )
})

test('boot: a headless deployment cannot claim to resolve pages', () => {
  assert.throws(
    () =>
      defineDeployment({
        name: 'contradiction',
        modules: [notes],
        headless: true,
        companies: true,
        serve: { pages: { resolve: 'notes.byPath' } },
      }),
    /headless but resolves pages/,
  )
})

test('boot: a deployment route cannot silently shadow a module route', async () => {
  const routed = defineModule({
    name: 'routed',
    routes: { '/things/{slug}': () => async () => json({ owner: 'module' }) },
  })
  const app = defineDeployment({
    name: 'route_clash',
    modules: [routed],
    headless: true,
    companies: true,
    serve: { routes: () => ({ '/things/{slug}': async () => json({ owner: 'deployment' }) }) },
  })
  await assert.rejects(
    () => bootDeployment(app, { env: memory, port: 0 }),
    /module "routed" and deployment "route_clash" both serve "\/things\/\{slug\}"/,
  )
})

// ── the scaffold ─────────────────────────────────────────────────────────────

test('ket new: writes a deployment whose workspace composes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ket-new-'))
  scaffold('shop', dir)
  assert.ok(existsSync(join(dir, 'ket.workspace.ts')))
  assert.ok(existsSync(join(dir, 'modules/shop.ts')))
  assert.ok(existsSync(join(dir, 'tsconfig.json')))
  assert.ok(existsSync(join(dir, 'biome.json')))
  assert.ok(existsSync(join(dir, 'test/deployment.test.ts')))
  assert.match(
    readFileSync(join(dir, 'package.json'), 'utf8'),
    /"dev": "ket dev --source --workspace ket\.workspace\.ts"/,
  )
  assert.match(
    readFileSync(join(dir, 'package.json'), 'utf8'),
    /ket serve --workspace dist\/ket\.workspace\.js/,
  )
  assert.match(readFileSync(join(dir, 'package.json'), 'utf8'), /ket test dist\/test/)
  // The scaffold publishes one checked operation and writes its OpenAPI document.
  assert.match(readFileSync(join(dir, 'modules/shop.ts'), 'utf8'), /'GET \/notes': \{ call: 'shop\.list'/)
  assert.match(
    readFileSync(join(dir, 'tools/openapi.ts'), 'utf8'),
    /compose\(deployment\.modules, \{ headless: true, companies: deployment\.companies \}\)/,
  )
  assert.match(
    readFileSync(join(dir, 'package.json'), 'utf8'),
    /"openapi": "npm run build && node dist\/tools\/openapi\.js"/,
  )
  assert.match(readFileSync(join(dir, 'tsconfig.json'), 'utf8'), /"tools\/\*\*\/\*\.ts"/)
  // A pre-release is pinned exactly, and the API reference tool renders with the
  // same ketjs-view the application installs instead of a second, older copy.
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
    engines: { node: string }
    dependencies: Record<string, string>
    overrides: Record<string, Record<string, string>>
  }
  assert.equal(pkg.engines.node, '^24.22.3 || >=26.13.1')
  assert.match(pkg.dependencies['@ketvietlab/ketjs'] ?? '', /^\d+\.\d+\.\d+/)
  assert.equal(
    pkg.overrides['@ketvietlab/ketspec']?.['@ketvietlab/ketjs-view'],
    pkg.dependencies['@ketvietlab/ketjs'],
  )
})

test('ket new: refuses to overwrite rather than eat work', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ket-new-'))
  scaffold('shop', dir)
  assert.throws(() => scaffold('shop', dir), /refusing to overwrite/)
})

test('ket new: packages both starters for HTTP and worker containers', (t) => {
  const nodeVersion = readFileSync(new URL('../../.nvmrc', import.meta.url), 'utf8').trim()
  for (const auth of ['none', 'session'] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'ket-new-docker-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    scaffold('shop', dir, { auth })

    const dockerfile = readFileSync(join(dir, 'Dockerfile'), 'utf8')
    assert.equal(dockerfile.split('\n')[0], `FROM node:${nodeVersion}-bookworm-slim AS base`)
    assert.match(dockerfile, /^FROM base AS build$/m)
    assert.match(dockerfile, /^FROM base AS runtime$/m)
    assert.match(dockerfile, /^COPY package\.json package-lock\.json \.\/$/m)
    assert.match(dockerfile, /^RUN npm ci$/m)
    assert.match(dockerfile, /^RUN npm run build && npm prune --omit=dev$/m)
    assert.match(dockerfile, /^COPY --from=build \/app\/dist \.\/dist$/m)
    assert.match(dockerfile, /^USER node$/m)
    assert.match(dockerfile, /^ENV HOST=0\.0\.0\.0$/m)
    assert.match(dockerfile, /^HEALTHCHECK .*\\$/m)
    assert.match(
      dockerfile,
      /fetch\('http:\/\/127\.0\.0\.1:' \+ process\.env\.PORT \+ '\/_ket\/health\/ready'/,
    )
    assert.match(dockerfile, /response\.status === 200 \? 0 : 1/)
    assert.ok(dockerfile.includes('ENTRYPOINT ["node", "node_modules/.bin/ket"]'))
    assert.ok(dockerfile.includes('CMD ["serve", "--workspace", "dist/ket.workspace.js"]'))

    const ignored = readFileSync(join(dir, '.dockerignore'), 'utf8').split('\n')
    for (const pattern of ['**/node_modules', '/dist', '**/.ket', '**/.env', '**/.env.*', '**/.npmrc']) {
      assert.ok(ignored.includes(pattern), `missing .dockerignore pattern: ${pattern}`)
    }
    const workspace = readFileSync(join(dir, 'ket.workspace.ts'), 'utf8')
    assert.ok(workspace.includes('worker: { queues: { default: 1 } }'))
  }
})

test('ket new: includes a pinned Spec tool and prints the runnable API docs command', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ket-new-docs-'))
  const output = scaffold('shop', dir)
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  assert.equal(pkg.devDependencies['@ketvietlab/ketspec'], '0.1.41')
  assert.equal(
    pkg.scripts['api:docs'],
    'npm run openapi && ketspec build openapi/shop.json --out .ket/api-docs',
  )
  assert.ok(output.some((line) => line.includes('npm run api:docs') && line.includes('.ket/api-docs')))
  assert.match(readFileSync(join(dir, '.gitignore'), 'utf8'), /^\.ket\/$/m)
})

test('ket new: rejects a name that is not a module name', () => {
  assert.throws(() => scaffold('My Shop', '/tmp/x'), /invalid deployment name/)
})

test('function refusal telemetry covers HTTP and route calls without exposing inputs or masking refusal', async (t) => {
  const events: Array<Record<string, unknown>> = []
  const probe = defineModule({ name: 'denial_probe', functions: { read: { handler: () => ({ ok: true }) } } })
  const app = defineDeployment({
    name: 'denial_telemetry',
    modules: [probe],
    headless: true,
    companies: true,
    serve: {
      resolveIdentity: async () => ({ userId: 'staff', company: 'acme', companies: ['acme'] }),
      permissions: async () => [],
      onFunctionDenied: async (_ctx, event) => {
        events.push(event)
        throw new Error('telemetry unavailable')
      },
      routes: (ctx) => ({
        '/probe': async (url, req) => json(await ctx.call('denial_probe.read', {}, url, req)),
      }),
    },
  })
  const booted = await bootDeployment(app, { env: memory, port: 0 })
  t.after(() => booted.close())
  const base = `http://127.0.0.1:${booted.port}`
  for (const path of ['/_ket/fn/denial_probe.read', '/probe']) {
    const response = await fetch(
      base + path,
      path.startsWith('/_ket/')
        ? {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          }
        : {},
    )
    assert.equal(response.status, 403)
  }
  assert.equal(events.length, 2)
  assert.equal(events[0].actor, 'staff')
  assert.equal(events[0].fn, 'denial_probe.read')
  assert.deepEqual(Object.keys(events[0]).sort(), ['actor', 'fn', 'scope'])
})
