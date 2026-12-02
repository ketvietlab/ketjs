// Booting a deployment: the sequence every deployment repeats, written once.
//
// Before this, running a KetSuite-shaped deployment meant ~150 lines of hand-written boot
// in the deployment itself — open a database, migrate, register functions,
// decide who the request is, build the theme, mount the framework's
// own routes, print something useful, shut down cleanly. Every one of those lines
// is deployment-agnostic, and every second deployment would have copied them, drift included.
//
// What stays with the deployment is what only it knows: which modules it ships, which
// function turns a path into a page, which extra routes it serves, and how to open
// a datastore that is not SQLite. Those arrive through `DeploymentSpec.serve` as data
// rather than as a closure the framework has to trust.

import { withoutVersion } from './assets.ts'
import { translator } from '../kernel/i18n.ts'
import { KetError } from '../kernel/errors.ts'
import { createTheme } from '../theme/render.ts'
import { checkLayerOrder, LAYER_ORDER } from '../theme/tokens.ts'
import { agentDescriptor } from '../agent/capabilities.ts'
import { migrateOne } from '../data/fleet.ts'
import { callFn } from './fn.ts'
import { globalScope, scopesByCompany } from './ctx.ts'
import { AGENT_PATH, createHttpServer, HEALTH_PATH } from './http.ts'
import type { HttpRouteEntry, ServeOpts } from './http.ts'
import { LIVENESS_PATH, READINESS_PATH } from './health.ts'
import type { ReadinessOptions } from './health.ts'
import { cspNonce } from './http-security.ts'
import type { SecurityHeaders } from './http-security.ts'
import { assertSessionContext, createSessions, dbSessionStore, scopeForSession } from './session.ts'
import { createTenants, singleTenant } from './tenants.ts'
import { createJoints } from '../theme/joints.ts'
import { buildMenu } from '../kernel/menu.ts'
import type { MenuNode } from '../kernel/menu.ts'
import type { IslandRegistry, Markup } from '@ketvietlab/ketjs-view'
import type { Tenants, TenantSpec } from './tenants.ts'
import { createAdapterPool } from '../data/pool.ts'
import type { SessionContext, Sessions, SessionOptions, SessionRecord } from './session.ts'
import { sameSessionContext } from './sessionstore.ts'
import { document, json, layeredStylesheet, text, withHeaders } from './respond.ts'
import { join, isAbsolute } from 'node:path'
import { html, each, renderToString } from '@ketvietlab/ketjs-view'
import { sqliteStore } from './config.ts'
import { bootRuntimeFromSpec } from './runtime.ts'
import { traceOf } from './log/index.ts'
import type { RatePolicy } from './ratelimit.ts'
import type { Logger, OpenLog } from './log/index.ts'
import type { RuntimeConfig, RuntimeDefaults, OpenStore } from './config.ts'
import { namespacedStorage, storageFromConfig } from './storage/index.ts'
import type { OpenStorage, Storage } from './storage/index.ts'
import type { OpenTransport } from './transport/index.ts'
import type { DeploymentSpec, NavigationSpec } from '../kernel/workspace.ts'
import type { Translator } from '../kernel/i18n.ts'
import type { Adapter, Manifest, Scope } from '../types.ts'
import type { IncomingMessage } from 'node:http'
import type { RouteParams } from '../kernel/routes.ts'
import { randomBytes } from 'node:crypto'
import { notificationHub } from './notify.ts'
import type { Streams, StreamStore } from './stream.ts'

export type { Html, RouteResult } from './respond.ts'
export {
  page,
  fragment,
  navigablePage,
  isNavigationRequest,
  text,
  bytes,
  streamed,
  raw,
  withHeaders,
} from './respond.ts'
export { json } from './respond.ts'
import type { Html, RouteResult } from './respond.ts'
export type Route = (
  url: URL,
  req: IncomingMessage,
  params: RouteParams,
) => Promise<RouteResult> | RouteResult

/**
 * What a route needs that only the running server has. Handed to `serve.routes` so
 * deployment screens can read live state without reaching for module-level globals.
 */
export type ServeContext = {
  /** Resolve placement data for a custom public route using the deployment's native section contracts. */
  resolveSectionData: (
    layout: unknown,
    siteId: string | null,
    url: URL,
    req: IncomingMessage,
  ) => Promise<Record<string, unknown>>
  /** The immutable manifest selected by this deployment. */
  manifest: Manifest
  /** The authored deployment and its external-client compatibility policy. */
  deploymentName: string
  clientCompatibility: ClientCompatibilityPolicy | null
  /** Same manifest for every tenant; request-shaped for convenient route composition. */
  live: (req: IncomingMessage) => Promise<Manifest>
  /**
   * Listen for `ctx.notify` on a channel — what a websocket route waits on.
   *
   * One database listener per channel per process, however many connections
   * share it. `onReady` runs when listening starts and after every reconnect,
   * because notifications sent during the gap were lost and whatever they would
   * have said needs re-reading.
   *
   * A deployment with a database per tenant listens to one tenant at a time: pass
   * the request whose tenant it is. Until the returned stop runs, that tenant's
   * database stays open in the pool, so stop when its last listener goes.
   */
  subscribe: (
    channel: string,
    onMessage: (payload: string) => void,
    onReady?: () => void,
    request?: { url: URL; req: IncomingMessage },
  ) => Promise<() => Promise<void>>
  /**
   * Which tenant a request belongs to; empty for a deployment with one datastore.
   * What a route keys per-tenant state by, such as the listeners of `subscribe`.
   */
  tenantKeyOf: (url: URL, req: IncomingMessage) => string
  config: RuntimeConfig
  /** This deployment's operational log, for a route that has to record a failure it answered generically. */
  logger: Logger
  /**
   * Identity already resolved for this request, whether asserted by a gateway or loaded from a session.
   * `origin` says which: `request` for `resolveIdentity`, `session` for a cookie session.
   */
  requestIdentityOf: (
    url: URL,
    req: IncomingMessage,
  ) => Promise<(RequestIdentity & { sessionId: string; origin: RequestIdentityOrigin }) | null>
  /**
   * Where a viewer whose identity a gateway asserted signs out, or null when the deployment declared
   * none. A cookie session always signs out through `POST /logout`.
   */
  signOutPath: string | null
  scopeOf: (url: URL, req: IncomingMessage) => Promise<Scope>
  localeOf: (url: URL, req: IncomingMessage) => string
  translate: (locale: string) => Translator
  /** A function call carrying this request's tenant, live manifest and scope. */
  call: (
    name: string,
    input: Record<string, unknown>,
    url: URL,
    req: IncomingMessage,
    options?: {
      idempotencyKey?: string | null
      idempotencyNamespace?: string | null
      idempotencyDigest?: string | null
      correlationId?: string | null
    },
  ) => Promise<unknown>
  /**
   * The same call with the permission check off.
   *
   * Named so it is one word to grep for, like `raw`. It exists because deciding
   * *what* a caller may do is itself a question someone has to be allowed to ask:
   * a permission resolver that went through the check would be asking permission
   * to find out whether it has permission. Nothing else has that excuse.
   */
  callUnchecked: (
    name: string,
    input: Record<string, unknown>,
    url: URL,
    req: IncomingMessage,
    options?: {
      idempotencyKey?: string | null
      idempotencyNamespace?: string | null
      idempotencyDigest?: string | null
      correlationId?: string | null
    },
  ) => Promise<unknown>
  /**
   * Call inside exactly one company after this route has authenticated an
   * external credential that is bound to that company.
   *
   * This is intentionally separate from `callUnchecked`: provider callbacks
   * arrive without a staff session, so their request scope cannot select the
   * legal entity. The company id must come from verified credential material,
   * never from an unsigned path, query, header, or body field alone. The call
   * remains in the request's tenant and cannot widen to another company.
   */
  callUncheckedForVerifiedCompany: (
    name: string,
    input: Record<string, unknown>,
    companyId: string,
    url: URL,
    req: IncomingMessage,
    options?: {
      idempotencyKey?: string | null
      idempotencyNamespace?: string | null
      idempotencyDigest?: string | null
      correlationId?: string | null
    },
  ) => Promise<unknown>
  /** Whether this request's effective allow-list contains one exact function key. */
  allows: (name: string, url: URL, req: IncomingMessage) => Promise<boolean>

  /** What this deployment declared its navigation to mean. Null when it declared nothing. */
  navigation: NavigationSpec | null
  /** The document every screen sits in. Markup, not a string — see respond.ts. */
  document: (o: { lang: string; title?: string; head?: Html; body: Html }) => Html
  /** Composed modules' stylesheets for this tenant, in dependency order. */
  styles: (req: IncomingMessage) => Promise<Html>
  /**
   * Render an extension point: every composed module's fills, in dependency
   * order, as markup a template inserts verbatim.
   *
   * Empty when nobody fills it, and empty when a composed module omitted it.
   */
  joint: (url: URL, req: IncomingMessage, key: string, props?: Record<string, unknown>) => Promise<Markup>
  /** False when a composed module omitted this joint — see jointShows in screens. */
  jointShows: (url: URL, req: IncomingMessage, key: string) => Promise<boolean>
  /**
   * The navigation tree as this viewer sees it: what the deployment composes and
   * what this request may call.
   */
  menu: (url: URL, req: IncomingMessage) => Promise<MenuNode[]>
  /** Printable reports for a model whose read-only source this viewer may call. */
  reportsOf: (
    url: URL,
    req: IncomingMessage,
    target: string,
  ) => Promise<import('../types.ts').ComposedReport[]>
  /**
   * This request's sessions. A function because with subdomain tenants they live
   * in that tenant's database — one per tenant, not one per deployment.
   */
  sessionsOf: (url: URL, req: IncomingMessage) => Promise<Sessions | null>
  /** Blob storage isolated to this request's tenant. */
  storageOf: (url: URL, req: IncomingMessage) => Promise<Storage>
}

