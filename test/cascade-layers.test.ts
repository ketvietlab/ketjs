import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  bootDeployment,
  checkLayerOrder,
  compose,
  defineDeployment,
  defineModule,
  defineTheme,
  document,
  html,
  layerOrderCss,
  layeredStylesheet,
  LAYER_ORDER,
  page,
  renderToString,
  tokensToCss,
} from '@ketvietlab/ketjs'
import { LAYER_ORDER_CSS } from '@ketvietlab/ketjs/theme'

const memory = { KET_LOG: 'null', KET_SQLITE: ':memory:', KET_COMPANY: 'acme', KET_DEV: '0' }
const LIBRARY_BELOW = ['ui', ...LAYER_ORDER]
const LIBRARY_BELOW_CSS = `@layer ${LIBRARY_BELOW.join(', ')};`

// --- the order a host may declare ------------------------------------------

test('cascade layers: the published order is the default and is accepted as is', () => {
  assert.deepEqual(checkLayerOrder(), LAYER_ORDER)
  assert.equal(layerOrderCss(), LAYER_ORDER_CSS)
  assert.equal(LAYER_ORDER_CSS, '@layer ket.reset, ket.theme, ket.app, ket.user;')
})

test('cascade layers: a host may name flat and dotted layers around the framework', () => {
  for (const order of [
    ['ui', ...LAYER_ORDER],
    ['ui-vendor', ...LAYER_ORDER],
    ['ui.reset', 'ui.theme', 'ui.app', 'ui.user', ...LAYER_ORDER],
    ['vendor', 'ui', ...LAYER_ORDER, 'overrides'],
    ['ket.reset', 'ket.theme', 'ket.brand', 'ket.app', 'ket.user'],
  ])
    assert.deepEqual(checkLayerOrder(order), order)
})

test('cascade layers: an order that splits a parent layer is refused, not reinterpreted', () => {
  // Reads like per-tier interleaving; CSS places all of `ui` under all of `ket`.
  assert.throws(
    () =>
      checkLayerOrder([
        'ui.reset',
        'ket.reset',
        'ui.theme',
        'ket.theme',
        'ui.app',
        'ket.app',
        'ui.user',
        'ket.user',
      ]),
    /cascade layer "ui" is split by "ket\.reset": dotted names are sublayers/,
  )
  assert.throws(
    () => checkLayerOrder(['ket.reset', 'ui.reset', 'ket.theme', 'ui.theme', 'ket.app', 'ket.user']),
    /cascade layer "ket" is split by "ui\.reset"/,
  )
  assert.throws(
    () => checkLayerOrder(['ui.reset', ...LAYER_ORDER, 'ui.user']),
    /"ui" is split by "ket\.reset"/,
  )
  // Deeper parents count too.
  assert.throws(
    () => checkLayerOrder(['ui.a.x', 'ui.b', 'ui.a.y', ...LAYER_ORDER]),
    /cascade layer "ui\.a" is split by "ui\.b"/,
  )
})

test('cascade layers: the framework layers stay, names stay names, nothing twice', () => {
  assert.throws(() => checkLayerOrder(['ui', 'ket.reset', 'ket.app', 'ket.user']), /must contain ket\.reset/)
  assert.throws(() => checkLayerOrder(['ket.theme', 'ket.reset', 'ket.app', 'ket.user']), /in that order/)
  assert.throws(() => checkLayerOrder(['ui', 'ui', ...LAYER_ORDER]), /declared twice/)
  for (const bad of ['ui;x', 'ui }', '1ui', 'ui..x', '</style>', ''])
    assert.throws(() => checkLayerOrder([bad, ...LAYER_ORDER]), /not a CSS layer name/, bad)
})

// --- every place the framework writes the order -----------------------------

test('cascade layers: without an order the document keeps its literal statement', () => {
  const markup = renderToString(document({ lang: 'en', body: html`<main></main>` }))
  assert.ok(markup.includes(`<style>${LAYER_ORDER_CSS}</style>`), markup)
})

