---
title: Upgrading KetJS
description: Audit compatibility, physical schemas, queries, and tenant sessions before changing a KetJS version.
group: Project evolution
order: 2
---

Treat a KetJS version change as an application and datastore upgrade. Pin an exact released version or
commit, read the changed contracts, and rehearse the deployment against a recent production copy before
moving the application lock. Include the [persisted format contracts](#persisted-format-contracts) in the rehearsal.

## Current package line

The current coordinated release is `{{VERSION}}`. Use the same exact version for the KetJS packages your
application needs. KetSuite and its design system have their own release process.

KetJS `{{VERSION}}` requires Node.js 24.22.3 or later on 24.x, or 26.13.1 or later.
Update development, CI and production images before upgrading. See [Changes in 1.0](#changes-in-1-0)
for the affected contracts, or [Changes in 0.9.0](#changes-in-0-9-0) for the previous line.

The 0.8.0 release added opt-in Mirror and island stores without changing application data schemas.
Use the dedicated `/mirror` and `/store` entry points. Mirror scope must follow the authenticated user
and tenant context, and its browser listeners belong to an explicit lifetime. Create stores per island
instance and dispose them when the island ends. See [Server state with Mirror](/docs/view-mirror/) and
[Island state with stores](/docs/view-stores/) for the ownership and cancellation contracts.

PDF tables now wrap within measured column widths, so review representative multi-line reports before deployment.

The 0.6.1 patch answers a `/_ket/fn` conflict with HTTP `409` and hydrates text-only elements such as
`<noscript>` and `<textarea>`. Application data schemas are unchanged. Deploy matching server and client
bundles together and read [Changes in 0.6.1](#changes-in-0-6-1).

The 0.6.0 line closes defaults that failed open before 1.0, so most applications need changes. Work
through [Changes in 0.6.0](#changes-in-0-6-0) on a staging copy first.

The 0.5.1 patch fixes hydration namespaces and keyed entry movement without changing public APIs or
application data schemas. Rebuild and deploy matching server and client bundles together. Check SVG
updates, HTML content inside `foreignObject`, and reordered entries whose templates start or end with
dynamic holes. See [Rendering](/docs/rendering/) for the adopted-node contract.

The 0.5.0 line adds an independent [Authentication starter](/docs/auth-starter/) and explicit
companyless sessions. Existing deployments keep the company-required default. No account-model or
credential migration happens automatically: KetSuite retains its own models, permission policy and
stored hashes. Adopt the generated auth module only as an application-owned composition choice.

Session contexts must select a readable company and, when branches are restricted, a readable branch.
Invalid stored contexts are now destroyed, and gateway assertions apply the active session manager's
policy. Reconcile real memberships in your live identity resolver rather than relying on invalid
company/branch combinations. See [Sessions and tenants](/docs/sessions-tenants/).

For the new starter behind TLS termination, preserve and validate the public Host header, enable secure
cookies and configure `KET_AUTH_TRUSTED_PROXIES` with the edge's actual IPs. Forwarded addresses are ignored
by default; an unconfigured proxy shares a peer rate window. Existing deployments keep their own network
and rate policy. Follow the starter's deployment guide before exposing its login routes.

The 0.4.0 line adds nested form contracts, immutable edit sessions, native control binding and
transactional save receipts. Existing `createForm` consumers remain supported; adopting
`createFormSession` is explicit. Follow [Form validation](/docs/form-validation/),
[Forms and edit sessions](/docs/view-forms/) and [Transactional form actions](/docs/form-actions/)
when migrating an editor. Keep domain permissions, ownership and revision checks in the server
handler, and use primitive field selectors to isolate unchanged field views.

The 0.3.0 line introduced typed HTTP function bindings, explicit result cardinality and OpenAPI export.
When publishing an existing function through HTTP, declare its `returns` shape and the route's public
projection. Review [HTTP contracts and OpenAPI](/docs/openapi/) before exposing an endpoint.
[Spec](/spec/) can render the resulting contract without changing the API implementation.

Server-rendered islands must be hydrated by the same ketjs-view version and JSX build that rendered
them, so deploy the server and client bundles of a view upgrade together. Read the remaining
compatibility checks before upgrading an existing datastore.

<span id="current-release-changes"></span>

## Changes in 1.0

Use this checklist when upgrading from 0.9.0 to the 1.0 release candidate.

| Area | What changes | What to do |
| --- | --- | --- |
| [Function effects](/docs/functions/#declared-effects) | An undeclared cross-module `read:` or `write:` effect now fails composition with `E_FN_EFFECT_NOT_DEPENDED`. Plain `ket check` and `ket check --strict` both fail. | Use `depends` for required modules and `optional` for soft integrations. Guard access to optional modules at runtime. |
| [Composition warnings](/docs/cli-config/#compose-and-inspect) | `CompositionWarning` now allows only `E_TOKEN_CONFLICT`. This narrows `Manifest.diagnostics`, `Diagnostics.warnings`, and the argument to `Diagnostics.warn()`. Strict mode fails on these token conflicts between unrelated modules. | Update code that matches other composition warning codes. Use an application-owned diagnostic type or collection for application warnings. |
| [Removed exports](#changes-in-0-6-0) | `registerFunctions`, `registerJobs`, and `_resetIdempotency` have been removed. | Delete their imports and calls. `compose()` binds function and job handlers to the manifest. Use a fresh test datastore for clean idempotency records. |
| [Removed type](/docs/api/#composition-and-application-model) | `TypeParse` is no longer exported from `@ketvietlab/ketjs`. It described the return value of the internal field type parser. | Remove the import. Use the stable `ParsedType` to describe parsed field metadata. |
| [Public API compatibility](/docs/api/#compatibility-policy) | Public exports are stable by default. Mirror, island stores, form actions and edit sessions, and the agent capability descriptors carry `@experimental`. The [API snapshot workflow](https://github.com/ketvietlab/ketjs#contributing) records published entry points, export names and declaration signatures. | Import from supported entry points and check the upgrade notes before changing minor versions if you use experimental APIs. |
| [Persisted formats](#persisted-format-contracts) | The contract records migration metadata, signed sessions, jobs, idempotency records and stream cursors from 0.9.0. The upgrade test exercises datastore reuse on SQLite and PostgreSQL. | Rehearse on a staging copy, keep the session signing secret and tenant binding, and use framework APIs to access these records. |
| [Support policy](/docs/support-policy/) | The stable 1.x line follows SemVer, with a documented migration path and at least one minor release for deprecations. The support matrix covers Node.js 24 and 26, Linux for production, macOS for development, and PostgreSQL 17. The policy also defines when Node.js security fixes can raise the minimum patch version. | Check the runtime matrix and deprecation guidance before upgrading your application and deployment images. |
| [HTTP listener](/docs/deployment/#run-separate-roles) | `ket serve` binds to `127.0.0.1` by default. | Set `HOST=0.0.0.0` in containers or pods that must accept traffic from outside their network namespace. |
| [HTTP headers](/docs/deployment/#http-security-headers) and [CORS](/docs/http/#cross-origin-browser-access) | KetJS denies framing by default, sends HSTS for HTTPS, and applies a nonce-based CSP and `Cache-Control: no-store` to markup with KetJS-managed CSP. CORS is opt-in per route or HTTP binding group. | Add the nonce to application-authored scripts, configure a framing policy where necessary, list trusted TLS proxies if KetJS handles HSTS behind them, and declare the origins allowed on each cross-origin route. |
| [Liveness and readiness](/docs/deployment/#health-and-graceful-shutdown) | `/_ket/health/live` checks whether the process answers HTTP. `/_ket/health/ready` checks boot and readiness and returns 503 when a readiness check fails or shutdown begins. | Point platform probes at the matching endpoint and configure a readiness check if the deployment needs to verify a shared dependency. |
| [Framework diagnostics](/docs/http/#framework-diagnostics) | `/_ket/agent` and `/_ket/manifest` require `KET_DEV=1` and return 404 in production. Production `/_ket/health` returns only `{ "ok": true }`. | Use `ket agent` and `ket manifest` for inspection and switch platform probes to the live and ready endpoints. Remove dependencies on the old production health response fields. |
| [Lifecycle tracing](/docs/logging/#lifecycle-tracing) | Node.js diagnostics channels cover requests, functions, queries and job attempts. Queue schema setup adds nullable `ket_job.traceparent` on SQLite and PostgreSQL and preserves existing rows. Workers restore the stored W3C trace context across attempts. | Review the queue schema change before deploying HTTP and worker roles together. Subscribe to the lifecycle channels if your application collects traces. |
| [Queue and idempotency schema setup](/docs/migrations/#adapter-contract) | SQLite and PostgreSQL reuse completed setup across transactions for the same opened datastore. | Custom adapters can opt in by implementing `databaseIdentity` and `afterCommit` according to the adapter contract. |
| [SMTP transport](/docs/integrations/#smtp-transport) | The core package adds `smtpTransport()` at `@ketvietlab/ketjs/smtp`. | To use SMTP, return this transport from `serve.openTransport`. Existing providers can stay in place. |
| [Scaffolded containers](/docs/deployment/#containerize-a-scaffolded-application) | Both `ket new` starters generate a multi-stage `Dockerfile` and `.dockerignore`. The image runs as a non-root user and checks `/_ket/health/ready`. | Commit the npm lockfile before building and follow the deployment guide for persistent data and worker configuration. |
| [Prerelease publishing](/docs/releasing/#publish) | The release workflow publishes coordinated SemVer prereleases to npm's `next` tag and preserves `latest` for stable releases. | Pin the same exact candidate version across the framework packages you use. |

## Changes in 0.9.0

| Area | What changes | What to do |
| --- | --- | --- |
| Development command | New projects use `ket dev --source` with project-local TypeScript and `tsx`. The artifact watcher remains available through `ket dev`. | Existing projects can opt into source development by updating their dev script. |
| Browser islands | `ket.dev.json` declares entries and browser-only source paths. View Tools builds the affected entries and KetJS remounts changed browser-only islands. | Keep shared rendering sources outside `browserOnly`. Use `ket-view islands` to emit production bundles and deploy them with the server. |
| Runtime startup | The HTTP and worker CLI commands reuse the selected workspace manifest. | Upgrade the server and worker packages together using normal deployment procedures. |

See [Development islands](/ketjs/quick-start/#development-islands) for configuration and build commands.

## Changes in 0.8.2

| Area | What changes | What to do |
| --- | --- | --- |
| Node.js | The range is `^24.22.3 \|\| >=26.13.1`, including projects scaffolded by `ket new` and `create-view`. | Update Node.js in development, CI and production. For existing projects, mirror the range in your own manifest to surface incompatible runtimes. |
| Catalogue translation | Static sites and islands can import `@ketvietlab/ketjs-view/i18n` with their own message catalogues. | Use the subpath for new browser-safe translation code. Existing server code can continue calling `translator(manifest, locale)`. |
| WebSockets | An open connection applies its byte limit separately to each message. | Keep the configured per-message limits and deploy the updated server. |
| OpenAPI | A handwritten route can declare multipart media and a request byte limit in its body contract. | When documenting uploads, regenerate OpenAPI after declaring the media type and limit that the route enforces. |

## Changes in 0.8.1

This patch raises the supported Node.js floor to releases that carry the current Node.js security
fixes. Application code and data schemas are unchanged.

| Area | What changes | What to do |
| --- | --- | --- |
| Node.js | Every package declares `engines.node` `^24.22.1 \|\| >=26.12.1`. Node.js 25, whose support ended on 2026-06-01, is no longer admitted, and neither are 24.x releases before 24.22.1 or 26.x releases before 26.12.1. | Run 24.22.1 or later on 24.x, or 26.12.1 or later, in development, CI and production images. npm warns about an unsupported Node.js version and refuses it with `engine-strict`. |
| New projects | `create-view` writes the same `engines.node` into a new project. | Raise the floor in projects created earlier if they should refuse unpatched runtimes. |

<span id="changes-after-0-6-0"></span>

## Changes in 0.6.1

This patch changes one HTTP status and how text-only elements hydrate. Application data schemas are
unchanged.

| Area | What changes | What to do |
| --- | --- | --- |
| `/_ket/fn` | A `KetError` with code `conflict` or `E_CONFLICT` answers HTTP `409` instead of `400`. The body and the transaction rollback are unchanged; other domain codes still answer `400` unless an HTTP binding maps them. | Treat `409` as a state conflict: keep the editable draft and let the user reload or resolve it. |
| Hydration | SSR writes no markers inside `<noscript>`, and hydration builds the content of `<title>`, `<textarea>`, `<style>`, `<script>` and `<noscript>` instead of walking it. An island with a `<noscript>` notice or a `<textarea>` hole no longer fails hydration and renders again on the client. | Nothing. Deploy the server and client bundles together, as for every view upgrade. |

<span id="changes-in-the-next-release"></span>

## Changes in 0.6.0

Most of these changes turn a default that failed open, or a declaration that composed and then
misbehaved, into a refusal. Upgrade a staging copy first and review the diagnostics printed by `ket check`.

| Area | What changes | What to do |
| --- | --- | --- |
| Company scope | Company scoping is opt-in: a deployment sets `companies: true`, and `compose()` takes the same option. Without it every model is shared and may omit `scope`, a `company` or `company+branch` model fails composition (`E_COMPANIES_DISABLED`), and requests, sessions, sequences, job keys and replay keys carry no company; `KET_COMPANY` and `X-Ket-Company` are ignored. Sessions and gateway identities require a company by default only with `companies: true`. | Add `companies: true` to every deployment and direct `compose()` call that composes a company-scoped model. A deployment with only shared models that counted sequences or job unique keys under the implicit `default` company keeps them by setting `companies: true`. |
| Development identity | Only `KET_DEV=1` takes the company from `X-Ket-Company` and allows every function. Without it, a deployment with no authentication resolves only the `KET_COMPANY` company and serves only anonymous functions. | Set `KET_DEV=1` for local work; `ket dev` and the test harness do. Production gets sessions or a resolver. |
| Signing in | Sessions or `resolveIdentity` without `serve.permissions` refuse to boot (`E_PERMISSIONS_REQUIRED`). Outside `KET_DEV=1`, sessions need `KET_SECRET` or `sessions.secret` (`E_SESSION_SECRET_REQUIRED`) and the cookie is always `Secure`. A changed security version destroys the session. | Write `permissions`, returning `null` where every function is intended. Set a stable secret. |
| `/_ket/fn` | A session call must be same-origin JSON (`E_HTTP_CSRF`, `E_HTTP_CONTENT_TYPE`). A function with an identity `bind` is served only by its binding (`E_FUNCTION_BOUND`). A call returns `{ ok, value, dryRun }`; the write log comes only from `dryRun: true`, which also discards enqueued jobs. Outside `KET_DEV`, error bodies have no hint or source location. | Send `content-type: application/json` from the page origin. Read `value`, not `writes`. |
| Write log | `WriteRecord` gains `op: 'delete'` and `{ op: 'enqueue', job }`, so TypeScript no longer lets code read `model` from any record. | Narrow on `op` first: `write.op === 'enqueue' ? write.job : write.model`. |
| Responses | `text()`, `bytes()` and `streamed()` refuse markup types, including XML, and every response carries `X-Content-Type-Options: nosniff`. | Return HTML with `page()` or `fragment()`, or trusted markup such as an XML sitemap with `raw()`. |
| Function effects | 0.6.0 introduced `optional` and warned when a function named a model outside its own module, its transitive `depends`, and its `optional` modules. Jobs and `enqueue` effects already failed composition. See [Changes in 1.0](#changes-in-1-0) for current enforcement. | Add the module to `depends` or `optional`, or fix the name. |
| Composition checks | Refused: a scoped model declaring `companyId` or `branchId` (`E_SCOPE_FIELD_RESERVED`), a field that is not a plain identifier (`E_FIELD_NAME`), a malformed function name (`E_FUNCTION_NAME`), a menu cycle (`E_MENU_CYCLE`), two deployments with one name (`E_DEPLOYMENT_DUPLICATE`), an unreadable `compatible` range (`E_MODULE_COMPATIBILITY_RANGE`). `compatible` now reads caret and tilde ranges as npm does, so `^1.5.0` no longer accepts `1.2.0`. | Fix the declaration the error names. |
| Theme views | A view cannot expose a sensitive field (`E_VIEW_SENSITIVE_FIELD`) or a model outside `depends` (`E_VIEW_NOT_DEPENDED`). A view over another module's model is widened only by fields its own module contributed to that model. | Remove the field from the view or depend on its module. |
| Data values | `datetime` accepts a `Date` or ISO-8601 text; date-time text without an offset is wall-clock time in `KET_TIMEZONE` (default `UTC`), not the server zone, and a date alone stays UTC midnight. `int` must be decimal digits within the safe-integer range. Direct `ctx.db` writes refuse impossible dates. A comparison operator or sort direction outside the fixed set throws `E_INVALID_OPERATOR` or `E_INVALID_ORDER`. | Set `KET_TIMEZONE` and send ISO instants. Check imports that wrote free-form dates. |
| Rendering | A bound URL attribute with `javascript:`, `vbscript:` or a non-media `data:` URL renders as `unsafe:…`. Binding `srcdoc` or a string inline handler is refused. The KTL `json` filter escapes `<`, `>`, `&`, U+2028 and U+2029. A hole inside `<style>` or `<script>` has no hydration markers. | Bind handlers as functions with `on:click`. Pass trusted CSS or script through `trustedMarkup()`. |
| Company references | A write to a company-scoped model, a dry run included, is refused with `E_CROSS_COMPANY_REFERENCE` when a `ref:` field points at a row of another company. An operation that declares `crossCompany: true` may link companies. | Fix code that links companies by mistake; declare `crossCompany: true` where linking legal entities is intended. |
| Shared datastores | Deployments sharing one database migrate to the union of their recorded schemas instead of dropping each other's tables; a model scoped differently by two deployments is refused (`E_DATASTORE_SCOPE_CLASH`). | Migrate the deployment with the most models first so the union starts complete. |
| Jobs | A job `uniqueKey` is unique per company. The migration creates the new index before dropping the old one. | None; check that no code relied on a key shared across companies. |
| Ordering and digests | Names are compared with the `en` collation, so module order and permission digests no longer depend on `LANG`. Under an unset, `C` or `POSIX` locale nothing changes. | Re-record a permission digest computed under another locale. |
| Labels and categories | A permission bundle or role template needs only an `en` label; other locales are optional. A module without a category is `Other`, a theme `Theme`. | Give a category explicitly if the old default was shown. |
| Tokens | Two unrelated modules giving one token different values are reported as `E_TOKEN_CONFLICT`. | Make one depend on the other, or agree on the value. |
| Upgrade diff | `diffManifests` reports permission widening as `risky`: a function made anonymous, moved to HTTP or agents, given wider effects, and wider bundles or role templates. | Review new risky findings in the upgrade gate. |
| Storage | `namespacedStorage` refuses a namespace containing `/` (`E_STORAGE_NAMESPACE`). | Use one segment per tenant. |
| Shutdown | `close()` ends event streams and drops connections still busy after `serve.shutdownGraceMs` (10 seconds by default). | Set it below the platform's kill timeout. |
| Handlers | Function and job handlers belong to the manifest that composed them. `registerFunctions` and `registerJobs` were deprecated in 0.6.0. | Remove the calls. `compose()` binds the handlers. |
| Signals | A flush runs every scheduled effect even when one throws, then rethrows that error or an `AggregateError`. More than 100 runs in one flush report a signal cycle. | Fix an effect that writes a signal it reads. |
| Manifest and scaffold | `manifest.ket` is the real framework version. `ket new` pins the exact version and installs one `ketjs-view`. `_resetIdempotency` was deprecated in 0.6.0. | Remove calls to `_resetIdempotency`. |

## Preflight

From the application built with the candidate framework:

```bash
# Run from: /path/to/example-app
ket check --workspace dist/ket.workspace.js
ket schema verify --deployment backoffice --workspace dist/ket.workspace.js
ket migrate --deployment backoffice --workspace dist/ket.workspace.js

# Tenant fleets
ket schema verify --deployment erp --all --workspace dist/ket.workspace.js
ket migrate --deployment erp --all --dry-run --workspace dist/ket.workspace.js
```

`schema verify` is read-only and checks the physical catalog as well as `ket_migration`. This matters for
databases migrated by older framework versions: a marker can claim that a field is required even when the
physical column is still nullable. A schema diff alone cannot discover that legacy drift.
For tenant fleets, implement the non-mutating `serve.tenants.exists(key, config)` hook before running the
preflight; verification refuses to call a potentially creating adapter factory without it.

Back up the datastore before DDL. Apply required-column backfills and other manual transitions in an
application-owned transaction, then use `confirmManualMigration()` to verify and record the result. Do not
edit the migration marker directly. The schema planner is deliberately data-independent, so adding a
required column to a table already present in the marker requires this manual path even when that table is
currently empty. Model fields do not carry SQL defaults that could make the transition automatic.

## Persisted format contracts

KetJS 1.0 preserves the existing identifiers and encodings from 0.9.0 and adds nullable job trace
context on SQLite and PostgreSQL.
When a future release changes a persisted format, it must still read the existing data or migrate it
explicitly. Use the supported runtime and migration APIs to work with these records.

| Store | Table and columns | Persisted values |
| --- | --- | --- |
| Applied schema | `ket_migration` with `id`, `schema`, `applied_at` | The single row has `id = 1`. `schema` is JSON text with `version` and `tables` for the whole datastore. |
| Per-deployment schema | `ket_migration_deployment` with `deployment`, `schema`, `applied_at` | Each `deployment` records its own schema in the same JSON format. |
| Session | `ket_session` with `id`, `tenant`, `user_id`, `companies`, `company`, `branch`, `branches`, `security_version`, `revision`, `created_at`, `expires_at` | Company and branch memberships use JSON arrays of string identifiers. `branches` can be null for unrestricted branches. Timestamps are Unix milliseconds. |
| Durable job | `ket_job` with `id`, `job`, `queue`, `args`, `state`, `priority`, `attempt`, `max_attempts`, `scheduled_at`, `attempted_at`, `completed_at`, `worker_id`, `lease_until`, `actor`, `traceparent`, `company_id`, `companies`, `branch`, `branches`, `unique_key`, `errors`, `inserted_at`, `updated_at` | `job` is the qualified job name. `args` is a JSON object and the source of the `payload` alias. `traceparent` is W3C version `00` text or SQL `NULL`. Existing rows and scheduled jobs can have `NULL`. `companies` and `branches` are nullable JSON arrays. `errors` is a JSON array of `{ at, attempt, message }` objects. |
| Idempotency | `ket_idem` with `key`, `fn`, `state`, `result`, `digest`, `created_at` | `key` is `v2:` followed by the SHA-256 hex digest of the canonical request identity, including the qualified function name, key, namespace, actor, and scope. `digest` identifies the request arguments. A `done` row stores the JSON call result for replay. |
| Stream batch | `ket_stream` with `topic`, `seq`, `chunks`, `ended`, `summary`, `created_at` | `(topic, seq)` identifies a batch, `seq` starts at zero, and `chunks` is a JSON array. An end row has `ended = 1` and contains the optional JSON summary. |

The `ket_session` cookie value is `<id>.<signature>`. `id` is a base64url-encoded 32-byte session ID and
`signature` is the base64url-encoded HMAC-SHA256 of that ID with the session signing secret. Keep the
same signing secret and tenant binding for sessions that need to survive an upgrade.

A stream resume position is a topic and an integer next-batch cursor. Save `since().nextSeq` and pass
it as `fromSeq` with the same topic. A returned chunk sequence is the batch sequence plus its zero-based
position divided by 1,000. Resuming after the end still returns the completion status and summary.
See [Resumable streams](/docs/integrations/#resumable-streams).

The framework upgrade test generates a fresh datastore with the npm-published 0.9.0 packages,
then uses the current build to migrate it, read its signed session, replay a stored idempotency
result, drain pending jobs, and resume a stream from its saved cursor.

```bash
# Run from: /path/to/ketjs
npm run test:one -- test/persisted-upgrade.test.ts
```

Set `KET_TEST_PG` to a test PostgreSQL connection with permission to create databases to exercise
both adapters. The test provisions and removes its scratch database.

## Query compatibility

Review queries whose observable result depends on any of these contracts:

- Generated ascending order places nulls last; descending order places nulls first on SQLite and
  PostgreSQL. Audit nullable sorts combined with `LIMIT`, `OFFSET`, or cursor pagination.
- Decimal `avg` requires both a finite `scale` and `rounding: 'half-away-from-zero'`. Use `sum` and `count`
  and divide in the domain when another rounding policy is required.
- Column handles are opaque values from `table()` or `ctx.table()`. Replace hand-built or persisted
  `{ model, name }`/`{ model, name, base }` objects with handles resolved from the current manifest.

Run the same boundary fixtures against SQLite and PostgreSQL when the deployment supports both adapters.
Include nulls, equivalent decimal spellings, values beyond JavaScript's safe integer range, grouping,
aggregates, and pagination boundaries.

## Tenant session compatibility

Shared session stores bind every session to its tenant key. Legacy unbound rows fail closed and users must
sign in again. Keep the session signing secret, cookie policy, anonymous scope, tenant binding, and backing
store identity stable when a pooled tenant adapter is evicted and recreated; KetJS rejects policy drift
rather than silently changing authentication behavior.

`AdapterPool.close()` is terminal and idempotent. Create a new pool after shutdown; queued, concurrent,
or later acquisitions are rejected so no adapter can escape the deployment lifecycle.

## Rollout

1. Verify every physical datastore and review every reported difference.
2. Apply and confirm manual migrations before starting the new application code.
3. Run adapter-specific integration tests and nullable ordering regressions.
4. Start application processes with `KET_MIGRATE=0` when migrations are managed by the deployment step.
5. Monitor authentication failures, schema-verification output, and paginated list boundaries during the
   rollout.