/**
 * How a path becomes a page. The resolver is named rather than passed, so the
 * framework never learns which module provides pages — swap the module and this
 * one string changes.
 *
 * The named function takes `{ path }` and returns null, or a row with `title` and
 * `layout` (the sections, as an array or as the JSON the database gave back).
 */
export type PagesSpec = {
  /** Trusted deployment presenter. Return null to use the configured KTL theme. */
  render?: (scope: Record<string, unknown>) => RouteResult | null
  resolve: string
  /** Optional function taking `{ host }` and returning site id, title, locale and theme. */
  siteResolve?: string
  /**
   * Optional function taking `{ siteId }` and returning the site's navigation.
   * Its answer reaches a theme as `menu`; without it a theme that draws
   * navigation draws nothing, which is a blank nav rather than an error.
   */
  menuResolve?: string
  /**
   * Optional function taking `{ token }` and answering the same shape as
   * `resolve`, for a draft nobody has published yet. Without it a deployment
   * can mint preview links and has nowhere to spend them.
   */
  previewResolve?: string
  /**
   * Where a preview link points. Defaults to `/_ket/preview`, inside the
   * namespace the framework already owns, so no published page can claim it.
   */
  previewPath?: string
  /** Theme region whose host carries the same data-ket-slot name. */
  region?: string
  /** Message key for the title of a path that has no page. */
  notFound?: string
  siteTitle?: string
}

export type SessionResolveContext = {
  adapter: Adapter
  manifest: Manifest
  record: SessionRecord
  url: URL
  req: IncomingMessage
}

/**
 * Identity established by infrastructure in front of the deployment.
 *
 * The resolver is the trust boundary: callers must verify the proxy credential
 * (for example a short-lived signed assertion) before returning an identity.
 * KetJS then applies the same actor, scope and permission pipeline used by a
 * cookie session without persisting a second login session in the tenant DB.
 */
export type RequestIdentity = {
  userId: string
  companies: string[]
  company: string | null
  branch?: string | null
  branches?: string[] | null
  securityVersion?: number
}

/** Where a request's identity came from: a cookie session, or `resolveIdentity` for this request. */
export type RequestIdentityOrigin = 'session' | 'request'

export type RequestIdentityResolveContext = {
  adapter: Adapter
  manifest: Manifest
  url: URL
  req: IncomingMessage
}

export type ServeSpec = {
  /**
   * How long shutdown lets in-flight HTTP requests finish before dropping their
   * connections. Defaults to 10 seconds; set it below the platform's grace period.
   */
  shutdownGraceMs?: number
  /** Optional dependency check for the built-in HTTP readiness probe. */
  readiness?: ReadinessOptions
  pages?: PagesSpec
  /**
   * The cascade layer order every page declares, when a UI library brings layers
   * of its own or a module puts a stylesheet into one (`styles: [{ href, layer }]`).
   * It keeps `ket.reset, ket.theme, ket.app, ket.user` in that order and adds the
   * other layers around them, e.g. `['ui', ...LAYER_ORDER]` to put a library
   * entirely under the framework. A dotted name is a sublayer, so the layers of
   * one parent are written together (see `checkLayerOrder`). The document, the
   * theme's tokens and the site's tokens all declare this one order.
   * Absent means the published order.
   */
  cascadeLayers?: readonly string[]
  assets?: { prefix: string; dir: string }
  /** Immutable release/image identifier used to reject a stale browser runtime. */
  buildId?: string
  securityHeaders?: SecurityHeaders
  routes?: (ctx: ServeContext) => Record<string, HttpRouteEntry>
  /** Anything other than SQLite; the framework cannot depend on a driver. */
  openStore?: OpenStore
  /** Override the built-in local/S3 storage selected by RuntimeConfig. */
  openStorage?: OpenStorage
  /** Inject a deployment-owned outbound provider for durable worker jobs. */
  openTransport?: OpenTransport
  /**
   * Send operational records somewhere the framework does not know how to reach.
   *
   * The built-ins need nothing but Node, so anything requiring a client library
   * belongs here rather than in the framework — the same fence as `openStore`.
   * Level filtering, redaction and failure isolation are applied around whatever
   * this returns, so a sink cannot break the work it is describing.
   *
   * Return a fresh driver per call rather than one memoised instance. A process
   * that runs both roles — `ket dev` — opens the sink once for HTTP and once for
   * the worker and closes each with its own role; a shared instance is closed by
   * whichever shuts down first, and the other role's last records are written to a
   * handle that is already gone.
   */
  openLog?: OpenLog
  /** Version and maintenance policy published by profile bootstrap routes. */
  clientCompatibility?: ClientCompatibilityPolicy
  /** Backing store for the built-in resumable stream transport. */
  streamStore?: StreamStore
  /**
   * Authorize a public stream id and map it to the exact tenant-namespaced topic
   * used by `BootedDeployment.streams`. Absent or null keeps the endpoint closed.
   */
  resolveStream?: (
    ctx: ServeContext,
    id: string,
    url: URL,
    req: IncomingMessage,
  ) => string | null | Promise<string | null>
  /**
   * How long a stream connection is held open, and how long its tail waits
   * before reading again when nothing woke it. See `ServerOptions`.
   */
  streamTimeoutMs?: number
  streamPollMs?: number
  /** Maximum buffered body accepted by the generic JSON function transport. */
  maxJsonBodyBytes?: number
  /**
   * A ceiling on how often one caller may reach a route, or null for no ceiling.
   *
   * Per-request rather than global on purpose: a durable check costs a database
   * round trip, so pointing it at everything hands an attacker a lever. Name the
   * routes where repetition is the abuse.
   */
  rateLimit?: (ctx: ServeContext, url: URL, req: IncomingMessage) => RatePolicy | null
  /**
   * Turn on sessions. Present means the X-Ket-Company shim is gone and identity
   * comes from a signed cookie; absent means the shim stays and the banner says so.
   */
  sessions?: Omit<SessionOptions, 'store'> & { store?: SessionOptions['store'] }
  /** Revalidate live account state and memberships before scope and permissions. */
  resolveSession?: (ctx: SessionResolveContext) => Promise<SessionContext | null>
  /** Verify and resolve identity asserted by a trusted gateway for this request. */
  resolveIdentity?: (ctx: RequestIdentityResolveContext) => Promise<RequestIdentity | null>
  /**
   * The scope a request with no identity gets, read from this request's tenant.
   *
   * `sessions.anonymous` is one scope for the whole deployment, which is right for a
   * single datastore and wrong for a fleet: each tenant database names its own
   * company, so a public page on one tenant's host has to read as that tenant's
   * company. Return null to fall back to `sessions.anonymous`.
   */
  resolveAnonymousScope?: (ctx: RequestIdentityResolveContext) => Promise<Scope | null>
  /**
   * Where a viewer signs out when `resolveIdentity` asserted their identity. `POST /logout` only
   * ends a KetJS cookie session, so a gateway login needs the gateway's own sign-out, which also
   * ends the upstream login. Absent, the backend shows the viewer without a sign-out control.
   */
  signOutPath?: string
  /** Classify non-staff credentials so the generic function transport can fail closed. */
  resolveAudience?: (url: URL, req: IncomingMessage) => string | null | Promise<string | null>
  /**
   * Serve several tenants, one database each. Every tenant runs this same deployment.
   */
  tenants?: TenantSpec
  /**
   * Which functions a signed-in user may call. Absent means no restriction, which
   * is what a deployment without roles is. Returning a list restricts every call the
   * request makes, including the ones a route makes on its behalf.
   *
   * The request is handed over because answering the question almost always means
   * asking the database, and which database that is comes from the request. A
   * resolver that had to invent one could only reach the tenant a bare URL happens
   * to resolve to — which is the wrong one for every tenant but the default.
   */
  permissions?: (
    ctx: ServeContext,
    userId: string,
    url: URL,
    req: IncomingMessage,
  ) => Promise<readonly string[] | null>
  /** Server-observed authorization refusal. Receives no submitted inputs or secrets. */
  onFunctionDenied?: (
    ctx: ServeContext,
    event: { fn: string; actor: string; scope: Scope },
    url: URL,
    req: IncomingMessage,
  ) => Promise<void>
  defaults?: RuntimeDefaults
}