test('cascade layers: a declared order reaches the document before the head', () => {
  const markup = renderToString(
    document({
      lang: 'en',
      layers: LIBRARY_BELOW,
      head: html`<link rel="stylesheet" href="/app.css">`,
      body: html`<main></main>`,
    }),
  )
  const declared = markup.indexOf(`<style>${LIBRARY_BELOW_CSS}</style>`)
  assert.notEqual(declared, -1, markup)
  assert.ok(declared < markup.indexOf('<link rel="stylesheet"'))
  assert.ok(!markup.includes(LAYER_ORDER_CSS), markup)
  assert.throws(() => document({ lang: 'en', layers: ['ket.user'], body: html`` }), /must contain/)
})

test('cascade layers: token stylesheets open with the declared order', () => {
  assert.ok(tokensToCss({ accent: 'red' }).startsWith(`${LAYER_ORDER_CSS}\n`))
  const css = tokensToCss({ accent: 'red' }, 'ket.app', LIBRARY_BELOW)
  assert.ok(css.startsWith(`${LIBRARY_BELOW_CSS}\n`), css)
  assert.match(css, /@layer ket\.app \{\n {2}:root \{\n {2}--ket-accent: red;/)
})

test('cascade layers: a layered stylesheet is an @import that cannot leave its element', () => {
  assert.equal(
    renderToString(layeredStylesheet('/_ket/asset/kit/vendor.css', 'ui.vendor')),
    '<style>@import url("/_ket/asset/kit/vendor.css") layer(ui.vendor);</style>',
  )
  const hostile = renderToString(layeredStylesheet('/a"); } </style><script>x</script>.css', 'ui'))
  assert.equal(hostile.indexOf('</style>'), hostile.length - '</style>'.length, hostile)
  assert.ok(!hostile.includes('<script'), hostile)
  assert.ok(!/url\("[^"]*"[^)]/.test(hostile.replace(/\\22 /g, '')), hostile)
  assert.throws(() => layeredStylesheet('/a.css', 'ui; x'), /not a CSS layer name/)
})

test('cascade layers: a module declares a stylesheet into a layer by name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ket-layers-'))
  try {
    const kit = defineModule({
      name: 'kit',
      assets: dir,
      styles: ['own.css', { href: 'vendor.css', layer: 'ui' }],
    })
    const manifest = compose([kit])
    assert.deepEqual(manifest.styles, [
      { by: 'kit', href: '/_ket/asset/kit/own.css' },
      { by: 'kit', href: '/_ket/asset/kit/vendor.css', layer: 'ui' },
    ])
    const bad = defineModule({ name: 'bad', assets: dir, styles: [{ href: 'vendor.css', layer: 'ui;x' }] })
    assert.throws(() => compose([bad]), /E_STYLE_LAYER_NAME|not a CSS layer name/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// --- one order across the running deployment -------------------------------

const deploymentWith = (dir: string, cascadeLayers?: readonly string[], layered: boolean | string = true) => {
  writeFileSync(join(dir, 'vendor.css'), '.button { color: red }\n')
  const kit = defineModule({
    name: 'kit',
    assets: dir,
    styles: layered ? [{ href: 'vendor.css', layer: layered === true ? 'ui' : layered }] : [],
    functions: {
      resolve: { anonymous: true, input: { path: 'text' }, effects: [], handler: () => null },
      site: {
        anonymous: true,
        input: { host: 'text' },
        effects: [],
        handler: () => ({ id: 'main', tokens: { accent: '#c00' } }),
      },
    },
  })
  return defineDeployment({
    name: 'layered',
    modules: [kit],
    theme: defineTheme({
      name: 'layered_theme',
      tokens: { accent: '#00c', ink: '#111' },
      templates: { layout: '<html><head></head><body>{{ page.title }}</body></html>' },
    }),
    serve: {
      ...(cascadeLayers ? { cascadeLayers } : {}),
      pages: { resolve: 'kit.resolve', siteResolve: 'kit.site' },
      routes: (ctx) => ({
        '/doc': async (_url, req) =>
          page({
            body: ctx.document({ lang: 'en', head: await ctx.styles(req), body: html`<main></main>` }),
          }),
      }),
    },
  })
}

test('cascade layers: the document, theme tokens and site tokens declare the host order', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ket-layers-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const booted = await bootDeployment(deploymentWith(dir, LIBRARY_BELOW), { env: memory, port: 0 })
  t.after(() => booted.close())
  const get = (path: string) => fetch(`http://127.0.0.1:${booted.port}${path}`)

  const doc = await (await get('/doc')).text()
  const declared = doc.indexOf(`<style>${LIBRARY_BELOW_CSS}</style>`)
  const imported = doc.search(
    /<style>@import url\("\/_ket\/asset\/kit\/[^"]*vendor\.css"\) layer\(ui\);<\/style>/,
  )
  assert.notEqual(declared, -1, doc)
  assert.ok(declared < imported, doc)
  assert.ok(!doc.includes('<link rel="stylesheet"'), doc)
  assert.ok(!doc.includes(LAYER_ORDER_CSS), doc)

  const tokens = await (await get('/_ket/tokens.css')).text()
  const statements = tokens.match(/@layer [^{;]+;/g) ?? []
  assert.deepEqual(statements, [LIBRARY_BELOW_CSS, LIBRARY_BELOW_CSS], tokens)
  assert.match(tokens, /@layer ket\.theme \{[^}]*--ket-accent: #00c;/)
  assert.match(tokens, /@layer ket\.app \{[^}]*--ket-accent: #c00;/)
})

test('cascade layers: without an order nothing the framework writes changes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ket-layers-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const booted = await bootDeployment(deploymentWith(dir, undefined, false), { env: memory, port: 0 })
  t.after(() => booted.close())
  const get = (path: string) => fetch(`http://127.0.0.1:${booted.port}${path}`)
  assert.ok((await (await get('/doc')).text()).includes(`<style>${LAYER_ORDER_CSS}</style>`))
  const statements = (await (await get('/_ket/tokens.css')).text()).match(/@layer [^{;]+;/g)
  assert.deepEqual(statements, [LAYER_ORDER_CSS, LAYER_ORDER_CSS])
})

test('cascade layers: a stylesheet in a layer the order does not place stops the boot', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ket-layers-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  await assert.rejects(
    bootDeployment(deploymentWith(dir), { env: memory, port: 0 }),
    (error: Error & { code?: string }) =>
      error.code === 'E_STYLE_LAYER_UNDECLARED' && /"ui"/.test(error.message),
  )
  await assert.rejects(
    bootDeployment(deploymentWith(dir, ['ui.reset', 'ket.reset', 'ui.theme', ...LAYER_ORDER.slice(1)]), {
      env: memory,
      port: 0,
    }),
    /dotted names are sublayers/,
  )
})

test('cascade layers: without an order a stylesheet may go into a framework layer, not beside one', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ket-layers-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const booted = await bootDeployment(deploymentWith(dir, undefined, 'ket.app.vendor'), {
    env: memory,
    port: 0,
  })
  t.after(() => booted.close())
  const doc = await (await fetch(`http://127.0.0.1:${booted.port}/doc`)).text()
  assert.match(doc, /@import url\("[^"]*vendor\.css"\) layer\(ket\.app\.vendor\);/)
  await assert.rejects(
    bootDeployment(deploymentWith(dir, undefined, 'ket.vendor'), { env: memory, port: 0 }),
    (error: Error & { code?: string; hint?: string }) =>
      error.code === 'E_STYLE_LAYER_UNDECLARED' &&
      /the published layer order/.test(error.message) &&
      !/add "ket"/.test(error.hint ?? ''),
  )
})

test('cascade layers: a layer that only encloses declared layers is refused, its sublayers are placed', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ket-layers-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  await assert.rejects(
    bootDeployment(deploymentWith(dir, undefined, 'ket'), { env: memory, port: 0 }),
    (error: Error & { code?: string; hint?: string }) =>
      error.code === 'E_STYLE_LAYER_UNDECLARED' &&
      /layer "ket", which the published layer order does not place: it only encloses ket\.reset/.test(
        error.message,
      ) &&
      /outrank every layer inside it/.test(error.message) &&
      /import it into one of ket\.reset, ket\.theme, ket\.app, ket\.user/.test(error.hint ?? ''),
  )
  const order = ['ui.reset', 'ui.theme', ...LAYER_ORDER]
  await assert.rejects(
    bootDeployment(deploymentWith(dir, order, 'ui'), { env: memory, port: 0 }),
    (error: Error & { code?: string }) =>
      error.code === 'E_STYLE_LAYER_UNDECLARED' &&
      /"ui", which serve\.cascadeLayers does not place: it only encloses ui\.reset, ui\.theme/.test(
        error.message,
      ),
  )
  for (const layer of ['ui.theme', 'ui.theme.vendor']) {
    const booted = await bootDeployment(deploymentWith(dir, order, layer), { env: memory, port: 0 })
    t.after(() => booted.close())
    const doc = await (await fetch(`http://127.0.0.1:${booted.port}/doc`)).text()
    assert.ok(doc.includes(`layer(${layer});`), doc)
  }
})

// --- what wins, before and after a library moves into layers of its own ------
//
// A model of the cascade for one property on one element at equal specificity,
// as CSS Cascade 5 defines it: a layer takes its place where its name first
// appears, a dotted name is a sublayer of its parent, a declaration directly in a
// layer beats that layer's sublayers, any layer beats a lower one, and a tie goes
// to the later declaration. Unlayered declarations beat every layer.

type Rule = { layer: string | null; from: string }
type Sheet = { statement?: readonly string[]; rules?: readonly Rule[] }

const winner = (sheets: readonly Sheet[]): string => {
  const children = new Map<string, string[]>()
  const place = (name: string) => {
    const parts = name.split('.')
    for (let i = 0; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('.')
      const siblings = children.get(parent) ?? children.set(parent, []).get(parent)!
      const self = parts.slice(0, i + 1).join('.')
      if (!siblings.includes(self)) siblings.push(self)
    }
  }
  const declared: Rule[] = []
  for (const sheet of sheets) {
    for (const name of sheet.statement ?? []) place(name)
    for (const rule of sheet.rules ?? []) {
      if (rule.layer) place(rule.layer)
      declared.push(rule)
    }
  }
  const key = (layer: string | null): number[] => {
    if (layer === null) return [Number.POSITIVE_INFINITY]
    const parts = layer.split('.')
    const path = parts.map((_, i) =>
      children.get(parts.slice(0, i).join('.'))!.indexOf(parts.slice(0, i + 1).join('.')),
    )
    return [...path, Number.POSITIVE_INFINITY]
  }
  const compare = (a: number[], b: number[]) => {
    for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! - b[i]!
    return a.length - b.length
  }
  let best = declared[0]!
  for (const rule of declared.slice(1)) if (compare(key(rule.layer), key(best.layer)) >= 0) best = rule
  return best.from
}

// The page as the framework assembles it: the document's statement, module
// stylesheets in dependency order (the library first, the application after it),
// then the token stylesheet the framework links last.
const pageOf = (o: {
  order: readonly string[]
  library: (tier: string) => string | null
  libraryTier: string
  app?: string
}) => [
  { statement: o.order },
  { rules: [{ layer: o.library(o.libraryTier), from: `library ${o.libraryTier}` }] },
  ...(o.app ? [{ rules: [{ layer: o.app, from: `application ${o.app}` }] }] : []),
  {
    statement: o.order,
    rules: [
      { layer: 'ket.theme', from: 'theme tokens' },
      { layer: 'ket.app', from: 'site tokens' },
    ],
  },
]

const sharedLayers = (tier: string) => `ket.${tier}`
const ownLayers = (tier: string) => `ui.${tier}`
const TIERS = ['reset', 'theme', 'app', 'user']

const outcome = (
  order: readonly string[],
  library: (tier: string) => string | null,
  framework: Rule,
  tier: string,
  app?: string,
) =>
  winner(
    pageOf({ order, library, libraryTier: tier, ...(app ? { app } : {}) }).map((sheet) => ({
      ...sheet,
      rules: sheet.rules?.filter((rule) => rule.from === framework.from || rule.from.startsWith('library')),
    })),
  )

test('cascade model: dotted names are sublayers, as browsers implement them', () => {
  // Matches Chromium: in this order ket.reset beats ui.user and ket.user beats ui.reset.
  const order = ['ui.reset', 'ket.reset', 'ui.theme', 'ket.theme', 'ui.app', 'ket.app', 'ui.user', 'ket.user']
  assert.equal(
    winner([
      { statement: order },
      {
        rules: [
          { layer: 'ui.user', from: 'a' },
          { layer: 'ket.reset', from: 'b' },
        ],
      },
    ]),
    'b',
  )
  assert.equal(
    winner([
      { statement: order },
      {
        rules: [
          { layer: 'ket.user', from: 'a' },
          { layer: 'ui.reset', from: 'b' },
        ],
      },
    ]),
    'a',
  )
  assert.equal(
    winner([
      {
        rules: [
          { layer: null, from: 'unlayered' },
          { layer: 'ket.user', from: 'user' },
        ],
      },
    ]),
    'unlayered',
  )
})

test('cascade model: with the library under the framework, tokens keep what they won in shared layers', () => {
  const theme = { layer: 'ket.theme', from: 'theme tokens' }
  const site = { layer: 'ket.app', from: 'site tokens' }
  for (const tier of TIERS) {
    const before = (framework: Rule) => outcome(LAYER_ORDER, sharedLayers, framework, tier)
    const after = (framework: Rule) => outcome(LIBRARY_BELOW, ownLayers, framework, tier)
    const broken = (framework: Rule) => outcome(LAYER_ORDER, ownLayers, framework, tier)

    // Site tokens won over the library's reset, theme and app rules, and still do.
    if (tier !== 'user') assert.equal(after(site), before(site), `site tokens vs library ${tier}`)
    // Theme tokens won over the library's reset and theme rules, and still do.
    if (tier === 'reset' || tier === 'theme')
      assert.equal(after(theme), before(theme), `theme tokens vs library ${tier}`)
    // Without the host order, every library rule outranks both: the regression.
    assert.equal(broken(theme), `library ${tier}`)
    assert.equal(broken(site), `library ${tier}`)
    // Under the framework the tokens always win.
    assert.equal(after(theme), 'theme tokens')
    assert.equal(after(site), 'site tokens')
  }
  // The documented change: library app and user rules used to beat theme tokens,
  // and library user rules used to beat site tokens.
  assert.equal(outcome(LAYER_ORDER, sharedLayers, theme, 'app'), 'library app')
  assert.equal(outcome(LAYER_ORDER, sharedLayers, theme, 'user'), 'library user')
  assert.equal(outcome(LAYER_ORDER, sharedLayers, site, 'user'), 'library user')
})

test('cascade model: application styles keep beating the library in every tier they beat before', () => {
  for (const appLayer of LAYER_ORDER)
    for (const tier of TIERS) {
      const app = { layer: appLayer, from: `application ${appLayer}` }
      const run = (order: readonly string[], library: (tier: string) => string) =>
        winner(
          pageOf({ order, library, libraryTier: tier, app: appLayer }).map((sheet) => ({
            ...sheet,
            rules: sheet.rules?.filter((rule) => rule.from === app.from || rule.from.startsWith('library')),
          })),
        )
      const before = run(LAYER_ORDER, sharedLayers)
      if (before === app.from)
        assert.equal(run(LIBRARY_BELOW, ownLayers), app.from, `${appLayer} vs library ${tier}`)
      assert.equal(run(LIBRARY_BELOW, ownLayers), app.from)
    }
})

test('cascade model: an unlayered library outranks everything until it is imported into a layer', () => {
  const unlayered = () => null
  for (const framework of [
    { layer: 'ket.theme', from: 'theme tokens' },
    { layer: 'ket.app', from: 'site tokens' },
  ]) {
    assert.equal(outcome(LAYER_ORDER, unlayered, framework, 'app'), 'library app')
    // `styles: [{ href, layer: 'ui' }]` puts the whole file into `ui`.
    assert.equal(
      outcome(LIBRARY_BELOW, () => 'ui', framework, 'app'),
      framework.from,
    )
  }
})
