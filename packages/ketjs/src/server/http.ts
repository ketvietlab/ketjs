// One server function, three surfaces: an HTTP endpoint, the typed client that
// calls it, and an agent tool descriptor — all read off the same manifest entry.

import { isVersioned } from './assets.ts'
import { devIslandAssets, devIslandClient, serveDevIslandAsset } from './dev-islands.ts'
import { createServer } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { isMarkupType, isNavigationRequest, navigablePage } from './respond.ts'
import type { RouteResult } from './respond.ts'
import { readFile } from 'node:fs/promises'
import { join, normalize, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { callFn } from './fn.ts'
import { isJsonType, isSameOriginRequest } from './request.ts'
import { applyCors, vary } from './cors.ts'
import { createHttpSecurity } from './http-security.ts'
import type { SecurityHeaders } from './http-security.ts'
import { createReadiness, LIVENESS_PATH, READINESS_PATH } from './health.ts'
import type { ReadinessOptions } from './health.ts'
import { atTraceBoundary, hasTraceContext, requestTrace, traceErrorCode, traceOperation } from './tracing.ts'
import type { TraceOutcome } from './tracing.ts'
import { composeCors } from '../kernel/cors.ts'
import { checkLayerOrder, partitionTokens, tokensToCss } from '../theme/tokens.ts'
import { createStreams, memoryStreamStore, streamsOf } from './stream.ts'
import type { Streams } from './stream.ts'
import type { StreamStore } from './stream.ts'
import { agentDescriptor } from '../agent/capabilities.ts'
import { isDefectError, KetError } from '../kernel/errors.ts'
import { FormValidationError } from './form.ts'
import type { Adapter, CorsPolicy, Manifest, Scope } from '../types.ts'
import type { AdapterPool } from '../data/pool.ts'
import { KetError as KetErr } from '../kernel/errors.ts'
import type { ThemeRuntime } from '../theme/render.ts'
import { compileRoutes } from '../kernel/routes.ts'
import type { Logger } from './log/logger.ts'
import { claimRateSlot } from './ratelimit.ts'
import type { RatePolicy } from './ratelimit.ts'
import type { RouteParams } from '../kernel/routes.ts'
import { html, trustedMarkup } from '@ketvietlab/ketjs-view'
import { acceptWebSocket, isWebSocketUpgrade, rejectUpgrade } from './websocket.ts'
import type { WebSocketPeer } from './websocket.ts'
import type { Duplex } from 'node:stream'

type HttpRoute = (url: URL, req: IncomingMessage, params: RouteParams) => Promise<RouteResult> | RouteResult
export type HttpRouteEntry = HttpRoute | { handler: HttpRoute; cors?: CorsPolicy }

/**
 * What an error means over HTTP.
 *
 * Every KetError used to answer 400, which said "you sent something wrong" to a
 * person whose request was fine and whose permissions were not. A monitor cannot
 * tell a missing grant from a malformed body, and neither can a client.
 */
/** What a client is told about a failure it did not cause. */
const INTERNAL_ERROR = { code: 'E_INTERNAL', message: 'internal error' } as const
export const HEALTH_PATH = '/_ket/health'
const MANIFEST_PATH = '/_ket/manifest'
export const AGENT_PATH = '/_ket/agent'

export const statusForError = (code: string): number => {
  if (isDefectError(code)) return 500
  if (code === 'E_FN_NOT_PERMITTED' || code === 'E_HTTP_CSRF' || code === 'E_FUNCTION_BOUND') return 403
  if (code === 'E_HTTP_CONTENT_TYPE') return 415
  if (code === 'E_NOT_FOUND' || code === 'E_UNKNOWN_FUNCTION') return 404
  if (code === 'E_PAYLOAD_TOO_LARGE') return 413
  if (code === 'conflict' || code === 'E_CONFLICT') return 409
  return 400
}

/** True when this request is a browser navigating, rather than a client calling. */
export const wantsHtml = (req: IncomingMessage): boolean => {
  const accept = String(req.headers.accept ?? '')
  if (!accept.includes('text/html')) return false
  // A fragment request is answered by the caller's own error handling; replacing
  // a slot with a full document would paint a page inside a page.
  return String(req.headers['x-ket-navigation'] ?? '') === ''
}

export type ServeOpts = {
  /**
   * How long close() lets in-flight requests finish before it drops their
   * connections. Defaults to 10 seconds; keep it below the platform's termination
   * grace, so the adapter and log sink still close before the process is killed.
   */
  shutdownGraceMs?: number
  readiness?: ReadinessOptions
  manifest: Manifest
  /** A single database. Use `pool` + `resolveDatastore` for one database per tenant. */
  adapter?: Adapter | null
  /** One database per tenant, resolved per request and leased from a bounded pool. */
  pool?: AdapterPool
  /**
   * Which database this request belongs to. Resolution happens exactly once, here,
   * because ctx is the only thing that touches data — so a request cannot end up
   * reading the wrong tenant by forgetting to pass something along.
   */
  resolveDatastore?: (url: URL, req: IncomingMessage) => string | null
  theme?: ThemeRuntime | ((url: URL, req: IncomingMessage) => Promise<ThemeRuntime | null>)
  /** Browser modules for islands available to this request. */
  islandClients?:
    | ThemeRuntime['clients']
    | ((url: URL, req: IncomingMessage) => Promise<ThemeRuntime['clients']>)
  /** All island names, including server-only islands without browser modules. */
  islandNames?: readonly string[] | ((url: URL, req: IncomingMessage) => Promise<readonly string[]>)
  /** Document-wide browser behaviors available to this request. */
  browserBehaviors?:
    | ThemeRuntime['behaviors']
    | ((url: URL, req: IncomingMessage) => Promise<ThemeRuntime['behaviors']>)
  /** Immutable deployment identifier used to reject stale browser runtimes. */
  buildId?: string
  port?: number
  securityHeaders?: SecurityHeaders
  /** Defaults to a table on the deployment adapter; swap for memory on a single instance. */
  streamStore?: StreamStore
  /**
   * Authorize a resumable-stream request and map its public id to the internal,
   * tenant-namespaced topic stored by `streams`.
   *
   * The endpoint is disabled when this resolver is absent. Returning null also
   * refuses the request, so looking up a topic never happens before the deployment
   * has authenticated the caller and chosen its tenant.
   */
  resolveStream?: (id: string, url: URL, req: IncomingMessage) => string | null | Promise<string | null>
  /**
   * How long one stream connection is held open, and how long the tail waits
   * before reading again when nothing has woken it.
   *
   * The defaults suit a stream with a producer and an end — a generated answer,
   * a document sync — where the connection lives as long as the work does. A
   * deployment watching something that changes rarely wants the opposite: a long
   * connection so the client is not reconnecting all day, and a long fallback
   * read because the notification, not the read, is how news arrives.
   */
  streamTimeoutMs?: number
  streamPollMs?: number
  /** Maximum buffered JSON body for the generic function transport. Defaults to 1 MiB. */
  maxJsonBodyBytes?: number
  /**
   * A ceiling on how often one caller may reach a route, or null for no ceiling.
   *
   * Deliberately per-request rather than global: a durable check costs a database
   * round trip, so applying it to everything would hand an attacker a lever rather
   * than take one away. Return a policy for the handful of routes where repetition
   * is the abuse — signing in, refreshing a token, an expensive report — and null
   * everywhere else. Volume belongs to whatever sits in front of this process.
   */
  rateLimit?: (url: URL, req: IncomingMessage) => RatePolicy | null

  /**
   * Where request-level records go.
   *
   * Without one, a 500 leaves no trace on the server at all: the catch below turns
   * an exception into a JSON body for the client and the stack is discarded.
   */
  log?: Logger
  /**
   * Render an error as a page, for a browser that was navigating.
   *
   * Returning null falls back to JSON, which is what a client calling the API
   * wants and what a person who clicked a link never did.
   */
  renderErrorPage?: (o: {
    code: string
    status: number
    url: URL
    req: IncomingMessage
  }) => Promise<string | null>
  /**
   * Which language this request is in. Resolved in one place, like the datastore,
   * so a handler cannot answer in the wrong one by forgetting to pass it along.
   */
  resolveLocale?: (url: URL, req: IncomingMessage) => string
  /**
   * Which company and branches this request acts as. Resolved here for the same
   * reason the datastore is: a handler that had to remember to pass it along would
   * eventually forget, and forgetting means answering with another company's rows.
   */
  resolveScope?: (url: URL, req: IncomingMessage) => Scope | Promise<Scope>
  /** Authenticated user id captured into functions and any jobs they enqueue. */
  resolveActor?: (url: URL, req: IncomingMessage) => string | null | Promise<string | null>
  /** Runs after the database lease ends; callback failures never replace the refusal. */
  onFunctionDenied?: (
    event: { fn: string; actor: string; scope: Scope },
    url: URL,
    req: IncomingMessage,
  ) => Promise<void>
  /** Functions this request may call. Null means unrestricted — see boot.ts. */
  resolveAllow?: (url: URL, req: IncomingMessage) => Promise<readonly string[] | null>
  /**
   * How this request authenticated, if it did. A browser session carries ambient
   * credentials, so `/_ket/fn` then requires a same-origin JSON request, the same
   * cross-site boundary an HTTP binding applies.
   */
  resolveIdentityOrigin?: (url: URL, req: IncomingMessage) => Promise<'session' | 'request' | null>
  /** Logger for one function call over `/_ket/fn`, so it records `fn_call`, `fn_error` and `fn_denied`. */
  functionLog?: (tenant: string, scope: Scope, actor: string | null, correlationId: string) => Logger
  /**
   * Include `hint` and `at` in JSON error bodies. They are developer guidance and
   * can name fields and files, so a deployment outside development leaves them out.
   * Defaults to true for a server built directly; `bootDeployment` sets it from `KET_DEV`.
   */
  errorDetail?: boolean
  /** IANA timezone a `datetime` input without an offset is read in. Defaults to UTC. */
  timezone?: string
  /** Disable PostgreSQL notification while retaining polling correctness. */
  queueNotify?: boolean
  /** Serve files from disk under a URL prefix. Meant for stylesheets during design. */
  /** Static file mounts. One fixed directory, or a resolver that answers per request. */
  assets?: AssetMount | AssetMount[]
  /** Extra routes, matched before the theme takes the request. */
  routes?: Record<string, HttpRouteEntry>
  pageRender?: (scope: Record<string, unknown>) => RouteResult | null
  pageScope?: (url: URL, req: IncomingMessage) => Record<string, unknown> | Promise<Record<string, unknown>>
  /**
   * True for a page nobody but the holder of its link should see — a draft
   * behind a preview token, say. The response then carries the three headers
   * that keep it out of a crawler's index, a shared cache, and the referrer of
   * whatever the reader clicks next.
   */
  pagePrivate?: (url: URL, req: IncomingMessage) => boolean
  /**
   * Per-site overrides of the theme's tokens, for the stylesheet the framework
   * already links into every page. They land in `ket.app`, which the published
   * layer order already puts above `ket.theme`, so two sites on one theme can
   * differ without either of them forking it.
   */
  siteTokens?: (url: URL, req: IncomingMessage) => Promise<Record<string, string> | null>
  /**
   * The host's cascade layer order, for the site tokens' stylesheet. Pass the same
   * order to `document()` and `createTheme()`; `serveDeployment` does all three
   * from `serve.cascadeLayers`. Defaults to the published order.
   */
  cascadeLayers?: readonly string[]
  /** Theme region returned for progressive GET navigation. */
  pageRegion?: string
}

/**
 * A page that is not for the public.
 *
 * `no-store` rather than `private`: the reader's own browser cache is a place
 * the draft outlives the link. `no-referrer` because the token is in the URL,
 * and without it the first outbound click hands it to a third party.
 */
const PRIVATE_PAGE_HEADERS = {
  'cache-control': 'no-store, max-age=0',
  'x-robots-tag': 'noindex, nofollow, noarchive',
  'referrer-policy': 'no-referrer',
} as const

/**
 * A mount is either a directory, or a function from the rest of the path to an
 * absolute file — which lets a composed module resolve its own assets without
 * coupling the server to that module's file layout.
 */
export type AssetMount = {
  prefix: string
  dir?: string
  resolve?: (rest: string, url: URL, req: IncomingMessage) => Promise<string | null>
}

/**
 * The file types a module may publish, and what they are served as.
 *
 * This doubles as the list of what gets served at all, so it has to cover what
 * a browser actually loads from an asset directory rather than only what this
 * repo happens to ship today. It was briefly the shorter list, which 404'd
 * `.jpeg`, `.gif`, `.webp` and `.woff` — all of which had worked, because an
 * unknown type used to fall through to `application/octet-stream` and browsers
 * sniff images successfully.
 *
 * What stays out is source and anything that carries it: `.ts`, `.tsx`, and
 * `.map` — a minified bundle's sourcemap inlines the whole original file.
 */
const ASSET_MIME: Record<string, string> = {
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
}

/**
 * Extensions are compared in lower case, because a file called `logo.PNG` is
 * a PNG. `extname` reports the case it finds, so the table lookup missed it.
 */
const assetType = (rel: string): string | undefined => ASSET_MIME[extname(rel).toLowerCase()]

const json = (res: ServerResponse, status: number, body: unknown): void => {
  const s = JSON.stringify(body, null, 2)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(s)
}

const contentType = (type: string): string => {
  const lower = type.toLowerCase()
  const textual =
    lower.startsWith('text/') ||
    lower === 'application/json' ||
    lower.endsWith('+json') ||
    lower === 'application/xml' ||
    lower.endsWith('+xml') ||
    lower === 'image/svg+xml'
  return textual && !lower.includes('charset=') ? `${type}; charset=utf-8` : type
}

const viewRuntimeUrl = '/_ket/view/index.js'
const TOKENS_PATH = '/_ket/tokens.css'
const tokensLink = `<link rel="stylesheet" href="${TOKENS_PATH}">`

/**
 * A theme's declared tokens, linked into the document it renders.
 *
 * `tokens` had been a declaration with no consumer: every theme wrote one, the
 * manifest composed them, `tokensToCss` turned them into `--ket-*` custom
 * properties inside the `ket.theme` layer — and nothing ever put the result on a
 * page, so themes hard-coded a second palette in their own stylesheet instead. The
 * framework owns the cascade order it publishes, which is why it links this rather
 * than asking every theme to.
 */
const withThemeTokens = (body: string, css: string): string => {
  if (!css || body.includes(TOKENS_PATH)) return body
  const closingHead = body.indexOf('</head>')
  return closingHead < 0
    ? tokensLink + body
    : body.slice(0, closingHead) + tokensLink + body.slice(closingHead)
}

const bootstrapDocument = (body: string, nonce: string | undefined, force = false): string => {
  const isDocument = body.includes('</body>') || /<!doctype html|<html(?:\s|>)/i.test(body)
  if (
    ((!force || !isDocument) &&
      !body.includes('<ket-island') &&
      !body.includes('data-ket-island') &&
      !body.includes('data-ket-slot=')) ||
    body.includes('src="/_ket/islands.js"')
  )
    return body
  const nonceAttribute = nonce === undefined ? '' : ` nonce="${nonce}"`
  const islandScript = `<script type="module" src="/_ket/islands.js"${nonceAttribute}></script>`
  const closingBody = body.lastIndexOf('</body>')
  return closingBody < 0
    ? body + islandScript
    : body.slice(0, closingBody) + islandScript + body.slice(closingBody)
}

const browserBootstrap = (
  clients: ThemeRuntime['clients'],
  islandNames: readonly string[],
  behaviors: ThemeRuntime['behaviors'],
  buildId: string,
  devIslands: boolean,
): string => `import {
  createIslandManager,
  domHost,
  ISLAND_SELECTOR,
} from ${JSON.stringify(viewRuntimeUrl)}

const definitions = ${JSON.stringify(clients)}
const behaviorDefinitions = ${JSON.stringify(behaviors)}
const buildId = ${JSON.stringify(buildId)}
document.documentElement.dataset.ketBuild = buildId
const knownIslands = new Set([...Object.keys(definitions), ...${JSON.stringify(islandNames)}])
const registry = Object.create(null)
const loading = new Map()
const loadFactory = async (name) => {
  if (registry[name]) return registry[name]
  const definition = definitions[name]
  if (!definition) return null
  if (loading.has(name)) return loading.get(name)
  const pending = (async () => {
  const module = await import(definition.src)
  const factory = module[definition.export]
  if (typeof factory !== 'function') {
    throw new TypeError('island "' + name + '" does not export a factory named "' + definition.export + '"')
  }
  registry[name] = factory
    return factory
  })()
  loading.set(name, pending)
  try { return await pending } finally { loading.delete(name) }
}
const loadPlaced = async (root, requireKnown = false) => {
  // A client view may add the island host itself as the root, and querySelectorAll
  // never matches the element it is called on: without this the island's module
  // was not loaded, the manager skipped the unknown island, and the host stayed
  // empty until something else happened to load the same module.
  const placed = Array.from(root.querySelectorAll(ISLAND_SELECTOR))
  if (root.matches?.(ISLAND_SELECTOR)) placed.push(root)
  const names = new Set(placed.map((element) => element.getAttribute('data-island')).filter(Boolean))
  if (requireKnown) {
    const unknown = Array.from(names).find((name) => !knownIslands.has(name))
    if (unknown) throw new Error('navigation fragment contains unknown island "' + unknown + '"')
  }
  ${
    devIslands
      ? `for (const result of await Promise.allSettled(Array.from(names, loadFactory))) {
    if (result.status === 'rejected') console.error('Could not load a developer island', result.reason)
  }`
      : 'await Promise.all(Array.from(names, loadFactory))'
  }
}

${devIslands ? devIslandClient + '\nawait refreshDevIslands().catch(console.error)\n' : ''}
await loadPlaced(document)
const islands = createIslandManager(domHost(), registry, { strict: false })
islands.hydrate(document)
${devIslands ? 'setTimeout(watchDevIslands, 250)' : ''}
// A client-rendered view (a record modal, say) places island hosts after the page
// hydrated. It asks here rather than keeping a second registry of island clients.
document.addEventListener('ket:islands-attach', (event) => {
  const root = event.detail?.root
  if (!root) return
  loadPlaced(root, true)
    .then(() => islands.mount(root))
    .catch((error) => console.error('island attach failed', error))
})
document.addEventListener('ket:islands-detach', (event) => {
  const root = event.detail?.root
  if (root) islands.dispose(root)
})

const event = (name, detail) => document.dispatchEvent(new CustomEvent(name, { detail }))
const hardNavigate = (target) => window.location.assign(String(target))
const fragmentsType = 'text/vnd.ket.fragments+html'
const slotSelector = (name) => '[data-ket-slot="' + name + '"]'
const mountedBehaviors = new Map()
const loadingBehaviors = new Map()
let navigation
const requireActive = (signal) => {
  if (signal?.aborted) throw new DOMException('Navigation aborted', 'AbortError')
}

const loadBehavior = async (name, definition) => {
  if (loadingBehaviors.has(name)) return loadingBehaviors.get(name)
  const pending = (async () => {
    const module = await import(definition.src)
    const factory = module[definition.export]
    if (typeof factory !== 'function')
      throw new TypeError('browser behavior "' + name + '" does not export "' + definition.export + '"')
    return factory
  })()
  loadingBehaviors.set(name, pending)
  try { return await pending } finally { loadingBehaviors.delete(name) }
}

const reportBehaviorError = (name, error) => {
  event('ket:behavior-error', { name, error })
  console.error('browser behavior "' + name + '" failed', error)
}
const behaviorMatches = (name, definition) => {
  try {
    return definition.when === undefined || Boolean(document.querySelector(definition.when))
  } catch (error) {
    reportBehaviorError(name, error)
    return false
  }
}
const syncBehaviors = async () => {
  for (const [name, mounted] of mountedBehaviors) {
    const definition = behaviorDefinitions[name]
    if (definition && behaviorMatches(name, definition)) continue
    mountedBehaviors.delete(name)
    mounted.lifetime.abort()
    try {
      mounted.dispose?.()
    } catch (error) {
      reportBehaviorError(name, error)
    }
  }
  await Promise.all(Object.entries(behaviorDefinitions).map(async ([name, definition]) => {
    try {
      if (mountedBehaviors.has(name) || !behaviorMatches(name, definition)) return
      const factory = await loadBehavior(name, definition)
      if (!behaviorMatches(name, definition) || mountedBehaviors.has(name)) return
      const lifetime = new AbortController()
      try {
        const dispose = factory({ document, navigation, lifetime: lifetime.signal })
        if (dispose !== undefined && typeof dispose !== 'function')
          throw new TypeError('browser behavior "' + name + '" must return a cleanup function or undefined')
        mountedBehaviors.set(name, { lifetime, dispose })
      } catch (error) {
        lifetime.abort()
        throw error
      }
    } catch (error) {
      reportBehaviorError(name, error)
    }
  }))
}

const applyFragments = async (markup, signal) => {
  requireActive(signal)
  const parsed = new DOMParser().parseFromString(markup, 'text/html')
  const envelope = parsed.querySelector('ket-fragments')
  if (!envelope) throw new Error('navigation response has no ket-fragments envelope')
  const templates = Array.from(envelope.querySelectorAll('template[data-ket-slot]'))
  if (!templates.length) throw new Error('navigation response has no slots')
  const names = new Set()
  for (const template of templates) {
    const name = template.getAttribute('data-ket-slot')
    if (!name || names.has(name)) throw new Error('navigation response has a missing or duplicate slot')
    names.add(name)
    if (document.querySelectorAll(slotSelector(name)).length !== 1)
      throw new Error('current document does not have exactly one slot named "' + name + '"')
  }
  await Promise.all(templates.map((template) => loadPlaced(template.content, true)))
  requireActive(signal)
  const changed = []
  for (const template of templates) {
    const name = template.getAttribute('data-ket-slot')
    const slot = document.querySelector(slotSelector(name))
    islands.reconcile(slot, template.content)
    changed.push(slot)
  }
  const title = envelope.getAttribute('data-title')
  if (title !== null) document.title = title
  await syncBehaviors()
  requireActive(signal)
  return changed
}

const applyResponse = async (response, signal) => {
  requireActive(signal)
  const responseBuild = response.headers.get('x-ket-build')
  if (responseBuild !== buildId) {
    hardNavigate(response.url || location.href)
    throw new Error('server and browser builds differ')
  }
  if (!response.headers.get('content-type')?.toLowerCase().startsWith(fragmentsType))
    throw new Error('server did not return a navigation fragment')
  let markup
  try { markup = await response.text() } catch (cause) {
    throw Object.assign(new Error('navigation response was interrupted', { cause }), { retryable: true })
  }
  requireActive(signal)
  const changed = await applyFragments(markup, signal)
  const nextLocation = response.headers.get('x-ket-location')
  if (nextLocation) history.replaceState(history.state ?? {}, '', nextLocation)
  return changed
}

let active = null
// Fetch response URLs omit fragments. Keep an anchor only for the destination
// actually requested; a redirect must never inherit a record's return anchor.
const navigationUrl = (response, target) => {
  const result = new URL(response.url || target.href)
  if (!result.hash && !response.redirected && result.origin === target.origin &&
      result.pathname === target.pathname && result.search === target.search) result.hash = target.hash
  return result
}
// Store only positions and element identities, never field values or record data.
const contextPath = (element) => {
  if (!element) return null
  if (element === document.body) return 'body'
  if (element.id) return '#' + CSS.escape(element.id)
  const parent = element.parentElement
  if (!parent) return element.localName
  const siblings = Array.from(parent.children).filter((child) => child.localName === element.localName)
  return contextPath(parent) + ' > ' + element.localName + ':nth-of-type(' + (siblings.indexOf(element) + 1) + ')'
}
const contextIdentity = (element) => JSON.stringify([
  element?.localName,
  ...['data-ui', 'rel', 'data-direction', 'data-dir', 'name', 'type'].map((name) => element?.getAttribute?.(name) ?? null),
])
const captureContext = () => ({
  focus: document.activeElement === document.body ? null : contextPath(document.activeElement),
  focusIdentity: contextIdentity(document.activeElement),
  scrolls: Array.from(document.querySelectorAll('[data-ket-slot], [data-ket-slot] *'))
    .filter((element) => element.scrollLeft || element.scrollTop)
    .map((element) => [contextPath(element), element.scrollLeft, element.scrollTop]),
})
const saveScroll = () => {
  const state = { ...(history.state ?? {}), __ketScroll: [window.scrollX, window.scrollY], __ketContext: captureContext() }
  history.replaceState(state, '', location.href)
}
const focusAfterNavigation = (url, changed, scroll, context = null) => {
  if (url.hash) {
    const target = document.getElementById(decodeURIComponent(url.hash.slice(1)))
    if (target) {
      target.focus?.({ preventScroll: true })
      target.scrollIntoView()
      return
    }
  }
  const [x, y] = scroll ?? [0, 0]
  window.scrollTo(x, y)
  for (const [path, left, top] of context?.scrolls ?? []) {
    const element = path && document.querySelector(path)
    if (element) { element.scrollLeft = left; element.scrollTop = top }
  }
  const previous = context?.focus && document.querySelector(context.focus)
  if (previous?.getClientRects().length && !previous.disabled && contextIdentity(previous) === context.focusIdentity) {
    previous.focus?.({ preventScroll: true })
    if (document.activeElement === previous) return
  }
  const target = changed.find((slot) => slot.matches?.('[data-ket-slot$="content"], main')) ?? changed[0]
  if (!target) return
  const hadTabIndex = target.hasAttribute('tabindex')
  if (!hadTabIndex) target.setAttribute('tabindex', '-1')
  target.focus?.({ preventScroll: true })
  if (!hadTabIndex) target.addEventListener('blur', () => target.removeAttribute('tabindex'), { once: true })
}

const navigate = async (asked, mode = 'push', scroll = null, options = {}) => {
  const target = new URL(asked, location.href)
  requireActive(options.signal)
  const context = options.preserveContext ? captureContext() : options.context
  if (options.preserveContext && !scroll) scroll = [window.scrollX, window.scrollY]
  if (mode === 'push') saveScroll()
  active?.abort()
  const controller = new AbortController()
  const abort = () => controller.abort()
  options.signal?.addEventListener('abort', abort, { once: true })
  active = controller
  document.documentElement.setAttribute('data-ket-navigating', '')
  document.documentElement.setAttribute('aria-busy', 'true')
  event('ket:navigation-start', { url: target.href, mode })
  let fallback = target.href
  try {
    let response
    try { response = await fetch(target, {
      credentials: 'same-origin',
      headers: {
        accept: fragmentsType + ', text/html;q=0.9',
        'x-ket-navigation': 'fragment-v1',
        'x-ket-build': buildId,
      },
      signal: controller.signal,
    }) } catch (cause) {
      throw Object.assign(new Error('navigation request failed', { cause }), { retryable: true })
    }
    const finalUrl = navigationUrl(response, target)
    fallback = finalUrl.href
    if (!response.ok) throw Object.assign(new Error('server refused the navigation request'), { status: response.status, retryable: response.status >= 500 })
    const changed = await applyResponse(response, controller.signal)
    if (mode === 'push') history.pushState({ __ketScroll: [0, 0] }, '', finalUrl.href)
    if (mode === 'replace') history.replaceState({ ...(history.state ?? {}), __ketScroll: [0, 0] }, '', finalUrl.href)
    focusAfterNavigation(finalUrl, changed, scroll, context)
    event('ket:navigation-complete', { url: finalUrl.href, mode })
  } catch (caught) {
    if (controller.signal.aborted) {
      if (options.fallback === 'error') throw new DOMException('Navigation aborted', 'AbortError')
      return
    }
    event('ket:navigation-error', { url: fallback, mode, error: caught })
    if (options.fallback === 'error') throw caught
    hardNavigate(fallback)
  } finally {
    options.signal?.removeEventListener('abort', abort)
    if (active === controller) {
      active = null
      document.documentElement.removeAttribute('data-ket-navigating')
      document.documentElement.removeAttribute('aria-busy')
    }
  }
}

const optedOut = (element) => Boolean(element.closest?.('[data-ket-reload]'))
const navigationEnabled = Boolean(document.querySelector('[data-ket-slot]'))
document.addEventListener('click', (click) => {
  if (!navigationEnabled) return
  if (click.defaultPrevented || click.button !== 0 || click.metaKey || click.ctrlKey || click.shiftKey || click.altKey) return
  const anchor = click.target.closest?.('a[href]')
  if (!anchor || optedOut(anchor) || anchor.hasAttribute('download')) return
  if (anchor.target && anchor.target !== '_self') return
  const target = new URL(anchor.href, location.href)
  if (target.origin !== location.origin) return
  if (target.pathname === location.pathname && target.search === location.search && target.hash !== location.hash) return
  click.preventDefault()
  void navigate(target, 'push', null, { preserveContext: target.pathname === location.pathname && Boolean(anchor.closest('[data-ket-preserve-context]')) })
})

document.addEventListener('submit', (submit) => {
  if (!navigationEnabled) return
  if (submit.defaultPrevented) return
  const form = submit.target
  if (!(form instanceof HTMLFormElement) || optedOut(form) || String(form.method || 'get').toLowerCase() !== 'get') return
  const target = new URL(form.action || location.href, location.href)
  if (target.origin !== location.origin || (form.target && form.target !== '_self')) return
  target.search = ''
  for (const [name, value] of new FormData(form, submit.submitter))
    target.searchParams.append(name, typeof value === 'string' ? value : value.name)
  submit.preventDefault()
  void navigate(target, 'push', null, { preserveContext: target.pathname === location.pathname && Boolean(form.closest('[data-ket-preserve-context]')) })
})

if (navigationEnabled) {
  history.scrollRestoration = 'manual'
  if (!history.state?.__ketScroll) history.replaceState({ ...(history.state ?? {}), __ketScroll: [window.scrollX, window.scrollY] }, '', location.href)
  window.addEventListener('popstate', (pop) => {
    // A client-owned history entry — a record modal opening over its collection —
    // changes the URL without changing the server screen. Its owner cancels this
    // event so going back closes the modal instead of re-fetching the page.
    const owned = new CustomEvent('ket:popstate', { cancelable: true, detail: { url: location.href, state: pop.state } })
    if (!document.dispatchEvent(owned)) return
    void navigate(location.href, 'pop', pop.state?.__ketScroll ?? [0, 0], { context: pop.state?.__ketContext })
  })
}
navigation = {
  navigate: (target, options = {}) => navigate(target, options.replace ? 'replace' : 'push', null, options),
  apply: (response, options = {}) => applyResponse(response, options.signal),
  replace: (target) => history.replaceState(history.state ?? {}, '', new URL(target, location.href)),
  reload: (target = location.href) => hardNavigate(target),
}
await syncBehaviors()
globalThis.__ketNavigation = { ...navigation, applyFragments, islands }
`

const send = async (
  res: ServerResponse,
  result: RouteResult,
  security: ReturnType<typeof createHttpSecurity>,
  options: {
    nonce?: string
    buildId?: string
    forceBootstrap?: boolean
    cors?: boolean
  },
): Promise<void> => {
  const { nonce, buildId, forceBootstrap, cors } = options
  res.setHeader('content-type', contentType(result.type ?? 'text/html'))
  if (buildId !== undefined) res.setHeader('x-ket-build', buildId)
  let routeOwnsFrameOptions = false
  for (const [name, value] of Object.entries(result.headers ?? {})) {
    const lower = name.toLowerCase()
    if (cors && lower.startsWith('access-control-')) continue
    if (lower === 'x-frame-options') routeOwnsFrameOptions = true
    if (lower === 'vary') vary(res, value)
    else res.setHeader(name, value)
  }
  const markupNonce = isMarkupType(String(res.getHeader('content-type')))
    ? security.protectMarkup(res, nonce, routeOwnsFrameOptions)
    : undefined

  res.writeHead(result.status ?? 200)
  if (typeof result.body === 'string' || result.body instanceof Uint8Array) {
    const body =
      typeof result.body === 'string' &&
      String(res.getHeader('content-type')).toLowerCase().startsWith('text/html')
        ? bootstrapDocument(result.body, markupNonce, forceBootstrap)
        : result.body
    res.end(body)
    return
  }
  // pipeline owns backpressure and destroys the source when the client disappears.
  // Awaiting 'drain' by hand never settles on an abort — the response emits only
  // 'close' — which hung the handler and leaked one fd per cancelled download.
  await pipeline(result.body, res)
}

const requestUrl = (req: IncomingMessage): URL => {
  const target = req.url ?? '/'
  const host = req.headers.host ?? 'localhost'
  const invalid = () =>
    new KetError({
      code: 'E_INVALID_REQUEST_URL',
      message: 'request target or Host header is invalid',
    })

  // KetJS is an origin server, not a forward proxy. Absolute-form and
  // scheme-relative targets can replace the Host-derived authority in WHATWG URL
  // parsing, and a backslash is treated like a slash for special schemes.
  if (!target.startsWith('/') || target.startsWith('//') || target.includes('\\')) throw invalid()

  // Parse only an authority. Userinfo and path/query delimiters are all valid to
  // URL(), but none are valid in the Host contract and each can change which
  // tenant a resolver sees.
  const forbiddenHostCharacter = [...host].some((character) => {
    const code = character.charCodeAt(0)
    return (
      character.trim() === '' ||
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      '@/\\?#%'.includes(character)
    )
  })
  if (!host || forbiddenHostCharacter) throw invalid()
  try {
    const base = new URL(`http://${host}`)
    if (base.username || base.password || base.pathname !== '/' || base.search || base.hash) throw invalid()
    const url = new URL(target, base)
    if (url.origin !== base.origin) throw invalid()
    return url
  } catch {
    throw invalid()
  }
}

const decodeRequestPath = (value: string): string => {
  try {
    return decodeURIComponent(value)
  } catch {
    throw new KetError({
      code: 'E_ROUTE_ENCODING',
      message: 'request path contains invalid percent encoding',
    })
  }
}

const readBody = async (req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> => {
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new KetError({
      code: 'E_PAYLOAD_TOO_LARGE',
      message: `JSON body exceeds ${maxBytes} bytes`,
    })
  }
  const chunks: Buffer[] = []
  let total = 0
  for await (const held of req) {
    const chunk = Buffer.isBuffer(held) ? held : Buffer.from(held)
    total += chunk.byteLength
    if (total > maxBytes) {
      throw new KetError({
        code: 'E_PAYLOAD_TOO_LARGE',
        message: `JSON body exceeds ${maxBytes} bytes`,
      })
    }
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  let value: unknown
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new KetError({ code: 'E_INVALID_JSON_BODY', message: 'request body must be valid JSON' })
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new KetError({ code: 'E_INVALID_JSON_BODY', message: 'request body must be a JSON object' })
  }
  return value as Record<string, unknown>
}

export function createKetServer(o: ServeOpts) {
  return createHttpServer(o, { development: process.env.KET_DEV === '1' })
}

export async function createHttpServer(
  o: ServeOpts,
  { development, previewPath }: { development: boolean; previewPath?: string },
) {
  if (!o.adapter && !o.pool)
    throw new KetErr({ code: 'E_NO_DATABASE', message: 'createKetServer needs either an adapter or a pool' })
  // A bad order fails here, at start, rather than on the first token request.
  if (o.cascadeLayers) checkLayerOrder(o.cascadeLayers)
  if (o.pool && !o.resolveDatastore)
    throw new KetErr({
      code: 'E_NO_RESOLVER',
      message: 'a pool needs resolveDatastore to know which database a request belongs to',
    })
  const maxJsonBodyBytes = o.maxJsonBodyBytes ?? 1024 * 1024
  const buildId =
    o.buildId ??
    createHash('sha256')
      .update(
        JSON.stringify({
          ket: o.manifest.ket,
          modules: o.manifest.order.map((name) => [name, o.manifest.modules[name]?.version]),
          islands: o.manifest.islands,
          behaviors: o.manifest.behaviors,
        }),
      )
      .digest('hex')
      .slice(0, 16)
  if (!/^[\x21-\x7e]{1,128}$/.test(buildId))
    throw new KetErr({
      code: 'E_BUILD_ID',
      message: 'buildId must be 1-128 visible ASCII characters without spaces',
    })
  const forceBrowserBootstrap =
    o.browserBehaviors !== undefined || Object.keys(o.manifest.behaviors ?? {}).length > 0
  if (!Number.isSafeInteger(maxJsonBodyBytes) || maxJsonBodyBytes <= 0)
    throw new KetErr({
      code: 'E_JSON_BODY_LIMIT',
      message: 'maxJsonBodyBytes must be a positive safe integer',
    })

  // Compile once: matching stays cheap per request, and an ambiguous surface is
  // refused before the server starts rather than depending on object insertion order.
  const matchRoute = compileRoutes(
    Object.fromEntries(
      Object.entries(o.routes ?? {}).map(([path, entry]) => {
        const { handler, cors } = typeof entry === 'function' ? { handler: entry } : entry
        return [path, { handler, cors: cors === undefined ? undefined : composeCors(cors, path) }]
      }),
    ),
  )
  const security = createHttpSecurity(o.securityHeaders)

  // Per-request database resolution. The single-adapter case is the same code path
  // with a resolver that always answers the same thing.
  const withDb = async <T>(url: URL, req: IncomingMessage, fn: (a: Adapter) => Promise<T>): Promise<T> => {
    if (!o.pool) return fn(o.adapter as Adapter)
    const key = (o.resolveDatastore as NonNullable<ServeOpts['resolveDatastore']>)(url, req)
    if (!key) {
      throw new KetErr({
        code: 'E_UNKNOWN_TENANT',
        message: `no datastore for ${url.host}${url.pathname}`,
        hint: 'resolveDatastore returned null — the request names a tenant this deployment does not serve',
      })
    }
    return o.pool.with(key, fn)
  }

  /**
   * Whose database a stream belongs to: the one it is about.
   *
   * This used to be left open. With a database per tenant there is no single
   * adapter, so the store fell back to memory — per process, which meant a job in
   * a worker had nowhere to write and two web instances shared nothing. A stream
   * is about a record, and that record lives in exactly one tenant's database, so
   * that is where its log goes.
   *
   * A store passed in explicitly is the caller saying they have answered the
   * question a different way, and it stays one store for the deployment.
   */
  const declaredStreams = o.streamStore ? createStreams(o.streamStore) : null
  const noDatabaseStreams = o.streamStore || o.adapter ? null : createStreams(memoryStreamStore())
  const streamsFor = (adapter: Adapter | null): Promise<Streams> =>
    declaredStreams ?? (adapter ? streamsOf(adapter) : (noDatabaseStreams as Promise<Streams>))
  const configuredMounts: AssetMount[] = o.assets ? (Array.isArray(o.assets) ? o.assets : [o.assets]) : []
  // Browser-safe ketjs-view output is framework infrastructure, like /_ket/fn:
  // callers should not need to find and mount a transitive package themselves.
  const mounts: AssetMount[] = [
    {
      prefix: '/_ket/view/',
      // `tsx` resolves the workspace package to src/index.ts while production
      // resolves its export to dist/index.js. Both entries share this dist root.
      dir: fileURLToPath(new URL('../dist/', import.meta.resolve('@ketvietlab/ketjs-view'))),
    },
    ...configuredMounts,
  ]

  const resolveTheme = async (url: URL, req: IncomingMessage): Promise<ThemeRuntime | null> =>
    !o.theme ? null : typeof o.theme === 'function' ? o.theme(url, req) : o.theme
  const resolveIslandClients = async (
    url: URL,
    req: IncomingMessage,
    theme?: ThemeRuntime | null,
  ): Promise<ThemeRuntime['clients']> => {
    if (typeof o.islandClients === 'function') return o.islandClients(url, req)
    return o.islandClients ?? theme?.clients ?? {}
  }
  const resolveIslandNames = async (
    url: URL,
    req: IncomingMessage,
    theme?: ThemeRuntime | null,
  ): Promise<readonly string[]> => {
    if (typeof o.islandNames === 'function') return o.islandNames(url, req)
    return o.islandNames ?? Object.keys(theme?.islands ?? {})
  }
  const resolveBrowserBehaviors = async (
    url: URL,
    req: IncomingMessage,
    theme?: ThemeRuntime | null,
  ): Promise<ThemeRuntime['behaviors']> => {
    if (typeof o.browserBehaviors === 'function') return o.browserBehaviors(url, req)
    return o.browserBehaviors ?? theme?.behaviors ?? {}
  }

  // Functions an HTTP binding feeds from the caller's identity (`bind`).
  const identityBound = new Set(
    Object.values(o.manifest.routes ?? {}).flatMap((route) =>
      route.binding && Object.values(route.binding.inputs).some((input) => input.from === 'identity')
        ? [route.binding.fn]
        : [],
    ),
  )

  const tenantForLog = (url: URL, req: IncomingMessage): string | null => {
    try {
      return o.resolveDatastore?.(url, req) ?? null
    } catch {
      return null
    }
  }

  // Only a WebSocket handshake leaves the HTTP path. Any other Upgrade header —
  // h2c from a curious client — is still an ordinary request, as it was before
  // a listener for 'upgrade' existed.
  // Open /_ket/stream responses: how to end each one, called by close().
  const liveStreams = new Set<() => void>()
  const devIslands = devIslandAssets(process.env)
  const readiness = createReadiness(o.readiness, o.adapter ?? null, () => server.listening)
  const handleRequest = async (req: IncomingMessage, res: ServerResponse, trace?: TraceOutcome) => {
    const started = Date.now()
    for (const [name, value] of Object.entries(security.headers(req))) res.setHeader(name, value)
    const nonce = security.start(req)
    // The route pattern, never the pathname: a raw path carries record ids and a
    // query string, which is how customer data reaches a log aggregator. An
    // unmatched path stays unnamed for the same reason — the status already says
    // what happened, and the string a stranger typed is not worth keeping.
    let route = '(unmatched)'
    let requestLog = o.log
    try {
      const url = requestUrl(req)
      if (url.pathname === LIVENESS_PATH || url.pathname === READINESS_PATH) {
        route = url.pathname
        res.setHeader('cache-control', 'no-store')
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD' })
          return res.end()
        }
        const ok = url.pathname === LIVENESS_PATH || (await readiness.ready())
        if (req.method === 'HEAD') {
          res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json; charset=utf-8' })
          return res.end()
        }
        return json(res, ok ? 200 : 503, { ok })
      }
      if (!development && url.pathname === HEALTH_PATH) {
        route = HEALTH_PATH
        return json(res, 200, { ok: true })
      }
      if (devIslands && (await serveDevIslandAsset(devIslands, url.pathname, req, res))) {
        requestLog = undefined
        return
      }
      // Which tenant this request belongs to, for attribution only.
      //
      // Guarded, and the guard is the point: `resolveDatastore` throws
      // E_UNKNOWN_TENANT for a host this deployment does not serve, and static
      // assets are answered before any tenant is needed. Letting that throw here
      // would mean adding logging had changed what the server serves.
      requestLog = o.log?.child({ tenant: tenantForLog(url, req) })
      // Static files. Several mounts, because the deployment has its own and every
      // composed module may ship some. `resolve` keeps the file lookup behind the
      // same request boundary as every other route.
      for (const mount of mounts) {
        if (!url.pathname.startsWith(mount.prefix)) continue
        route = 'asset'
        // Path traversal is the one thing a static handler must not get wrong.
        const rel = normalize(url.pathname.slice(mount.prefix.length)).replace(/^(\.\.[/\\])+/, '')
        const file =
          mount.dir !== undefined
            ? rel && !rel.startsWith('..')
              ? join(mount.dir, rel)
              : null
            : await (mount.resolve as NonNullable<AssetMount['resolve']>)(rel, url, req)
        if (file === null) break
        // A module publishes a *directory*, not a list of files, so anything
        // else that lives in that directory went out with the assets: the TSX an
        // island is authored in, a sourcemap with the original text inlined, a
        // README. They were answered as `application/octet-stream` — a download
        // rather than an error, which is worse than useless for source nobody
        // meant to publish. `ASSET_MIME` is already the list of things a browser
        // loads as a page asset, so it is the list of things that get served.
        const type = assetType(rel)
        if (type === undefined) break
        try {
          const body = await readFile(file)
          // A URL that names its own content can never go stale, so it is kept
          // rather than revalidated. Anything else keeps the old answer: safe,
          // and re-fetched every time, which is what versioning is for.
          res.writeHead(200, {
            'content-type': contentType(type),
            'cache-control': isVersioned(rel) ? 'public, max-age=31536000, immutable' : 'no-cache',
          })
          return res.end(body)
        } catch {
          break
        }
      }
      if (mounts.some((m) => url.pathname.startsWith(m.prefix))) {
        res.writeHead(404, { 'content-type': 'text/plain' })
        return res.end('not found')
      }

      // Before anything expensive, including before a route is chosen: refusing
      // after doing the work is a limit that costs what it was meant to save.
      const policy = o.rateLimit?.(url, req)
      if (policy) {
        const verdict = await withDb(url, req, (adapter) => claimRateSlot(adapter, policy))
        if (!verdict.ok) {
          route = `rate:${policy.action}`
          requestLog?.log({
            level: 'warn',
            event: 'rate_limited',
            fields: {
              action: policy.action,
              limit: policy.limit,
              retryAfterMs: verdict.retryAfterMs,
              method: req.method ?? '',
            },
          })
          res.writeHead(429, {
            'content-type': 'application/json; charset=utf-8',
            'retry-after': String(Math.max(1, Math.ceil(verdict.retryAfterMs / 1_000))),
          })
          return res.end(
            JSON.stringify({ code: 'E_RATE_LIMITED', message: `too many "${policy.action}" requests` }),
          )
        }
      }

      const frameworkPath = url.pathname.startsWith('/_ket/')
      const introspectionDisabled =
        !development && (url.pathname === MANIFEST_PATH || url.pathname === AGENT_PATH)
      const matched = introspectionDisabled ? null : matchRoute(url.pathname)
      if (matched && (!frameworkPath || matched.path.startsWith('/_ket/'))) {
        route = matched.path
        const { handler, cors } = matched.value
        if (cors && applyCors(req, res, cors)) return
        const result = await handler(url, req, matched.params)
        return await send(res, result, security, {
          nonce,
          buildId,
          forceBootstrap: forceBrowserBootstrap,
          cors: cors !== undefined,
        })
      }

      // Framework endpoints name themselves: the paths are fixed, so there is no
      // identifier to leak and no cardinality to worry about.
      if (development && url.pathname === MANIFEST_PATH) {
        route = url.pathname
        return json(res, 200, o.manifest)
      }
      if (development && url.pathname === AGENT_PATH) {
        route = url.pathname
        return json(res, 200, agentDescriptor(o.manifest))
      }
      if (development && url.pathname === HEALTH_PATH) {
        route = HEALTH_PATH
        const database = await withDb(url, req, async (adapter) => adapter.name)
        return json(res, 200, {
          ok: true,
          database,
          modules: o.manifest.order,
          locales: Object.keys(o.manifest.messages ?? {}),
        })
      }
      if (url.pathname === TOKENS_PATH) {
        route = url.pathname
        const theme = await resolveTheme(url, req)
        res.writeHead(theme ? 200 : 404, {
          'content-type': contentType(theme ? 'text/css' : 'text/plain'),
          'cache-control': 'no-cache',
        })
        if (!theme) return res.end('not found')
        // The site's own layer comes after the theme's, so a site that
        // overrides nothing serves exactly what it served before.
        const overrides = (await o.siteTokens?.(url, req)) ?? null
        const { safe } = partitionTokens(overrides ?? {})
        return res.end(
          Object.keys(safe).length
            ? `${theme.tokensCss}\n${tokensToCss(safe, 'ket.app', o.cascadeLayers)}`
            : theme.tokensCss,
        )
      }
      if (url.pathname === '/_ket/islands.js') {
        route = url.pathname
        const theme = await resolveTheme(url, req)
        const clients = await resolveIslandClients(url, req, theme)
        const islandNames = await resolveIslandNames(url, req, theme)
        const behaviors = await resolveBrowserBehaviors(url, req, theme)
        res.writeHead(200, {
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'no-cache',
          'x-ket-build': buildId,
        })
        return res.end(browserBootstrap(clients, islandNames, behaviors, buildId, Boolean(devIslands)))
      }

      // Resumable stream: the client reconnects with ?from=<cursor> and gets
      // exactly what it missed, never a duplicate and never a gap.
      if (url.pathname.startsWith('/_ket/stream/')) {
        route = '/_ket/stream'
        const publicId = decodeRequestPath(url.pathname.slice('/_ket/stream/'.length))
        // A public stream id is never a storage key by default. The resolver is the
        // deployment's authentication and tenant boundary; omitting it keeps this
        // framework endpoint closed, and null does not reveal whether a topic exists.
        const id = await o.resolveStream?.(publicId, url, req)
        if (!id) return json(res, 404, { code: 'E_STREAM_NOT_FOUND', message: 'stream not found' })
        const from = Number(url.searchParams.get('from') ?? 0)
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        })
        // Sent now rather than with the first chunk, so a reader of a quiet stream
        // learns it is connected instead of waiting on headers until data arrives.
        res.flushHeaders()
        // A client that reloads mid-stream simply disappears. Stop tailing the
        // moment that happens: the durable log keeps the chunks, and the next
        // connection resumes from its cursor.
        let open = true
        // Two things have to happen when the reader disappears: stop writing, and
        // stop reading. The second is the one that matters here — the tail sleeps
        // between reads, and a read that wakes up after the server has moved on
        // finds a database that is closing.
        const gone = new AbortController()
        const stop = () => {
          open = false
          gone.abort()
        }
        req.on('close', stop)
        res.on('close', stop)
        // A stream never finishes on its own, so shutdown ends it; the reader
        // reconnects with its cursor to an instance that is still running.
        const end = () => {
          stop()
          res.end()
        }
        liveStreams.add(end)
        res.on('close', () => liveStreams.delete(end))
        // The lease is held for as long as the tail, which is what keeps this
        // tenant's adapter from being evicted out from under a reader. It leases
        // the datastore, not a connection: the reads inside take one and give it
        // back like any other query.
        return withDb(url, req, async (adapter) => {
          const streams = await streamsFor(adapter)
          for await (const chunk of streams.tail(id, from, {
            timeoutMs: o.streamTimeoutMs ?? 30_000,
            signal: gone.signal,
            ...(o.streamPollMs === undefined ? {} : { pollMs: o.streamPollMs }),
          })) {
            if (!open || res.writableEnded) return
            res.write(`id: ${chunk.seq}\ndata: ${JSON.stringify(chunk.data)}\n\n`)
          }
          if (!open || res.writableEnded) return
          res.write('event: done\ndata: {}\n\n')
          return res.end()
        })
      }

      if (url.pathname.startsWith('/_ket/fn/') && req.method === 'POST') {
        route = '/_ket/fn'
        // Every answer names its request and build, like an HTTP binding's does,
        // so a client report and the server log can be matched.
        const requestId = randomUUID()
        res.setHeader('x-request-id', requestId)
        if (buildId !== undefined) res.setHeader('x-ket-build', buildId)
        const fnKey = decodeRequestPath(url.pathname.slice('/_ket/fn/'.length))
        const meta = o.manifest.functions[fnKey]
        if (meta?.exposure === 'internal') {
          throw new KetError({
            code: 'E_FUNCTION_INTERNAL',
            message: `server function "${fnKey}" is internal and has no generic HTTP endpoint`,
            hint: 'call it from the trusted route that owns its security policy',
          })
        }
        // A binding that fills an input from the caller's identity is the only
        // place that input is trustworthy. Here the caller would choose it.
        if (identityBound.has(fnKey)) {
          throw new KetError({
            code: 'E_FUNCTION_BOUND',
            message: `server function "${fnKey}" takes input from the caller's identity and is served only by its HTTP binding`,
            hint: 'call the binding route, or call the function from a trusted route',
          })
        }
        // Bound the untrusted body before authentication/session resolvers run. A
        // caller must not be able to make those expensive paths retain an unbounded
        // payload first, whether or not Content-Length was supplied.
        const args = await readBody(req, maxJsonBodyBytes)
        // A session cookie is sent by the browser with any request to this host,
        // including one a page on another site makes. SameSite=Lax does not stop a
        // sibling subdomain, and a text/plain body needs no preflight, so the
        // generic transport applies the binding's rule: same origin, and JSON.
        // Browsers send Origin with every POST, so a request with neither Origin
        // nor Sec-Fetch-Site came from a program holding the cookie itself.
        if ((await o.resolveIdentityOrigin?.(url, req)) === 'session') {
          if (!isSameOriginRequest(url, req, { allowMissingOrigin: true }))
            throw new KetError({
              code: 'E_HTTP_CSRF',
              message: 'a request carrying a session must come from the same origin',
              hint: 'send it from a page of this site, with its Origin header',
            })
          if (!isJsonType(req.headers['content-type']))
            throw new KetError({
              code: 'E_HTTP_CONTENT_TYPE',
              message: 'a request carrying a session must send Content-Type: application/json',
            })
        }
        // Resolved before the pool lease, so a session lookup never holds one.
        const scope = await o.resolveScope?.(url, req)
        const allow = await o.resolveAllow?.(url, req)
        const actor = await o.resolveActor?.(url, req)
        const dryRun = url.searchParams.get('dryRun') === '1'
        const result = await withDb(url, req, (adapter) =>
          callFn(fnKey, args, {
            adapter,
            manifest: o.manifest,
            scope,
            allow,
            actor,
            queueNotify: o.queueNotify,
            dryRun,
            idempotencyKey: (req.headers['idempotency-key'] as string | undefined) ?? null,
            idempotencyNamespace: `fn:http:${scope?.company ?? 'none'}:${actor ?? 'anonymous'}`,
            correlationId: requestId,
            timezone: o.timezone,
            ...(o.functionLog
              ? {
                  log: o.functionLog(
                    tenantForLog(url, req) ?? '',
                    scope ?? { company: null },
                    actor ?? null,
                    requestId,
                  ),
                }
              : {}),
          }),
        ).catch(async (error) => {
          if (
            error instanceof KetError &&
            error.code === 'E_FN_NOT_PERMITTED' &&
            actor &&
            o.onFunctionDenied
          ) {
            try {
              await o.onFunctionDenied({ fn: fnKey, actor, scope: scope ?? { company: null } }, url, req)
            } catch {
              /* best effort */
            }
          }
          throw error
        })
        // The write log is a dry run's preview and nothing else. A real call's log
        // can hold every column the handler wrote, including the ones the declared
        // output leaves out, so it never leaves the server.
        return json(
          res,
          200,
          result.dryRun
            ? result
            : {
                ok: result.ok,
                value: result.value,
                dryRun: false,
                ...(result.replayed ? { replayed: true } : {}),
              },
        )
      }

      // The configured preview is a framework route that uses the theme renderer.
      if (
        o.theme &&
        !introspectionDisabled &&
        (development || !frameworkPath || url.pathname === previewPath)
      ) {
        const theme = await resolveTheme(url, req)
        if (!theme) {
          res.writeHead(404, { 'content-type': 'text/plain' })
          return res.end('not found')
        }
        const scope = o.pageScope ? await o.pageScope(url, req) : {}
        const privatePage = o.pagePrivate?.(url, req) === true
        const presented = o.pageRender?.(scope)
        if (presented)
          return send(
            res,
            privatePage
              ? { ...presented, headers: { ...presented.headers, ...PRIVATE_PAGE_HEADERS } }
              : presented,
            security,
            { nonce, buildId },
          )
        const pageRegion = o.pageRegion
        if (pageRegion && isNavigationRequest(req)) {
          const page = scope['page'] as { title?: unknown } | undefined
          const fragment = navigablePage(req, {
            title: String(page?.title ?? ''),
            document: () => html``,
            slots: {
              [pageRegion]: () => html`${trustedMarkup(theme.renderRegion(pageRegion, scope))}`,
            },
          })
          return send(
            res,
            privatePage
              ? { ...fragment, headers: { ...fragment.headers, ...PRIVATE_PAGE_HEADERS } }
              : fragment,
            security,
            { nonce, buildId },
          )
        }
        const fullHtml = bootstrapDocument(
          withThemeTokens(theme.renderRegion('layout', scope), theme.tokensCss),
          nonce,
          forceBrowserBootstrap,
        )
        if (privatePage) res.setHeader('cache-control', PRIVATE_PAGE_HEADERS['cache-control'])
        security.protectMarkup(res, nonce)
        // The navigation fragment above stays 200: the client router treats any other status
        // as a refused navigation, where a missing page should still render its message.
        res.writeHead(scope['missing'] === true ? 404 : 200, {
          'content-type': 'text/html; charset=utf-8',
          'x-ket-build': buildId,
          ...(o.pageRegion ? { vary: 'X-Ket-Navigation' } : {}),
          ...(privatePage ? PRIVATE_PAGE_HEADERS : {}),
        })
        return res.end(fullHtml)
      }
      return json(res, 404, { code: 'E_NOT_FOUND', message: `no route for ${url.pathname}` })
    } catch (e) {
      if (trace) trace.code = traceErrorCode(e)
      // Anything that is not a named contract failure escaped a `try` nobody wrote,
      // and so did a failure that arrived after the headers went out. Both used to
      // be discarded here: the client got a message and the server kept nothing.
      const defect = !(e instanceof KetError) || isDefectError(e.code)
      if (defect || res.headersSent) {
        requestLog?.log({
          level: 'error',
          event: 'unhandled',
          durationMs: Date.now() - started,
          error: e,
          fields: { method: req.method ?? '', route, headersSent: res.headersSent },
        })
      }
      // A streaming response has already sent its headers; there is no status code
      // left to send, so the only honest thing is to close the socket.
      if (res.headersSent) {
        if (!res.writableEnded) res.destroy(e as Error)
        return
      }
      if (e instanceof FormValidationError) return json(res, 422, e.toJSON())
      const status = defect ? 500 : statusForError((e as KetError).code)
      const code = defect ? INTERNAL_ERROR.code : (e as KetError).code
      if (o.renderErrorPage && wantsHtml(req)) {
        // A page that fails to render an error is worse than the error, so the
        // fallback is the JSON that was always there.
        const page = await o.renderErrorPage({ code, status, url: requestUrl(req), req }).catch(() => null)
        if (page !== null) {
          security.protectMarkup(res, nonce)
          res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' })
          return res.end(page)
        }
      }
      if (defect) return json(res, 500, INTERNAL_ERROR)
      const body = (e as KetError).toJSON()
      return json(res, status, o.errorDetail === false ? { ...body, hint: null, at: null } : body)
    } finally {
      if (trace) {
        trace.route = route
        trace.statusCode = res.headersSent ? res.statusCode : null
        if (res.destroyed && !res.writableEnded) trace.code ??= 'E_REQUEST_ABORTED'
        else if (res.statusCode >= 500) trace.code ??= 'E_HTTP_STATUS'
      }
      requestLog?.log({
        // A stylesheet is not an application event. One page load is dozens of
        // asset requests, and at info they would be most of what a deployment
        // says about itself.
        level: route === 'asset' ? 'debug' : 'info',
        event: 'http_request',
        durationMs: Date.now() - started,
        fields: { method: req.method ?? '', route, status: res.statusCode },
      })
    }
  }

  const serveRequest = (req: IncomingMessage, res: ServerResponse) => {
    if (!requestTrace.hasSubscribers) return handleRequest(req, res)
    return traceOperation(
      requestTrace,
      { kind: 'request', method: req.method ?? '', upgrade: false },
      (trace) => handleRequest(req, res, trace),
    )
  }
  const server = createServer({ shouldUpgradeCallback: isWebSocketUpgrade }, (req, res) => {
    const header = req.headers.traceparent
    if (header === undefined && !hasTraceContext()) return serveRequest(req, res)
    return atTraceBoundary(header, serveRequest, req, res)
  })

  /**
   * A WebSocket asks the same route the same question a request would.
   *
   * The route runs with the upgrade request — its sign-in check, the rate limit
   * and its own authentication see exactly what a fetch would show them — and
   * only an answer made by websocket() opens a socket. Anything else is written
   * back as the HTTP answer it is, and the connection closed.
   */
  const peers = new Set<WebSocketPeer>()
  const handleUpgrade = async (req: IncomingMessage, socket: Duplex, head: Buffer, trace?: TraceOutcome) => {
    const started = Date.now()
    let route = '(unmatched)'
    let requestLog = o.log
    let status = 101
    socket.on('error', () => {})
    try {
      const url = requestUrl(req)
      if (url.pathname === LIVENESS_PATH || url.pathname === READINESS_PATH) {
        route = url.pathname
        status = 400
        return rejectUpgrade(socket, status, { 'cache-control': 'no-store' }, '')
      }
      requestLog = o.log?.child({ tenant: tenantForLog(url, req) })
      const policy = o.rateLimit?.(url, req)
      if (policy) {
        const verdict = await withDb(url, req, (adapter) => claimRateSlot(adapter, policy))
        if (!verdict.ok) {
          route = `rate:${policy.action}`
          status = 429
          return rejectUpgrade(
            socket,
            429,
            {
              'content-type': 'application/json; charset=utf-8',
              'retry-after': String(Math.max(1, Math.ceil(verdict.retryAfterMs / 1_000))),
            },
            JSON.stringify({ code: 'E_RATE_LIMITED', message: `too many "${policy.action}" requests` }),
          )
        }
      }
      const matched = matchRoute(url.pathname)
      if (!matched) {
        status = 404
        return rejectUpgrade(
          socket,
          404,
          { 'content-type': 'application/json; charset=utf-8' },
          JSON.stringify({ code: 'E_NOT_FOUND', message: `no route for ${url.pathname}` }),
        )
      }
      route = matched.path
      const result = await matched.value.handler(url, req, matched.params)
      if (!result.webSocket) {
        status = result.status ?? 200
        const body = typeof result.body === 'string' || result.body instanceof Uint8Array ? result.body : ''
        return rejectUpgrade(
          socket,
          status,
          { 'content-type': contentType(result.type ?? 'text/html'), ...result.headers },
          body,
        )
      }
      const socketRoute = route
      const log = requestLog
      const peer = acceptWebSocket(req, socket, head, result.webSocket, {
        closed: (code, durationMs) => {
          peers.delete(peer as WebSocketPeer)
          log?.log({
            level: 'info',
            event: 'websocket_closed',
            durationMs,
            fields: { route: socketRoute, code },
          })
        },
        failed: (error) =>
          log?.log({
            level: 'error',
            event: 'unhandled',
            error,
            fields: { route: socketRoute, websocket: true },
          }),
      })
      if (!peer) status = 400
      else if (!socket.destroyed) peers.add(peer)
    } catch (e) {
      if (trace) trace.code = traceErrorCode(e)
      const defect = !(e instanceof KetError) || isDefectError(e.code)
      if (defect)
        requestLog?.log({
          level: 'error',
          event: 'unhandled',
          durationMs: Date.now() - started,
          error: e,
          fields: { method: req.method ?? '', route, websocket: true },
        })
      status = defect ? 500 : statusForError((e as KetError).code)
      rejectUpgrade(
        socket,
        status,
        { 'content-type': 'application/json; charset=utf-8' },
        JSON.stringify(defect ? INTERNAL_ERROR : (e as KetError).toJSON()),
      )
    } finally {
      if (trace) {
        trace.route = route
        trace.statusCode = status
        if (status >= 500) trace.code ??= 'E_HTTP_STATUS'
      }
      requestLog?.log({
        level: 'info',
        event: 'http_request',
        durationMs: Date.now() - started,
        fields: { method: req.method ?? '', route, status, websocket: true },
      })
    }
  }

  const serveUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (!requestTrace.hasSubscribers) return handleUpgrade(req, socket, head)
    return traceOperation(
      requestTrace,
      { kind: 'request', method: req.method ?? '', upgrade: true },
      (trace) => handleUpgrade(req, socket, head, trace),
    )
  }
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const header = req.headers.traceparent
    if (header === undefined && !hasTraceContext()) return serveUpgrade(req, socket, head)
    return atTraceBoundary(header, serveUpgrade, req, socket, head)
  })

  return {
    server,
    streams: await streamsFor(o.adapter ?? null),
    listen(port = o.port ?? 3000, host?: string): Promise<number> {
      return new Promise((resolve) =>
        server.listen({ port, host }, () => resolve((server.address() as { port: number }).port)),
      )
    },
    close(): Promise<void> {
      readiness.drain()
      // An open socket keeps server.close() waiting, so each is asked to leave:
      // 1001, "going away", which a client reads as reconnect-elsewhere. Idle
      // keep-alive connections and event streams would never leave on their own;
      // a request still running gets the grace period, and then its connection is
      // dropped, because a platform that kills the process first skips everything
      // after this — the adapter, the log sink and the records of the shutdown.
      const closed = new Promise<void>((r) => server.close(() => r()))
      for (const peer of peers) peer.close(1001, 'server shutting down')
      for (const end of liveStreams) end()
      server.closeIdleConnections()
      const grace = setTimeout(() => server.closeAllConnections(), o.shutdownGraceMs ?? 10_000)
      grace.unref()
      return closed.finally(() => clearTimeout(grace))
    },
  }
}
