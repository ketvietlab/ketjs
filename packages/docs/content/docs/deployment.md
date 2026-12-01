---
title: Deployment
description: Build, migrate, release, scale, and operate KetJS HTTP and worker processes safely.
group: Verify and deploy
order: 3
---

A KetJS release is an emitted JavaScript workspace plus the packages, migrations, configuration, and
external services selected by that workspace. The HTTP server and durable worker are separate process roles
over the same composed manifest and datastore.

## Release pipeline

```mermaid
%% File: packages/docs/content/docs/deployment.md
flowchart LR
  source["TypeScript source"] --> build["Emit JavaScript"]
  build --> check["ket check"]
  check --> tests["Headless tests"]
  tests --> plan["Migration dry run"]
  plan --> migrate["Apply migrations"]
  migrate --> http["Start HTTP role"]
  migrate --> worker["Start worker role"]
  http --> verify["Health and smoke checks"]
  worker --> verify
```

Do not execute TypeScript loaders in production. Compile the workspace and every imported module, theme,
route, job, and tenant provider to paths that remain valid in the deployment artifact.

## Build and validate

An application normally provides project-specific scripts around this sequence:

```bash
# Run from: /path/to/example-app
npm ci
npm run build
ket check --workspace dist/ket.workspace.js
ket test dist/test
ket migrate --deployment erp --workspace dist/ket.workspace.js
```

Use `ket snapshot` and `ket diff` when a release process reviews manifest changes. Treat a clean manifest
diff as necessary but not sufficient: schema compatibility is determined against the actual datastore.

## Apply migrations before traffic

For one datastore, `ket migrate` is a source-controlled planning aid: it compares the manifest with
`.ket/schema.<app>.json`, prints SQL, and advances that snapshot. Apply the reviewed plan with an
application-owned deployment script that opens the real adapter and calls `migrateOne()`, or let one
controlled boot migrate before normal replicas start.

For a tenant fleet, the CLI opens each database and owns the apply step:

```bash
# Run from: /path/to/example-app
ket migrate --deployment erp --workspace dist/ket.workspace.js --all --dry-run
ket migrate --deployment erp --workspace dist/ket.workspace.js --all
```

Set `KET_MIGRATE=0` on normal application pods after the release system owns migration order, so that
schema changes happen at one reviewed point in the rollout. On PostgreSQL, replicas that do migrate on boot
at the same time are serialised by a transaction-scoped advisory lock: the first applies the plan, and the
others wait, read the advanced marker and find nothing left to do. Destructive plans require an explicit
`--allow-destructive` decision and should include a restore plan.

## Run separate roles

```bash
# Run from: /path/to/example-app
ket serve --deployment erp --workspace dist/ket.workspace.js
ket worker --deployment erp --workspace dist/ket.workspace.js
```

`ket serve` binds to `127.0.0.1` by default. For a container or pod that needs to accept traffic
from outside its network namespace, set `HOST=0.0.0.0` to listen on all IPv4 interfaces.

Scale HTTP replicas for request load. Scale worker replicas for queue throughput; each replica still follows
the per-queue concurrency declared by `worker.queues`. Database leases make claims durable across crashes.

Keep HTTP and worker deployments on the same release artifact during a schema or job-contract transition.
If a rolling deployment allows old and new code to overlap, make database and payload changes backward
compatible for that interval.

## Containerize a scaffolded application

`ket new` generates a multi-stage `Dockerfile` and `.dockerignore` for both starters. The build
uses an official Node image pinned to the framework's `.nvmrc` version, installs from the lockfile,
and compiles the workspace to ESM. The final image runs as the `node` user with `dist/`,
`package.json`, and production dependencies. Generate and commit the npm lockfile before building.

Build the image and start the HTTP role on a single Docker host with a named volume for SQLite
and local storage.

```bash
# Run from: ./my-app
npm install --package-lock-only
docker build -t my-app:local .
docker volume create my-app-data
docker run -d --name my-app-http -p 127.0.0.1:3000:3000 \
  --mount source=my-app-data,target=/app/.ket my-app:local
```

The default command runs `ket serve` against `dist/ket.workspace.js` with `HOST=0.0.0.0` and
`PORT=3000`. The image health check expects HTTP 200 from `/_ket/health/ready` on
`127.0.0.1:$PORT`. Set `PORT` in the container environment and adjust port publishing if the app
uses a different HTTP port.

For the session starter, export a stable `KET_SECRET` through your secret manager and add
`--env KET_SECRET` before the image name when starting the HTTP role. Once that role is healthy,
create the first account with a one-shot container mounted on the same volume:

```bash
# Run from: ./my-app
docker run --rm -i --mount source=my-app-data,target=/app/.ket \
  my-app:local provision auth.addUser --workspace dist/ket.workspace.js --input -
```

Supply a JSON object with `login` and `password` over standard input. The password must contain
at least 15 characters. Pipe the JSON from your secret manager, or enter it and press Ctrl-D to
end input. The account is then available to the HTTP role for sign-in. See
[Authentication starter](/docs/auth-starter/) for the sign-in flow.