export type ClientCompatibilityPolicy = {
  minimumVersions: { ios: string; android: string }
  recommendedVersions?: { ios: string; android: string }
  maintenance?: { enabled: boolean; messages?: Record<string, string> }
}

export type BootedDeployment = {
  name: string
  manifest: Manifest
  /** The datastore, when there is exactly one. Null when the deployment serves tenants. */
  adapter: Adapter | null
  /** Per-tenant access, and the only form that works in both modes. */
  tenants: Tenants
  config: RuntimeConfig
  /** Writers for the same store served by the authorized stream endpoint. */
  streams: Streams
  /**
   * This deployment's logger, carrying its name and process role.
   *
   * A host that calls functions in process — a seeding script, a test harness —
   * narrows it with `child` and hands it to `callFn`, so those calls are recorded
   * the same way a served one is instead of silently escaping the pipeline.
   */
  logger: Logger
  port: number
  banner: () => Promise<string>
  close: () => Promise<void>
}

export type BootDeploymentOptions = {
  env?: Record<string, string | undefined>
  port?: number
  /** Boot progress. Long-running serve keeps its banner separate. */
  log?: (line: string) => void
  /** Redirect this process's operational records, without editing the spec. */
  openLog?: OpenLog
}

/**
 * Opens, migrates, and serves. Returns before listening is announced so a
 * caller can print its own banner, or a test can boot on port 0 and never print.
 */
export function bootDeployment(
  spec: DeploymentSpec,
  o: BootDeploymentOptions = {},
): Promise<BootedDeployment> {
  return bootDeploymentFromSpec(spec, o)
}