Once the HTTP role is healthy, start the worker from the same image by overriding the command.
The starter declares a `default` queue with concurrency 1. The worker has no HTTP listener, so
disable the image health check for that container.

```bash
# Run from: ./my-app
docker run -d --name my-app-worker --no-healthcheck \
  --mount source=my-app-data,target=/app/.ket \
  my-app:local worker --workspace dist/ket.workspace.js
```

Both roles must use the same datastore. For replicas across hosts, configure a shared external
datastore and storage backend. Inject runtime configuration when creating the containers, including
a stable `KET_SECRET` for the session starter. For bind mounts, give the image's `node` user
write access to `/app/.ket`.

## Required production decisions

Before starting traffic, decide and configure:

- a datastore adapter and connection policy;
- a stable `KET_SECRET` shared by every HTTP replica;
- a separate `KET_WEBHOOK_SECRET` when anonymous callbacks are enabled;
- local or S3-compatible object storage;
- worker queues, concurrency, timeouts, retries, and shutdown grace;
- tenant catalogue and bounded adapter pool for tenant deployments;
- the exact module composition for each deployment;
- logs, metrics, readiness, backups, and disaster recovery.

Do not place durable local SQLite or object-storage files in an ephemeral container layer. Mount persistent
storage or choose external services.

## HTTP security headers

KetJS adds `X-Content-Type-Options: nosniff` and `X-Frame-Options: DENY` to HTTP responses.
HTTPS responses also get `Strict-Transport-Security: max-age=31536000`. If a reverse proxy terminates
TLS, have it replace any client-supplied `X-Forwarded-Proto` with a single value and list its immediate
socket peer IP in `serve.securityHeaders.trustedProxies`. KetJS only accepts `https` from a listed peer.
Alternatively, let the TLS terminator own HSTS and set `hsts: false` in KetJS.

The default Content Security Policy (CSP) on rendered markup restricts resources to the same origin,
blocks plugins and base URLs, prevents framing, and permits same-origin native form submissions.
It allows inline styles and same-origin, `data:` and `blob:` images. Each response carries a fresh
128-bit nonce. KetJS puts that nonce on its island bootstrap so the bootstrap can load its modules.
The server adds `Cache-Control: no-store` to responses using this policy so caches cannot replay nonces.

Use `cspNonce(req)` on trusted script elements authored by an application, including external script
elements. A deployment-authored KTL template can use `request.cspNonce` in its script's `nonce` attribute.
Plain `<script>` elements and inline event handlers are blocked by default. Keep script content and
sources under deployment control, and keep interpolated data escaped as usual. For script-free markup
or moved browser logic, prefer the existing island or behavior entrypoint.

```ts
// File: examples/catalogue/ket.workspace.ts
import { defineDeployment } from '@ketvietlab/ketjs'

export const deployment = defineDeployment({
  name: 'catalogue',
  modules: [],
  headless: true,
  serve: {
    securityHeaders: {
      trustedProxies: ['127.0.0.1'],
      frameOptions: 'SAMEORIGIN',
      contentSecurityPolicy: { 'connect-src': "'self' https://api.example.com" },
    },
  },
})
```

`frameOptions: 'SAMEORIGIN'` sets both same-origin frame controls. Set `frameOptions: false` to omit
`X-Frame-Options` and the default `frame-ancestors`. Supply a specific `frame-ancestors` directive for
approved cross-origin framing. `hsts` takes an HSTS header value or `false`. `contentSecurityPolicy`
merges directive overrides with the defaults and preserves the nonce source on `script-src` and any
configured `script-src-elem`, unless the directive is explicitly `'none'`. Set `contentSecurityPolicy: false`
to let a deployment manage its own policy. The low-level `createKetServer()` accepts the same options.
A markup route can set its own `Content-Security-Policy` response header. KetJS preserves that
policy and the route's cache header. If the policy uses the nonce returned by `cspNonce(req)`, KetJS
puts that nonce on its island bootstrap and applies `Cache-Control: no-store`. A route-level
`frame-ancestors` directive replaces the framework's default frame protection. Any `X-Frame-Options`
set by the route or explicitly configured for the deployment remains in effect.

If a proxy also sets CSP, browsers enforce both policies. Keep the policy and HTML nonce in sync.

Before upgrading to 1.0, check authored scripts, external resources and form destinations, embedded pages,
HTML cache settings, and TLS termination against these defaults. For HTTP clients in a browser, see
[Cross-origin browser access](/docs/http/#cross-origin-browser-access) for per-route CORS opt-in.

## PostgreSQL

Install the optional driver in the deployment package and make adapter ownership explicit:

```ts
// File: src/app.ts
import { defineDeployment } from '@ketvietlab/ketjs'
import { postgresAdapter } from '@ketvietlab/ketjs-postgres'

export const erp = defineDeployment({
  name: 'erp',
  modules: [core],
  headless: true,
  serve: {
    openStore: async (config) => {
      if (!config.databaseUrl) throw new Error('DATABASE_URL is required')
      const adapter = postgresAdapter(config.databaseUrl, { max: 20 })
      await adapter.open()
      return adapter
    },
  },
})
```

Install both `@ketvietlab/ketjs-postgres` and its optional `postgres` peer dependency. The application owns the driver
dependency, opens the adapter in `openStore`, and returns it ready for use; KetJS core owns only the
`Adapter` contract. Graceful shutdown closes the returned adapter.

## S3-compatible storage

Configure `KET_STORAGE=s3` plus endpoint, region, bucket, and credentials. KetJS signs requests directly;
provider networking and credential distribution remain deployment responsibilities. Prefer workload
identity or a secret manager over credentials in an image or repository.

Object storage is namespaced per app or tenant at runtime. Preserve the namespace contract when moving
data between environments.

`KET_STORAGE` defaults to `local`, and KetJS does not refuse it in production. On pods without a
persistent volume, local storage loses every upload when the pod restarts. Set `KET_STORAGE=s3` for
containerised deployments, or mount a durable volume at `KET_STORAGE_DIR` for a single host.

KetJS provides storage, not an upload route. When an application accepts uploads, write the object to
storage before committing the database row that refers to it, and enqueue any follow-up work in that same
transaction; a job reading the object back from storage can then run on any worker pod. If a pod stops
between the two writes, the object has no row, so pair uploads with a sweep that removes unreferenced
objects once they are older than any request could take.

## Health and graceful shutdown

Point your HTTP orchestrator probes at the built-in endpoints:

| Probe | Path | When it returns 200 |
| --- | --- | --- |
| Liveness | `/_ket/health/live` | The process can answer HTTP. |
| Readiness | `/_ket/health/ready` | Composition and boot have finished, the listener is open, and any configured check passes. |

The process opens its listener after boot. Readiness returns 503 once shutdown starts on any
request the listener can still answer. Both endpoints accept `GET` and `HEAD`, send
`Cache-Control: no-store`, and bypass authentication, rate limiting, and tenant resolution. Their
GET bodies contain only `{ "ok": true }` or `{ "ok": false }`. The older `/_ket/health` endpoint
continues to return 200 with `{ "ok": true }` in production. With `KET_DEV=1` it also reports
deployment, datastore, tenant (when applicable), module and locale details.

`/_ket/agent` and `/_ket/manifest` are available only with `KET_DEV=1`; production requests return
the standard unknown-route `404`. Keep `KET_DEV` unset in production.

Readiness can also check a deployment-wide dependency. For example, use the deployment's open
datastore adapter to run a lightweight query:

```ts
// File: src/deployment.ts
serve: {
  readiness: {
    timeoutMs: 500,
    async check({ adapter }) {
      if (!adapter) return false
      await adapter.exec('SELECT 1')
      return true
    },
  },
}
```

`serve.readiness.check` receives the adapter and an `AbortSignal`. In a tenant fleet, `adapter` is
`null`. Check a shared dependency through a deployment-owned client in that case. Return `true`
when ready. A `false` result, a thrown error, or a timeout produces the same 503 response. The
timeout defaults to 1000 ms. KetJS aborts the signal on timeout and shutdown so a supporting
driver can cancel its query. Concurrent probes share a check, and a timed-out check must settle
before KetJS starts another. Keep the probe interval and the cost of the query low enough to
handle repeated health checks during a datastore outage.

On shutdown:

1. stop accepting new HTTP work or job claims;
2. allow in-flight requests and jobs to finish within their grace periods;
3. stop heartbeats and polling;
4. close sessions, storage/provider resources, adapters, and sockets;
5. let expired job leases become retryable if a worker cannot finish.

An HTTP process stops accepting connections, asks WebSocket peers to leave with 1001, ends every open
`/_ket/stream` response (the reader resumes from its cursor on another instance), closes idle keep-alive
connections, and gives requests still running `serve.shutdownGraceMs` (10 seconds by default) before
dropping their connections. Only then are adapters, tenants and the log sink closed.

Configure the platform termination grace period longer than both `serve.shutdownGraceMs` and the
deployment worker's `shutdownGraceMs`, or the process is killed before its records of the shutdown are
written.

## Rollback strategy

Code rollback is safe only while the previous release understands the current schema and durable payloads.
Prefer additive changes in one release, migrate producers and consumers in another, then remove obsolete
fields later. For a destructive migration, restore data or deploy a forward fix; reverting code alone does
not recreate dropped data.

## Production checklist

- The artifact contains emitted ESM and no production TypeScript loader.
- `ket check` and targeted headless tests pass against the artifact.
- Migration output was reviewed against representative data.
- HTTP and worker roles use the same app, manifest, secrets, and datastore.
- Sessions survive pod changes and restarts.
- Tenant pools are bounded and unknown tenants fail closed.
- Queue concurrency matches provider and database limits.
- Persistent storage, backups, log retention, and secret rotation are defined.
- Readiness and shutdown behavior were exercised during a rolling deployment.