export async function bootDeploymentFromSpec(
  spec: DeploymentSpec,
  o: BootDeploymentOptions,
  composed?: Manifest,
): Promise<BootedDeployment> {
  const serve = spec.serve ?? {}
  // Checked before anything renders, so a bad order stops the boot instead of
  // the first page.
  const cascadeLayers = serve.cascadeLayers ? checkLayerOrder(serve.cascadeLayers) : undefined
  const log = o.log ?? console.log
  // `o.log` above is the boot-progress printer this function has always taken;
  // `logSink` is the deployment's operational sink. Different things, and the
  // older name is public API, so the new one is the one that gets qualified.
  const { config, modules, manifest, log: logSink, logger } = await bootRuntimeFromSpec(spec, o, composed)
  // Off: one global scope. No request, session or development header carries a company.
  const byCompany = scopesByCompany(manifest)
  const baseStorage = await (serve.openStorage ?? storageFromConfig)(config)
  const storages = new Map<string, Storage>()
  const storageFor = (key: string): Storage => {
    const namespace = key || spec.name
    let storage = storages.get(namespace)
    if (!storage) {
      storage = namespacedStorage(baseStorage, namespace)
      storages.set(namespace, storage)
    }
    return storage
  }

  // Opened here only when there is one. With tenants there is no single datastore,
  // and a nullable field says that more honestly than a default one would.
  const adapter: Adapter | null = serve.tenants ? null : await (serve.openStore ?? sqliteStore)(config)
  if (adapter) {
    if (config.migrateOnBoot) {
      const ops = await migrateOne(adapter, manifest, { deployment: spec.name })
      if (ops.length) log(`  migrate: ${ops.length} operation(s)`)
    }
  }

  /**
   * How a request finds its database. One datastore is the degenerate case of the
   * same interface rather than a second code path — two paths through the thing
   * that decides whose data a request sees is exactly how one of them rots.
   */
  /**
   * Where logins live.
   *
   * With tenants arriving by subdomain the Host names the tenant before any cookie
   * is read, so each tenant keeps its own sessions in its own database — which is
   * also the isolation you want: a session id from one tenant simply is not in
   * another's table.
   *
   * A deployment serving every tenant from one domain must still resolve the tenant
   * before reading the cookie — for example from a trusted gateway assertion, path,
   * or explicit header. It may pass `sessions.store` as one shared identity store;
   * every record is then tenant-bound, and a session never selects a datastore.
   */
  const sharedStore = serve.sessions?.store ?? null
  const configuredSessionSecret = serve.sessions?.secret || config.secret
  const generatedTenantSecret =
    serve.sessions && serve.tenants && !configuredSessionSecret ? randomBytes(32).toString('base64url') : null
  // Outside development a session secret must be stable: a generated one signs out
  // every user on restart and differs on every pod, which looks like random logouts.
  if (serve.sessions && !configuredSessionSecret && !config.developmentIdentity)
    throw new KetError({
      code: 'E_SESSION_SECRET_REQUIRED',
      module: 'server',
      message: `deployment "${spec.name}" has sessions but no KET_SECRET or sessions.secret`,
      hint: 'set KET_SECRET to one stable random value shared by every replica; KET_DEV=1 generates one for local development',
    })
  const sessionOpts = serve.sessions
    ? {
        // The cookie is Secure unless this is local development. The bind address says
        // nothing about the scheme: a server on 127.0.0.1 behind a TLS proxy is public.
        secure: !config.developmentIdentity,
        // A deployment without companies has no company to require of a session.
        requireCompany: byCompany,
        ...serve.sessions,
        ...(configuredSessionSecret ? { secret: configuredSessionSecret } : {}),
        ...(generatedTenantSecret ? { secret: generatedTenantSecret, ephemeralSecret: true } : {}),
      }
    : null
  const makeSessions = sessionOpts
    ? (a: Adapter, tenant?: string) =>
        createSessions({
          ...sessionOpts,
          ...(sharedStore && tenant !== undefined ? { tenant } : {}),
          store: sharedStore ?? dbSessionStore(a),
        })
    : null

  // Single datastore: one Sessions, built now. Tenant deployments expose one
  // lease-safe facade per tenant. Facades may share a backing store, but remain
  // distinct so every record and administrative operation stays tenant-bound.
  const sessions: Sessions | null = makeSessions && adapter ? await makeSessions(adapter) : null

  const islandRegistry = (): IslandRegistry => {
    const registry: IslandRegistry = {}
    for (const module of modules) {
      for (const [name, definition] of Object.entries(module.islands)) registry[name] = definition.view
    }
    return registry
  }

  const availableThemes = [spec.theme, ...(spec.themes ?? [])].filter(
    (theme): theme is NonNullable<typeof theme> => theme !== undefined,
  )
  const fallbackTheme = spec.theme ?? availableThemes[0]
  const themeFactory =
    spec.headless || !fallbackTheme
      ? {}
      : {
          theme: (live: Manifest) =>
            createTheme(live, modules, {
              translate: translate(config.defaultLocale),
              theme: fallbackTheme.name,
              ...(cascadeLayers ? { cascadeLayers } : {}),
            }),
        }

  // Fills are KTL, so they translate the way templates do.
  const jointFactory = (live: Manifest, locale: string) =>
    createJoints(live, { translate: translate(locale), islands: islandRegistry() })

  const tenants: Tenants = serve.tenants
    ? createTenants({
        spec: serve.tenants,
        pool: createAdapterPool({
          create: (key) => (serve.tenants as TenantSpec).open(key, config),
          ...(serve.tenants.max !== undefined ? { max: serve.tenants.max } : {}),
          ...(serve.tenants.idleMs !== undefined ? { idleMs: serve.tenants.idleMs } : {}),
        }),
        manifest,
        ...(config.migrateOnBoot
          ? {
              prepare: async (key, a) => {
                const ops = await migrateOne(a, manifest, { deployment: spec.name })
                if (ops.length) log(`  migrate [${key}]: ${ops.length} operation(s)`)
              },
            }
          : {}),
        ...(makeSessions ? { sessions: makeSessions } : {}),
        joints: jointFactory,
        ...themeFactory,
      })
    : singleTenant({
        adapter: adapter as Adapter,
        manifest,
        joints: jointFactory,
        ...themeFactory,
        sessions,
      })

  /**
   * Sessions, when the deployment asks for them. Absent, the header shim stays and the
   * banner keeps saying so — a deployment that has not wired auth yet should look like
   * one rather than quietly appear to have it.
   */
  /** This request's tenant's sessions — the same instance for all, when shared. */
  const sessionsOf = (url: URL, req: IncomingMessage): Promise<Sessions | null> =>
    sessions ? Promise.resolve(sessions) : tenants.ofRequest(url, req, async (t) => t.sessions)

  // One cookie lookup per request even though scope, permissions and actor all
  // depend on it. With tenant databases this also avoids three separate leases.
  const authenticationEnabled = Boolean(makeSessions || serve.resolveIdentity)
  // A login without a permission policy used to let every signed-in user call every
  // function. Forgetting the callback must close the deployment, not open it.
  if (authenticationEnabled && !serve.permissions)
    throw new KetError({
      code: 'E_PERMISSIONS_REQUIRED',
      module: 'server',
      message: `deployment "${spec.name}" authenticates users but declares no serve.permissions`,
      hint: 'return the functions a user may call from serve.permissions; return null there to let every signed-in user call every http function',
    })
  /**
   * Without authentication, request headers may name the company only in
   * development. Anywhere else a header is something any client can send, so the
   * caller is a stranger acting in the configured default company.
   */
  const developmentIdentity = !authenticationEnabled && config.developmentIdentity
  const sessionRecords = new WeakMap<IncomingMessage, Promise<SessionRecord | null>>()
  // Records built from `resolveIdentity`, so `requestIdentityOf` can say where an identity came from
  // without reading meaning into an id.
  const requestRecords = new WeakSet<SessionRecord>()
  const sessionRecordOf = (url: URL, req: IncomingMessage): Promise<SessionRecord | null> => {
    if (!authenticationEnabled) return Promise.resolve(null)
    let record = sessionRecords.get(req)
    if (!record) {
      record = tenants.ofRequest(url, req, async (tenant) => {
        const identity = await serve.resolveIdentity?.({
          adapter: tenant.adapter,
          manifest: tenant.live,
          url,
          req,
        })
        const manager = await sessionsOf(url, req)
        if (identity) {
          const companies = [...new Set(identity.companies)]
          if (!identity.userId) return null
          const now = Date.now()
          const asserted: SessionRecord = {
            id: `request:${identity.userId}`,
            userId: identity.userId,
            companies,
            company: identity.company,
            branch: identity.branch ?? null,
            branches: identity.branches ?? null,
            securityVersion: identity.securityVersion ?? 0,
            revision: 0,
            createdAt: now,
            expiresAt: now,
          }
          try {
            assertSessionContext(asserted, { requireCompany: manager?.requireCompany ?? byCompany })
          } catch {
            return null
          }
          requestRecords.add(asserted)
          return asserted
        }
        const raw = (await manager?.of(req)) ?? null
        if (!raw || !manager || !serve.resolveSession) return raw
        const resolved = await serve.resolveSession({
          adapter: tenant.adapter,
          manifest: tenant.live,
          record: raw,
          url,
          req,
        })
        // A different security version is a revocation: the account changed its password,
        // lost a role or was signed out everywhere. The session is not re-stamped with
        // the new version, which would keep a stolen cookie alive.
        if (!resolved || resolved.securityVersion !== raw.securityVersion) {
          await manager.store.destroy(raw.id)
          return null
        }
        if (sameSessionContext(raw, resolved)) return raw
        const updated = await manager.update(raw, resolved)
        if (updated) return updated
        // The revision moved: a parallel request reconciled this session first. Its result
        // is the one we would have written, so use it instead of turning a live user
        // anonymous for the rest of this request.
        const latest = await manager.of(req)
        return latest && sameSessionContext(latest, resolved) ? latest : null
      })
      sessionRecords.set(req, record)
    }
    return record
  }

  const actorOf = async (url: URL, req: IncomingMessage): Promise<string | null> =>
    (await sessionRecordOf(url, req))?.userId ?? null

  const requestIdentityOf = async (
    url: URL,
    req: IncomingMessage,
  ): Promise<(RequestIdentity & { sessionId: string; origin: RequestIdentityOrigin }) | null> => {
    const record = await sessionRecordOf(url, req)
    if (!record) return null
    return {
      userId: record.userId,
      sessionId: record.id,
      origin: requestRecords.has(record) ? 'request' : 'session',
      companies: [...record.companies],
      company: record.company,
      branch: record.branch,
      branches: record.branches ? [...record.branches] : null,
      securityVersion: record.securityVersion,
    }
  }

  /**
   * The one place a request's identity is decided — one function since D27,
   * precisely so that replacing headers with a login would be one change.
   *
   * With sessions on the headers are gone entirely rather than kept as a fallback:
   * a system where a header can stand in for a login is a system with no login.
   *
   * Reading a session now costs a tenant lease, because with subdomains the
   * session lives in that tenant's database. That is the price of the isolation:
   * a session id issued by one tenant is not a row in another's table at all.
   */
  const scopeOf = async (url: URL, req: IncomingMessage): Promise<Scope> => {
    if (!byCompany) return globalScope()
    if (!authenticationEnabled && !developmentIdentity)
      return { company: config.defaultCompany, companies: null, branch: null, branches: null }
    if (!authenticationEnabled) {
      const list = (h: string) =>
        ((req.headers[h] as string | undefined) ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      const company = (req.headers['x-ket-company'] as string | undefined) ?? config.defaultCompany
      const companies = list('x-ket-companies')
      const branches = list('x-ket-branch')
      return {
        company,
        companies: companies.length ? [...new Set([company, ...companies])] : null,
        branch: (req.headers['x-ket-current-branch'] as string | undefined) ?? null,
        // An absent development header means unrestricted, matching Scope's
        // null/undefined contract. `[]` is reserved for callers that explicitly
        // construct a scope with no readable branches.
        branches: branches.length ? branches : null,
      }
    }
    const record = await sessionRecordOf(url, req)
    if (!record) {
      const resolveAnonymous = serve.resolveAnonymousScope
      const tenantScope = resolveAnonymous
        ? await tenants.ofRequest(url, req, (tenant) =>
            resolveAnonymous({ adapter: tenant.adapter, manifest: tenant.live, url, req }),
          )
        : null
      if (tenantScope) return scopeForSession(null, { anonymous: tenantScope }) ?? { company: null }
      const s = await sessionsOf(url, req)
      return s?.scopeOf(null) ?? { company: null }
    }
    return scopeForSession(record) ?? { company: null }
  }

  /**
   * A locale is only ever one the deployment ships a catalogue for.
   *
   * Anything else falls back rather than being passed on: `Accept-Language: *` —
   * which Node's own fetch sends by default — used to reach Intl and throw. It also
   * closes the wider hole: the value reaches the `lang` attribute of every page,
   * and one drawn from a fixed set carries nothing into markup.
   */
  const known = new Set([
    ...Object.keys(manifest.messages ?? {}),
    config.defaultLocale,
    config.fallbackLocale,
  ])

  const requestLocales = new WeakMap<
    IncomingMessage,
    { query: string | null; header: string; locale: string }
  >()

  const localeOf = (url: URL, req: IncomingMessage): string => {
    const query = url.searchParams.get('lang')
    const header = (req.headers['accept-language'] as string | undefined) ?? ''
    const held = requestLocales.get(req)
    if (held?.query === query && held.header === header) return held.locale

    let locale = query && known.has(query) ? query : null
    if (!locale) {
      for (const part of header.split(',')) {
        const tag = part.split(';')[0]?.trim()
        if (!tag) continue
        if (known.has(tag)) {
          locale = tag
          break
        }
        const base = tag.split('-')[0]
        if (base && known.has(base)) {
          locale = base
          break
        }
      }
    }

    const resolved = locale ?? config.defaultLocale
    requestLocales.set(req, { query, header, locale: resolved })
    return resolved
  }

  const translators = new Map<string, Translator>()
  const translate = (locale: string): Translator => {
    const cached = translators.get(locale)
    if (cached) return cached
    const made = Object.freeze(translator(manifest, locale, { fallback: config.fallbackLocale }))
    if (known.has(locale)) translators.set(locale, made)
    return made
  }

  // A layer the order does not place takes its place from wherever it first
  // appears, which is after everything the document declared: above ket.user.
  // That is the opposite of why a stylesheet is put into a layer, so it stops the
  // boot instead. A layer is placed when the order names it or a layer enclosing
  // it; `ket.vendor` is neither under the published order and would land inside
  // `ket` after `ket.user`. A layer that only encloses names in the order is not
  // placed either: rules directly in `ket` outrank every `ket.*` sublayer, so a
  // stylesheet imported into `ket` would beat ket.user.
  const placedOrder: readonly string[] = cascadeLayers ?? LAYER_ORDER
  const placed = (layer: string): boolean =>
    placedOrder.some((name) => name === layer || layer.startsWith(`${name}.`))
  const source = cascadeLayers ? 'serve.cascadeLayers' : 'the published layer order'
  for (const style of manifest.styles) {
    if (!style.layer || placed(style.layer)) continue
    const inside = placedOrder.filter((name) => name.startsWith(`${style.layer}.`))
    throw new KetError({
      code: 'E_STYLE_LAYER_UNDECLARED',
      module: style.by,
      message: inside.length
        ? `"${style.by}" imports ${style.href} into cascade layer "${style.layer}", which ${source} does not place: it only encloses ${inside.join(', ')}, and rules directly in "${style.layer}" outrank every layer inside it`
        : `"${style.by}" imports ${style.href} into cascade layer "${style.layer}", which ${source} does not place`,
      hint: inside.length
        ? `import it into one of ${inside.join(', ')} or a sublayer of one`
        : style.layer.split('.')[0] === 'ket'
          ? `use one of ${LAYER_ORDER.join(', ')} or a sublayer of one, or a layer outside "ket" listed in serve.cascadeLayers`
          : `add "${style.layer}" to serve.cascadeLayers, e.g. ['${style.layer}', ${LAYER_ORDER.map((name) => `'${name}'`).join(', ')}]`,
    })
  }

  // Rendered once: the manifest is fixed for the life of the deployment.
  const styleMarkup = new Map(
    manifest.styles.map((style) => [
      style.href,
      style.layer
        ? layeredStylesheet(style.href, style.layer)
        : html`<link rel="stylesheet" href=${style.href}>`,
    ]),
  )

  /**
   * Every composed module's stylesheets, in dependency order, so a module that
   * extends another loads after it and can override it. A deployment does not
   * name another module's files by hand, so it never needs to know that module's
   * internal file layout.
   */
  const styles = async (_req: IncomingMessage): Promise<Html> =>
    html`${each(
      manifest.styles,
      (style) => style.href,
      (style) => styleMarkup.get(style.href)!,
    )}`

  /**
   * The context a call's records carry.
   *
   * Correlation and actor are hashed here rather than by the sink, so a raw value
   * never becomes a record in the first place: the framework does not export those,
   * and a log aggregator is an export.
   */
  const callLog = (tenant: string, scope: Scope, actor: string | null, correlationId?: string | null) =>
    logger.child({
      // The tenant the lease already resolved, rather than resolving it a second
      // time: `keyOf` throws for a host this deployment does not serve, and a
      // logger must never be the thing that decides a request fails.
      tenant: tenant || null,
      trace: traceOf(correlationId, config.secret),
      actor: traceOf(actor, config.secret),
      company: scope.company,
    })

  const ctx: ServeContext = {
    resolveSectionData: (layout, siteId, url, req) => resolveSectionData(layout, siteId, url, req),
    manifest,
    deploymentName: spec.name,
    clientCompatibility: serve.clientCompatibility ?? null,
    config,
    logger,
    requestIdentityOf,
    signOutPath: serve.signOutPath ?? null,
    scopeOf,
    localeOf,
    translate,
    styles,
    sessionsOf,
    storageOf: async (url, req) => storageFor(tenants.keyOf(url, req)),
    document: cascadeLayers ? (o) => document({ ...o, layers: cascadeLayers }) : document,
    joint: (url, req, key, props) =>
      tenants.ofRequest(url, req, async (t) => t.joints(localeOf(url, req)).render(key, props)),
    jointShows: (url, req, key) =>
      tenants.ofRequest(url, req, async (t) => t.joints(localeOf(url, req)).shows(key)),
    menu: async (url, req) => {
      const allow = await allowFor(url, req)
      const _ = translate(localeOf(url, req))
      // Someone who may call an inspection capability is looking, not working, and
      // `for` describes work. Narrowing their sidebar would hide the very thing
      // they were let in to see.
      const inspecting = allow !== null && (spec.navigation?.audit ?? []).some((key) => allow.includes(key))
      return tenants.ofRequest(url, req, async (t) =>
        buildMenu(t.live, {
          allow,
          translate: (k) => _(k),
          locale: _.locale,
          active: url.pathname,
          groups: spec.navigation?.groups,
          demote: spec.navigation?.demote,
          intent: !inspecting,
        }),
      )
    },
    reportsOf: async (url, req, target) => {
      const allow = await allowFor(url, req)
      return tenants.ofRequest(url, req, async (t) =>
        Object.values(t.live.reports).filter(
          (report) =>
            t.live.routes['/reports/{report}/{id}'] !== undefined &&
            report.target === target &&
            (allow === null || allow.includes(report.source)),
        ),
      )
    },
    navigation: spec.navigation ?? null,
    allows: async (name, url, req) => {
      const allow = await allowFor(url, req)
      return allow === null || allow.includes(name)
    },
    live: (req) => tenants.ofRequest(new URL('http://x/'), req, async (t) => t.live),
    subscribe: async (channel, onMessage, onReady, request) => {
      if (adapter) return notificationHub(adapter).subscribe(channel, onMessage, onReady)
      if (!request)
        throw new KetError({
          code: 'E_NOT_SUPPORTED',
          message: 'this deployment has a database per tenant; subscribe with the request whose tenant it is',
        })
      return tenants.listen(tenants.keyOf(request.url, request.req), channel, onMessage, onReady)
    },
    tenantKeyOf: (url, req) => tenants.keyOf(url, req),
    callUnchecked: async (name, input, url, req, options) => {
      const scope = await scopeOf(url, req)
      const actor = await actorOf(url, req)
      return tenants.ofRequest(
        url,
        req,
        async (t) =>
          (
            await callFn(name, input, {
              adapter: t.adapter,
              manifest: t.live,
              scope,
              actor,
              idempotencyKey: options?.idempotencyKey,
              idempotencyNamespace: options?.idempotencyNamespace,
              idempotencyDigest: options?.idempotencyDigest,
              correlationId: options?.correlationId,
              queueNotify: config.queueNotify,
              timezone: config.defaultTimezone,
              log: callLog(t.key, scope, actor, options?.correlationId),
            })
          ).value,
      )
    },
    callUncheckedForVerifiedCompany: async (name, input, companyId, url, req, options) => {
      const company = companyId.trim()
      if (!company)
        throw new KetError({
          code: 'E_VERIFIED_COMPANY_REQUIRED',
          module: 'server',
          message: 'a verified company is required for company-scoped dispatch',
          hint: 'authenticate the external credential and derive one company before dispatching the function',
        })
      const actor = await actorOf(url, req)
      const verifiedScope: Scope = { company, companies: [company], branch: null, branches: null }
      return tenants.ofRequest(
        url,
        req,
        async (t) =>
          (
            await callFn(name, input, {
              adapter: t.adapter,
              manifest: t.live,
              scope: verifiedScope,
              actor,
              idempotencyKey: options?.idempotencyKey,
              idempotencyNamespace: options?.idempotencyNamespace,
              idempotencyDigest: options?.idempotencyDigest,
              correlationId: options?.correlationId,
              queueNotify: config.queueNotify,
              timezone: config.defaultTimezone,
              log: callLog(t.key, verifiedScope, actor, options?.correlationId),
            })
          ).value,
      )
    },
    call: async (name, input, url, req, options) => {
      // One lease for the whole call: the scope and the allow-list are resolved
      // outside it, so a session lookup never holds a pooled connection.
      const scope = await scopeOf(url, req)
      const allow = await allowFor(url, req)
      const actor = await actorOf(url, req)
      try {
        return await tenants.ofRequest(
          url,
          req,
          async (t) =>
            (
              await callFn(name, input, {
                adapter: t.adapter,
                manifest: t.live,
                scope,
                allow,
                actor,
                idempotencyKey: options?.idempotencyKey,
                idempotencyNamespace: options?.idempotencyNamespace,
                idempotencyDigest: options?.idempotencyDigest,
                correlationId: options?.correlationId,
                queueNotify: config.queueNotify,
                timezone: config.defaultTimezone,
                log: callLog(t.key, scope, actor, options?.correlationId),
              })
            ).value,
        )
      } catch (error) {
        if (
          error instanceof KetError &&
          error.code === 'E_FN_NOT_PERMITTED' &&
          actor &&
          serve.onFunctionDenied
        ) {
          // The lease has ended. Telemetry must never change the original refusal.
          try {
            await serve.onFunctionDenied(ctx, { fn: name, actor, scope }, url, req)
          } catch {
            /* best effort */
          }
        }
        throw error
      }
    },
  }

  // A binding that requires authentication on a deployment that has none would
  // run every call unrestricted: without a login, the allow-list is "everything".
  if (!authenticationEnabled) {
    const required = Object.entries(manifest.routes).find(([, entry]) => entry.binding?.auth === 'required')
    if (required)
      throw new KetError({
        code: 'E_HTTP_BINDING_AUTH_UNAVAILABLE',
        module: required[1].by,
        message: `route "${required[0]}" requires authentication, but this deployment has none`,
        hint: 'configure serve.sessions or serve.resolveIdentity, or declare the binding auth: "public"',
      })
  }

  /**
   * Module-contributed routes and assets.
   *
   * Both are mounted from the immutable deployment manifest.
   */
  const routeHandlers = new Map<string, Route>()
  for (const [path, entry] of Object.entries(manifest.routes)) routeHandlers.set(path, entry.make(ctx))

  const moduleRoutes: Record<string, HttpRouteEntry> = {}
  for (const [path, entry] of Object.entries(manifest.routes)) {
    const handler: Route = async (url, req, params) => {
      // Closed unless the module said otherwise. A browser is sent to the sign-in
      // page carrying where it was going; anything else gets the status, because a
      // redirect to an HTML form is a useless answer to a fetch().
      if (authenticationEnabled && !entry.anonymous) {
        if (!(await sessionRecordOf(url, req))) {
          const wantsHtml = String(req.headers.accept ?? '').includes('text/html')
          return wantsHtml
            ? withHeaders(text('', { status: 303 }), {
                location: `/login?next=${encodeURIComponent(url.pathname + url.search)}`,
              })
            : text('sign in first', { status: 401 })
        }
      }
      return (routeHandlers.get(path) as Route)(url, req, params)
    }
    moduleRoutes[path] = entry.cors === undefined ? handler : { handler, cors: entry.cors }
  }

  /**
   * A module's assets, resolved without exposing module file layout to the deployment.
   */
  const assetMount = {
    prefix: '/_ket/asset/',
    resolve: async (rest: string, _url: URL, _req: IncomingMessage): Promise<string | null> => {
      const slash = rest.indexOf('/')
      if (slash <= 0) return null
      const owner = rest.slice(0, slash)
      // A version segment names the bytes, not a directory — see assets.ts.
      const file = withoutVersion(rest.slice(slash + 1))
      const dir = manifest.assets[owner]
      if (!dir || !file || file.startsWith('..') || isAbsolute(file)) return null
      return join(dir, file)
    },
  }

  /**
   * Every function a request with no session may call — which is not "all of them".
   *
   * `allow: null` means unrestricted, and that is correct for an in-process call:
   * a migration, a test, a script. It was also what an anonymous HTTP request got,
   * and that was a hole wide enough to create a user account through. A stranger
   * is not an unrestricted caller; a stranger is a stranger.
   */
  const anonymousFns = Object.entries(manifest.functions)
    .filter(([, f]) => f.anonymous)
    .map(([k]) => k)

  const allowFor = async (url: URL, req: IncomingMessage): Promise<readonly string[] | null> => {
    // No login exists. In development the header shim is the identity; anywhere
    // else nobody has proven anything, so every caller is a stranger.
    if (!authenticationEnabled) return developmentIdentity ? null : anonymousFns
    const audience = await serve.resolveAudience?.(url, req)
    const customAudience = Boolean(audience && audience !== 'anonymous' && audience !== 'staff')
    const record = await sessionRecordOf(url, req)
    if (!record) {
      return anonymousFns // a stranger, not an administrator
    }
    // A custom bearer audience is fail-closed unless the deployment explicitly
    // maps it to exact functions. This lets Channel routes call their domain
    // functions without turning a POS/customer token into a staff session.
    // Boot refuses authentication without serve.permissions, so this is never absent here.
    const granted = await serve.permissions!(ctx, record.userId, url, req)
    return granted === null ? (customAudience ? [] : null) : [...new Set([...anonymousFns, ...granted])]
  }

  const pages = serve.pages
  const previewPath = pages?.previewPath ?? '/_ket/preview'
  /**
   * A preview is a request at that one path carrying a token, and only when the
   * deployment named something to answer it — otherwise the path is an ordinary
   * miss rather than a preview that silently renders nothing.
   */
  const isPreviewRequest = (url: URL): boolean =>
    !!pages?.previewResolve && url.pathname === previewPath && !!url.searchParams.get('token')
  if (pages && !manifest.functions[pages.resolve]) {
    throw new KetError({
      code: 'E_PAGE_RESOLVER_MISSING',
      module: spec.name,
      message: `deployment "${spec.name}" resolves pages with "${pages.resolve}", which no composed module declares`,
      hint: `add the module that owns "${pages.resolve.split('.')[0]}" to the deployment, or drop serve.pages`,
    })
  }
  if (pages?.previewResolve && !manifest.functions[pages.previewResolve]) {
    throw new KetError({
      code: 'E_PREVIEW_RESOLVER_MISSING',
      module: spec.name,
      message: `deployment "${spec.name}" resolves previews with "${pages.previewResolve}", which no composed module declares`,
      hint: `add the module that owns "${pages.previewResolve.split('.')[0]}", or drop serve.pages.previewResolve`,
    })
  }
  if (pages?.previewPath && !pages.previewPath.startsWith('/_ket/')) {
    throw new KetError({
      code: 'E_PREVIEW_PATH_UNRESERVED',
      module: spec.name,
      message: `deployment "${spec.name}" serves previews at "${pages.previewPath}", which a published page could claim`,
      hint: 'keep the preview path under /_ket/, the namespace no page may be published in',
    })
  }
  if (pages?.menuResolve && !manifest.functions[pages.menuResolve]) {
    throw new KetError({
      code: 'E_MENU_RESOLVER_MISSING',
      module: spec.name,
      message: `deployment "${spec.name}" resolves navigation with "${pages.menuResolve}", which no composed module declares`,
      hint: `add the module that owns "${pages.menuResolve.split('.')[0]}", or drop serve.pages.menuResolve`,
    })
  }
  if (pages?.siteResolve && !manifest.functions[pages.siteResolve]) {
    throw new KetError({
      code: 'E_SITE_RESOLVER_MISSING',
      module: spec.name,
      message: `deployment "${spec.name}" resolves sites with "${pages.siteResolve}", which no composed module declares`,
    })
  }
  for (const selected of availableThemes)
    if (pages?.region && !selected.templates[pages.region]) {
      throw new KetError({
        code: 'E_PAGE_REGION_MISSING',
        module: spec.name,
        message: `deployment "${spec.name}" navigates through region "${pages.region}", which theme "${selected.name}" does not render`,
        hint: `add a "${pages.region}" template, or remove serve.pages.region to keep full navigation`,
      })
    }

  /**
   * What each placement of a section that declares `resolve` needs to be drawn, keyed by
   * placement id. A presenter is a pure function of its scope, so the data a section cannot carry
   * in its settings — a form's fields, say — is looked up here, before it runs. Capped per page:
   * a layout is data, and data must not decide how many calls one request makes.
   */
  const SECTION_RESOLVE_LIMIT = 20
  const resolveSectionData = async (
    layout: unknown,
    siteId: string | null,
    url: URL,
    req: IncomingMessage,
  ): Promise<Record<string, unknown>> => {
    const data: Record<string, unknown> = {}
    const pending: Array<{ id: string; resolve: string; settings: unknown }> = []
    const visit = (nodes: unknown): void => {
      if (!Array.isArray(nodes)) return
      for (const node of nodes as Array<Record<string, unknown>>) {
        if (!node || typeof node !== 'object') continue
        const resolve = manifest.sections[String(node.type)]?.resolve
        if (resolve && typeof node.id === 'string' && pending.length < SECTION_RESOLVE_LIMIT)
          pending.push({ id: node.id, resolve, settings: node.settings ?? {} })
        const slots = node.slots
        if (slots && typeof slots === 'object') for (const children of Object.values(slots)) visit(children)
      }
    }
    visit(layout)
    for (const item of pending)
      data[item.id] = (await ctx.call(item.resolve, { siteId, settings: item.settings }, url, req)) ?? null
    return data
  }

  type ResolvedSite = {
    id?: string
    title?: string
    locale?: string
    theme?: string
    tokens?: unknown
    googleTagManagerId?: string | null
  }
  const siteRecords = new WeakMap<IncomingMessage, Promise<ResolvedSite | null>>()
  const requestHost = (url: URL, req: IncomingMessage): string => {
    const raw = String(req.headers.host ?? url.host).trim()
    try {
      return new URL(`http://${raw}`).hostname.replace(/^\[|\]$/g, '')
    } catch {
      return ''
    }
  }
  const siteOf = (url: URL, req: IncomingMessage): Promise<ResolvedSite | null> => {
    if (!pages?.siteResolve) return Promise.resolve(null)
    let pending = siteRecords.get(req)
    if (!pending) {
      pending = ctx.call(
        pages.siteResolve,
        { host: requestHost(url, req) },
        url,
        req,
      ) as Promise<ResolvedSite | null>
      siteRecords.set(req, pending)
    }
    return pending
  }
  const dynamicThemes = new Map<string, ReturnType<typeof createTheme>>()

  const appRoutes = serve.routes?.(ctx) ?? {}
  for (const path of Object.keys(appRoutes)) {
    if (path.startsWith('/_ket/')) {
      throw new KetError({
        code: 'E_ROUTE_RESERVED',
        module: spec.name,
        message: `deployment "${spec.name}" claims "${path}", which is reserved`,
        hint: '/_ket/ belongs to the framework: health, the agent descriptor, streams and assets',
      })
    }
    const reservation = Object.entries(manifest.routePrefixes).find(([prefix]) => path.startsWith(prefix))
    if (reservation) {
      throw new KetError({
        code: 'E_ROUTE_RESERVED',
        module: spec.name,
        message: `deployment "${spec.name}" claims "${path}", inside the prefix reserved by "${reservation[1]}"`,
        hint: 'reserved API routes must be declared by modules through the published route factory',
      })
    }
    const owner = manifest.routes[path]?.by
    if (owner) {
      throw new KetError({
        code: 'E_ROUTE_CLASH',
        module: spec.name,
        message: `module "${owner}" and deployment "${spec.name}" both serve "${path}"`,
        hint: 'two owners cannot share one path — rename one, or keep the route in its module',
      })
    }
  }

  const serverOptions: ServeOpts = {
    manifest,
    adapter,
    log: logger,
    ...(serve.shutdownGraceMs === undefined ? {} : { shutdownGraceMs: serve.shutdownGraceMs }),
    ...(serve.readiness === undefined ? {} : { readiness: serve.readiness }),
    ...(serve.buildId === undefined ? {} : { buildId: serve.buildId }),
    ...(serve.securityHeaders === undefined ? {} : { securityHeaders: serve.securityHeaders }),
    ...(cascadeLayers ? { cascadeLayers } : {}),
    ...(serve.streamStore ? { streamStore: serve.streamStore } : {}),
    ...(serve.streamTimeoutMs === undefined ? {} : { streamTimeoutMs: serve.streamTimeoutMs }),
    ...(serve.streamPollMs === undefined ? {} : { streamPollMs: serve.streamPollMs }),
    ...(serve.resolveStream
      ? { resolveStream: (id, url, req) => serve.resolveStream!(ctx, id, url, req) }
      : {}),
    ...(serve.maxJsonBodyBytes !== undefined ? { maxJsonBodyBytes: serve.maxJsonBodyBytes } : {}),
    ...(serve.rateLimit ? { rateLimit: (url, req) => serve.rateLimit!(ctx, url, req) } : {}),
    /**
     * The HTTP layer gets a pool whose leases go through the tenant runtime, not
     * the raw one.
     *
     * Handing it the raw pool looked equivalent and was not: /_ket/fn would lease
     * a datastore that had never been migrated, because migration happens the
     * first time the tenant runtime touches it. The first API call to a new tenant
     * failed with "no such table" while a page request to the same tenant worked.
     * One door, so there is one place preparation can be forgotten.
     */
    ...(tenants.pool
      ? {
          pool: {
            ...tenants.pool,
            with: <T>(key: string, fn: (a: Adapter) => Promise<T>) => tenants.with(key, (t) => fn(t.adapter)),
          },
          resolveDatastore: (url: URL, req: IncomingMessage) => tenants.keyOf(url, req),
        }
      : {}),
    /**
     * The page a person gets when the answer is no.
     *
     * A permission failure used to hand a browser the same JSON a client gets:
     * a code, a function key and a hint about a CLI, on a bare page with no way
     * back. That is a fine answer for a program and a dead end for a person, and
     * the person is the one who arrived by clicking something.
     *
     * The markup uses the same `data-ui` hooks the design system already styles,
     * and loads the deployment's own stylesheets, so this is the product's error
     * screen rather than a second visual language living in the framework.
     */
    renderErrorPage: async ({ code, status, url, req }) => {
      const _ = translate(localeOf(url, req))
      const text = (key: string, fallback: string): string => {
        const found = _(key)
        return found && found !== key ? found : fallback
      }
      const kind = code === 'E_FN_NOT_PERMITTED' ? 'forbidden' : status === 404 ? 'missing' : 'failed'
      const copy = {
        forbidden: {
          title: text('backend.error.forbidden.title', 'Bạn không có quyền mở màn hình này'),
          message: text(
            'backend.error.forbidden.message',
            'Tài khoản của bạn không được cấp quyền cho màn hình này. Nếu đây là việc bạn cần làm, hãy đề nghị quản trị viên cấp thêm quyền.',
          ),
        },
        missing: {
          title: text('backend.error.missing.title', 'Không tìm thấy màn hình này'),
          message: text(
            'backend.error.missing.message',
            'Đường dẫn này không còn tồn tại, hoặc chưa bao giờ tồn tại trong bản triển khai đang chạy.',
          ),
        },
        failed: {
          title: text('backend.error.failed.title', 'Màn hình này không mở được'),
          message: text(
            'backend.error.failed.message',
            'Đã có lỗi khi dựng màn hình. Thử lại; nếu vẫn vậy, gửi mã lỗi bên dưới cho người phụ trách hệ thống.',
          ),
        },
      }[kind]
      const back = text('backend.error.back', 'Quay lại trang đầu')
      // Only hooks the design system already declares and styles. The one rule
      // below centres the block on an otherwise empty page, and is inline because
      // an error page has to render even when a stylesheet is what went wrong.
      const head = html`${await styles(req)}<style>
        .ket-error-page {
          display: grid;
          min-block-size: 100dvh;
          place-items: center;
          padding: 2rem;
        }
      </style>`
      const body = html`<main class="ket-error-page">
        <div data-ui="error" role="alert">
          <p data-ui="error-code">${code}</p>
          <p data-ui="error-message">${copy.title}</p>
          <p data-ui="error-hint">${copy.message}</p>
          <p>
            <a data-ui="action" data-variant="primary" data-size="default" href="/admin">
              <span data-ui="action-label">${back}</span>
            </a>
          </p>
        </div>
      </main>`
      // Same shape every other document takes: doctype, then the rendered tree.
      return `<!doctype html>${renderToString(
        ctx.document({ lang: localeOf(url, req), title: copy.title, head, body }),
      )}`
    },
    resolveLocale: localeOf,
    resolveScope: scopeOf,
    resolveAllow: allowFor,
    resolveActor: actorOf,
    resolveIdentityOrigin: async (url, req) => (await requestIdentityOf(url, req))?.origin ?? null,
    functionLog: callLog,
    timezone: config.defaultTimezone,
    errorDetail: config.developmentIdentity,
    onFunctionDenied: serve.onFunctionDenied
      ? (event, url, req) => serve.onFunctionDenied!(ctx, event, url, req)
      : undefined,
    queueNotify: config.queueNotify,
    islandClients: (url: URL, req: IncomingMessage) =>
      tenants.ofRequest(url, req, async (tenant) =>
        Object.fromEntries(
          Object.entries(tenant.live.islands)
            .filter(([, island]) => island.client !== undefined)
            .map(([name, island]) => [name, island.client as { src: string; export: string }]),
        ),
      ),
    islandNames: (url: URL, req: IncomingMessage) =>
      tenants.ofRequest(url, req, async (tenant) => Object.keys(tenant.live.islands)),
    browserBehaviors: (url: URL, req: IncomingMessage) =>
      tenants.ofRequest(url, req, async (tenant) =>
        Object.fromEntries(
          Object.entries(tenant.live.behaviors).map(([name, behavior]) => [
            name,
            {
              ...behavior.client,
              ...(behavior.when === undefined ? {} : { when: behavior.when }),
            },
          ]),
        ),
      ),
    assets: serve.assets ? [assetMount, serve.assets] : [assetMount],
    ...(spec.headless || !fallbackTheme
      ? {}
      : {
          theme: (url: URL, req: IncomingMessage) =>
            tenants.ofRequest(url, req, async (t) => {
              const site = await siteOf(url, req)
              // A multisite app must never serve its fallback site for an unknown
              // Host header. Apart from leaking tenant content, that turns Host
              // header poisoning into generated links and cached HTML.
              if (pages?.siteResolve && !site) return null
              const chosen = site?.theme ?? fallbackTheme.name
              const allowed = availableThemes.find((theme) => theme.name === chosen)
              if (!allowed) return null
              const locale = site?.locale ?? localeOf(url, req)
              const key = `${t.key}::${t.live.order.join(',')}::${allowed.name}::${locale}`
              let runtime = dynamicThemes.get(key)
              if (!runtime) {
                runtime = createTheme(t.live, modules, {
                  translate: translate(locale),
                  theme: allowed.name,
                  ...(cascadeLayers ? { cascadeLayers } : {}),
                })
                dynamicThemes.set(key, runtime)
              }
              return runtime
            }),
        }),
    /**
     * The storefront: a path becomes a page, and a page becomes its sections.
     *
     * The lookup runs through callFn like anything else, so the company filter and
     * the composed manifest applies to a public page exactly as it does to an API
     * call — the front of the site is not a second door with different rules.
     */
    ...(pages
      ? {
          ...(pages.region ? { pageRegion: pages.region } : {}),
          pageRender: pages.render,
          pagePrivate: (url: URL) => isPreviewRequest(url),
          siteTokens: async (url: URL, req: IncomingMessage) => {
            const resolved = await siteOf(url, req)
            const tokens = resolved?.tokens
            return tokens && typeof tokens === 'object' && !Array.isArray(tokens)
              ? (tokens as Record<string, string>)
              : null
          },
          pageScope: async (url: URL, req: IncomingMessage) => {
            const resolvedSite = await siteOf(url, req)
            const site = {
              id: resolvedSite?.id,
              title: resolvedSite?.title ?? pages.siteTitle ?? spec.name,
              theme: resolvedSite?.theme ?? fallbackTheme?.name,
              googleTagManagerId: resolvedSite?.googleTagManagerId ?? null,
            }
            // The theme's layout writes <html lang>, so the locale has to reach it.
            // It was hardcoded there, which made i18n untrue on the first tag of every
            // storefront page.
            const locale = resolvedSite?.locale ?? localeOf(url, req)
            // What a renderer needs to know about the request itself, not the page: whether it is a
            // preview, and whether a staff session came with it. Code a site runs in the browser must
            // never share a page with either.
            const request = {
              preview: isPreviewRequest(url),
              themeInteractive: isPreviewRequest(url) && url.searchParams.get('themeInteractive') === '1',
              staff: (await requestIdentityOf(url, req)) !== null,
              cspNonce: cspNonce(req),
            }
            // A preview reads by token, not by path: the draft has no address
            // on the site yet, which is the whole reason a link is needed.
            const row = (
              isPreviewRequest(url)
                ? await ctx.call(
                    pages.previewResolve as string,
                    { token: url.searchParams.get('token') ?? '' },
                    url,
                    req,
                  )
                : await ctx.call(
                    pages.resolve,
                    { path: url.pathname, ...(resolvedSite?.id ? { siteId: resolvedSite.id } : {}) },
                    url,
                    req,
                  )
            ) as {
              id: string
              title: string
              path?: string
              layout: unknown
              meta?: Record<string, unknown> | null
              type?: string
              fields?: Record<string, unknown> | null
              appearance?: Record<string, unknown> | null
            } | null
            if (!row) {
              const _ = translate(locale)
              return {
                site,
                locale,
                request,
                page: { path: url.pathname, title: pages.notFound ? _(pages.notFound) : 'Not found' },
                sections: [],
                // Answered as a page, but a crawler must not index it as one.
                missing: true,
              }
            }
            // Navigation belongs to the site, not to the page, so it is resolved
            // beside it rather than carried by it. The framework names no
            // module: the deployment says which function answers, the way it
            // already does for the site and the page.
            const menu =
              pages.menuResolve && resolvedSite?.id
                ? ((await ctx.call(pages.menuResolve, { siteId: resolvedSite.id }, url, req)) ?? [])
                : []
            const sections = typeof row.layout === 'string' ? JSON.parse(row.layout) : row.layout
            const sectionData = await resolveSectionData(
              sections,
              resolvedSite?.id ?? (row as { siteId?: string }).siteId ?? null,
              url,
              req,
            )
            return {
              site,
              locale,
              request,
              menu,
              page: { id: row.id, path: row.path ?? url.pathname, title: row.title, type: row.type },
              fields: row.fields ?? {},
              appearance: row.appearance ?? null,
              // Whatever the resolver says describes this page. The framework
              // does not name the fields — a module owns them and decides what
              // is public; this only stops hardcoding the answer to "nothing".
              meta: row.meta ?? {},
              sections,
              sectionData,
            }
          },
        }
      : {}),
    routes: {
      ...moduleRoutes,
      ...appRoutes,
      // Development diagnostics keep the deployment and tenant context.
      ...(config.developmentIdentity
        ? {
            [HEALTH_PATH]: async (url, req) =>
              tenants.ofRequest(url, req, async (t) =>
                json({
                  ok: true,
                  deployment: spec.name,
                  database: t.adapter.name,
                  ...(t.key ? { tenant: t.key } : {}),
                  modules: manifest.order,
                  locales: Object.keys(manifest.messages ?? {}),
                }),
              ),
            [AGENT_PATH]: async (url, req) =>
              tenants.ofRequest(url, req, async (t) => json(agentDescriptor(t.live))),
          }
        : {}),
    },
  }
  const server = await createHttpServer(serverOptions, {
    development: config.developmentIdentity,
    ...(pages?.previewResolve ? { previewPath } : {}),
  })

  const port = await server.listen(config.port, config.host)

  const banner = async () => {
    const at = `http://${config.host}:${port}`
    // A "site" row only means something if a path can become a page; a deployment that
    // declares its own "/" route would otherwise be listed twice, once wrongly.
    const paths = new Map<string, string>()
    if (pages) paths.set('/', 'site')
    for (const p of Object.keys(manifest.routes)) paths.set(p, p.replace(/^\//, ''))
    for (const p of Object.keys(appRoutes)) paths.set(p, p.replace(/^\//, '') || 'site')
    const rows = [
      ...[...paths].map(([p, label]) => [label, at + p]),
      ['health', at + HEALTH_PATH],
      ['liveness', at + LIVENESS_PATH],
      ['readiness', at + READINESS_PATH],
      ...(config.developmentIdentity ? [['agent descriptor', at + AGENT_PATH]] : []),
      ['', ''],
      [
        'database',
        adapter
          ? adapter.name + (config.databaseUrl ? '' : ` (${config.sqliteFile})`)
          : `${(await tenants.keys()).length} tenant(s), one database each`,
      ],
      ['modules', manifest.order.join(', ') || '(none)'],
      ['locales', Object.keys(manifest.messages ?? {}).join(', ') || '(none)'],
      [
        'identity',
        makeSessions
          ? `sessions (${sessions ? sessions.store.name : 'one per tenant'})`
          : authenticationEnabled
            ? 'resolveIdentity'
            : developmentIdentity
              ? byCompany
                ? 'X-Ket-Company header (development)'
                : 'development identity'
              : 'anonymous',
      ],
    ]
    const w = Math.max(...rows.map((r) => (r[0] as string).length))
    const note = makeSessions
      ? (sessions?.ephemeralSecret ?? !configuredSessionSecret)
        ? `\n  KET_SECRET is not set, so a signing key was generated for this process.` +
          `\n  Sessions will not survive a restart and will not work across pods.`
        : ''
      : authenticationEnabled
        ? ''
        : developmentIdentity
          ? byCompany
            ? `\n  Development identity: the company comes from the X-Ket-Company header,` +
              `\n  defaulting to "${config.defaultCompany}". KET_DEV=1 enables this; never set it in production.`
            : `\n  Development identity: every function may be called without signing in.` +
              `\n  KET_DEV=1 enables this; never set it in production.`
          : `\n  No authentication: every caller is anonymous${byCompany ? ` in company "${config.defaultCompany}"` : ''}` +
            `\n  and may call only functions declared anonymous: true.`
    return (
      `\n  ${spec.name} is running\n\n` +
      rows.map(([k, v]) => (k ? `    ${(k as string).padEnd(w)}  ${v as string}` : '')).join('\n') +
      `${note}\n`
    )
  }

  const close = async () => {
    await server.close()
    if (adapter) await adapter.close()
    await tenants.close()
    // Last, and after everything that might still have something to say. A buffered
    // sink that is closed first loses precisely the records describing the shutdown.
    logger.info('shutdown')
    await logSink.flush?.()
    await logSink.close?.()
  }
  return {
    name: spec.name,
    manifest,
    adapter,
    tenants,
    config,
    streams: server.streams,
    logger,
    port,
    banner,
    close,
  }
}

/** bootDeployment, plus the banner and the signal handling a long-running process wants. */
export async function serveDeployment(
  spec: DeploymentSpec,
  o: BootDeploymentOptions = {},
): Promise<BootedDeployment> {
  return serveBootedDeployment(await bootDeployment(spec, o))
}

export async function serveBootedDeployment(booted: BootedDeployment): Promise<BootedDeployment> {
  console.log(await booted.banner())
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      void booted.close().then(() => process.exit(0))
    })
  }
  return booted
}
