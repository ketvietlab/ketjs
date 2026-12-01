---
title: Storage, transport, and streams
description: Use tenant-namespaced blob storage, bounded uploads, outbound providers, and resumable streams.
group: Runtime services
order: 2
---

KetJS keeps infrastructure behind small contracts. The framework provides local and S3-compatible
storage, a provider-neutral outbound transport, bounded multipart parsing, and resumable streams.

## Storage contract

Storage holds bytes; who may read them is the application's decision. Serve a private object from a
route or function that checks the caller's permission and company before reading it, and keep the
metadata that decision needs in the tenant database. Importers must write blobs through the same tenant
namespace as the application, not directly at the bucket root.

```ts
// File: src/modules/integration/index.ts
type Storage = {
  name: string
  public?: Storage
  publicUrl?: (key: string) => string
  put(
    key: string,
    body: AsyncIterable<Uint8Array>,
    options: { type: string; size?: number },
  ): Promise<Stored>
  get(key: string): Promise<{ body: AsyncIterable<Uint8Array>; meta: Stored } | null>
  head(key: string): Promise<Stored | null>
  remove(key: string): Promise<void>
  list(prefix: string, options?: { after?: string; limit?: number }):
    Promise<{ keys: string[]; next?: string }>
  signedUrl(key: string, options: { expiresIn: number }): Promise<string | null>
}
```

Object bodies are async iterables so large uploads and downloads do not require one in-memory buffer.
Keys must be relative, normalized segments; empty segments, `..`, backslashes, NULs, and internal
metadata suffixes are rejected.

## Local storage

Local disk is the default:

```bash
# Run from: /path/to/example-app
KET_STORAGE=local
KET_STORAGE_DIR=.ket/storage
```

Programmatic construction:

```ts
// File: src/modules/integration/index.ts
import { localStorage } from '@ketvietlab/ketjs'

const storage = localStorage({ dir: '.ket/storage' })
```

Local storage is appropriate for development and single-host deployments with durable shared disk. It
is not replicated across stateless pods.

## S3-compatible storage

Configure S3, MinIO, or a compatible endpoint:

```bash
# Run from: /path/to/example-app
KET_STORAGE=s3
KET_S3_ENDPOINT=https://s3.example.com
KET_S3_REGION=us-east-1
KET_S3_BUCKET=erp-files
KET_S3_KEY=access-key
KET_S3_SECRET=secret-key
KET_S3_PATH_STYLE=0
```

Set `KET_S3_PATH_STYLE=1` for providers such as local MinIO configurations that require path-style
bucket URLs.

The implementation signs requests with SigV4 and supports put, head, streamed get, list, delete, and
presigned get. No cloud SDK is required.

Override `serve.openStorage` to supply another implementation.

## Optional private and public buckets

Single-backend configuration remains supported. To enable a second backend, keep the existing
`KET_S3_*` settings for the **private/default** bucket and add explicit public-bucket settings:

```bash
# Run from: /path/to/example-app
# Configure both serve and worker roles; values below are placeholders.
KET_STORAGE=s3
KET_S3_ENDPOINT=https://s3.example.com
KET_S3_BUCKET=erp-private
KET_S3_KEY=private-access-key
KET_S3_SECRET=private-secret-key

KET_S3_PUBLIC_BUCKET=erp-public
KET_S3_PUBLIC_KEY=publisher-access-key
KET_S3_PUBLIC_SECRET=publisher-secret-key
KET_STORAGE_PUBLIC_URL=https://media.example.com
```

`KET_S3_PUBLIC_ENDPOINT`, `KET_S3_PUBLIC_REGION`, and `KET_S3_PUBLIC_PATH_STYLE` are optional and inherit
the private backend's corresponding settings. Public credentials never fall back to private
credentials. Partial configuration and an identical endpoint/bucket pair fail at storage initialization.
Store real credentials in environment secrets, not source control. Provision distinct buckets and
bucket-scoped credentials separately: KetJS does not create buckets, change ACLs, or configure a CDN.
Operators must also ensure that endpoint aliases or local filesystem symlinks do not map the two
configured backends to the same physical storage.

`KET_STORAGE_PUBLIC_URL` is optional. It is the HTTP(S) base URL mapped to the public bucket root
(optionally beneath a CDN path), not a presigned URL. It must not contain credentials, a query, or a
fragment. Never point it at the private bucket. Without it, the application can proxy public objects
or issue short-lived signed GETs using the second backend; the bucket need not allow anonymous reads.
For direct public delivery, configure read-only public/CDN access separately and disable anonymous
listing, writes, and deletes. Set appropriate content types and `X-Content-Type-Options: nosniff` on
the delivery origin/CDN; application redirect headers do not apply to the response from that origin.
Use an origin that does not receive application authentication cookies.

For local development, use `KET_STORAGE_DIR=.ket/private` and
`KET_STORAGE_PUBLIC_DIR=.ket/public`. The directories must not overlap. This does not create a static
file server; omit `KET_STORAGE_PUBLIC_URL` unless another server exposes that directory. Local storage
must be shared by web and worker processes; unrelated pod filesystems are not a shared backend.

Custom deployments can compose two backends using `withPublicStorage(privateBackend, publicBackend,
{ baseUrl })` in `serve.openStorage`. Alternatively, supply `RuntimeConfig.publicStorage` with a
`kind: 'local'` or `kind: 's3'` configuration. Root calls (`storage.put/get/remove/signedUrl`) always
target the private/default backend. Only explicit `storage.public` calls use the second backend.
Both inherit tenant namespacing and worker effect checks, including public URL generation.

An object written to the public backend is reachable by its URL without any application check, and
deleting its metadata does not revoke a URL already known to a client or cached by a CDN. Copy only what
is meant to be public, and remove the object (and invalidate the CDN) when it stops being so.

## Tenant namespaces

`bootDeployment()` wraps the base storage with `namespacedStorage()`. A route obtains the storage for its
resolved tenant:

```ts
// File: src/modules/integration/index.ts
const storage = await ctx.storageOf(url, request)
await storage.put(`attachments/${attachmentId}`, body, {
  type: contentType,
  size,
})
```

Callers see logical keys; the base backend receives a tenant prefix. Keep attachment metadata in the
tenant database and blob bytes in the storage backend. The prefix is one path segment, so a tenant key
containing `/` is refused with `E_STORAGE_NAMESPACE`: tenant `a` writing `b/x` would otherwise land on
tenant `a/b`'s `x`.

Job storage is additionally wrapped by `storage:read`, `storage:write`, and `storage:remove` effects.

## Bounded multipart uploads

`multipart()` parses parts sequentially and streams each part body:

```ts
// File: src/modules/integration/index.ts
import { multipart } from '@ketvietlab/ketjs'

const contentType = String(request.headers['content-type'] ?? '')

for await (const part of multipart(request, contentType, {
  maxBytes: 25 * 1024 * 1024,
  maxParts: 20,
  maxHeaderBytes: 16 * 1024,
})) {
  if (part.name === 'file' && part.filename) {
    await storage.put(`uploads/${id}`, part.body, {
      type: part.type ?? 'application/octet-stream',
    })
  }
}
```

Consume a part body before requesting the next part. The parser rejects invalid boundaries, oversized
bodies or headers, too many parts, and malformed dispositions. Configure the default application
limit with `KET_UPLOAD_MAX`.

Sanitize and store the original filename as metadata; do not use it directly as a storage key.

## Outbound transport

KetJS defines a provider-neutral delivery contract for email-like messages:

```ts
// File: src/modules/integration/index.ts
type OutboundTransport = {
  name: string
  send(
    message: OutboundMessage,
    options?: { signal?: AbortSignal },
  ): Promise<TransportReceipt>
  close?(): Promise<void>
}
```

The application injects a provider at deployment time:

```ts
// File: src/app.ts
const app = defineDeployment({
  name: 'erp',
  modules: [mail],
  headless: true,
  serve: {
    openTransport: (config) => createCompanyMailTransport(config),
  },
})
```

Without a provider, the runtime uses `unavailableTransport()`: applications still boot, but a job that
attempts to send receives `E_TRANSPORT_UNAVAILABLE`.

Every message needs:

- a stable `idempotencyKey`;
- one `from` address and at least one recipient;
- `subject` and plain `text` body;
- optional HTML, reply-to, CC/BCC, and headers.

`validateOutboundMessage()` rejects header injection, empty recipients, and invalid envelope fields.
Jobs require `transport:send` before the provider call can begin.

### SMTP transport

Import `smtpTransport()` from `@ketvietlab/ketjs/smtp` and return it from `serve.openTransport`.
The subpath ships with the core package and uses Node's network and TLS APIs.

```ts
// File: src/app.ts
import { defineDeployment } from '@ketvietlab/ketjs'
import { smtpTransport } from '@ketvietlab/ketjs/smtp'
import { mail } from './modules/mail/index.js'

export const app = defineDeployment({
  name: 'erp',
  modules: [mail],
  headless: true,
  serve: {
    openTransport: () => {
      const { SMTP_HOST, SMTP_USERNAME, SMTP_PASSWORD } = process.env
      if (!SMTP_HOST || !SMTP_USERNAME || !SMTP_PASSWORD) throw new Error('SMTP configuration is missing')
      return smtpTransport({
        host: SMTP_HOST,
        auth: { username: SMTP_USERNAME, password: SMTP_PASSWORD },
        timeoutMs: 15_000,
      })
    },
  },
})
```

The default `security: 'starttls'` requires a TLS upgrade and uses port 587. Select
`security: 'implicit'` for TLS from the start on port 465. Set `port` when the relay uses a different
port. Certificate verification uses `host` unless you set `servername`. Supply `ca` for a private
certificate authority. `clientName` sets the SMTP EHLO name and defaults to a local IP address literal.

Authentication is optional. When `auth` is set, the transport prefers PLAIN over LOGIN among the
mechanisms the server advertises after TLS starts. Set `auth.mechanism` to `'plain'` or `'login'` to
require a specific mechanism. Transport errors include SMTP reply codes and omit credentials and
server reply text. The send deadline defaults to 30 seconds and includes connection and TLS setup.

SMTP accepts ASCII envelope addresses and supports UTF-8 display names, subjects, and bodies.
Providing `html` sends a `multipart/alternative` message with the required plain text part first.
Blind-copy recipients are included in the envelope. Custom headers must be single-line and cannot
replace transport-owned headers such as `From`, `Bcc`, or `Content-Type`.

A successful send returns the message's `Message-ID`, an acceptance timestamp, and the relay's
accepted and rejected recipients. Relay acceptance confirms submission. The deployment owns retries
and deliverability, and SMTP receipts always report `deduplicated: false`. A lost connection after
submission can leave the outcome unknown, so retry policy must account for possible duplicates.
Inject a different provider behind `openTransport` when the deployment needs provider-specific
delivery guarantees or an API such as Google Workspace.

## Resumable streams

Streams persist ordered batches for clients that disconnect and resume:

```ts
// File: src/modules/integration/index.ts
import { createStreams, dbStreamStore } from '@ketvietlab/ketjs'

const streams = await createStreams(dbStreamStore(adapter))
const writer = await streams.open('generation:42')

writer.write({ token: 'Hello' })
writer.write({ token: ' world' })
await writer.flush()
await writer.end({ tokens: 2 })
```

Read what arrived since a cursor:

```ts
// File: src/modules/integration/index.ts
const result = await streams.since('generation:42', cursor)

for (const chunk of result.chunks) consume(chunk.data)
cursor = result.nextSeq
```

Or follow a live stream:

```ts
// File: src/modules/integration/index.ts
for await (const chunk of streams.tail('generation:42', cursor)) {
  consume(chunk.data)
}
```

Both bounds may be given explicitly. `pollMs` is how long to wait before reading again when nothing
woke the reader; `timeoutMs` is how long one `tail` runs before it gives up, which for the SSE endpoint
is how often a client reconnects:

```ts
// File: src/modules/integration/index.ts
for await (const chunk of streams.tail('generation:42', cursor, {
  pollMs: 30_000,
  timeoutMs: 600_000,
})) {
  consume(chunk.data)
}
```

Writes are buffered by time and count, so one token is not one database transaction. A writer
recovers its sequence once when opened; a resumed reader receives no gap and no duplicate. Call
`sweep()` to remove completed streams after their grace period.

Use `memoryStreamStore()` for one-process ephemeral work and `dbStreamStore(adapter)` when streams must
survive reloads or be visible across processes.

### Whose database a stream belongs to

The one it is about. A stream describes something that lives in a record, and that record lives in
exactly one database, so its log goes there. With one database that is the only one there is; with a
database per tenant it is that tenant's, resolved when the request or the job says which tenant it is
working in.

That is what lets the two halves meet. A job writes from a worker process, and the reader tailing it
is in a web process; they never share memory, but they do share the database.

```ts
// File: src/modules/integration/index.ts
const writer = await ctx.streams.open(`generation:${id}`)
writer.write({ token: 'Hello' })
await writer.end({ tokens: 1 })
```

`ctx.streams` is available to a function and to a job, and opens in the database that call is already
working in. The topic namespace is the caller's, exactly as it is for `resolveStream`: the framework
does not infer it, because the two halves have to agree and only the module knows what they are
agreeing about.

A dry run opens a writer that discards. A rehearsal reports what a command would do; waking every
screen watching the record would be doing it.

Passing `serve.streamStore` explicitly still means one store for the whole deployment — the caller
saying they have answered the ownership question a different way.

### How a reader finds out

`tail` is woken, and reads on a timer only when nothing woke it. Which of the two is doing the work
depends on how far the store can reach.

| | Reader and writer in one process | Writer in another process |
| --- | --- | --- |
| `memoryStreamStore()` | woken by the store's own bus | not reachable — the store is that process |
| `dbStreamStore(postgres)` | woken by the bus | woken by `LISTEN`/`NOTIFY` |
| `dbStreamStore(sqlite)` | woken by the bus | found on the next read |

A store says which case it is in through `notifies`, and `tail` picks its fallback interval from that:
five seconds when it can be told, 250ms when the read is the only way news arrives. Pass `pollMs`
explicitly to override.

The database path uses one channel, `ket_stream`, with the topic as the payload — a PostgreSQL channel
is an identifier and a topic is not, and one `LISTEN` per process is cheaper than one per stream. The
listener connection is opened by the first reader in a process, never by a process that only writes.
Notifications are published on the writing connection, so a write inside a transaction announces itself
at commit and never before. When the driver reconnects its listener, every reader in that process reads
once, because what was announced during the gap is not recoverable.

None of this changes what a reader sees. A missed notification costs latency, not correctness: the
fallback read still finds the chunk, and the cursor still guarantees no gap and no duplicate.

The framework SSE endpoint, `/_ket/stream/:id`, is closed unless the deployment supplies
`resolveStream`. The resolver is both the authorization boundary and the mapping from a public id to the
exact tenant-namespaced topic used by the writer:

```ts
// File: src/server.ts
const server = await createKetServer({
  manifest,
  adapter,
  resolveStream: async (id, url, request) => {
    const identity = await authenticateStream(url, request)
    return identity ? `${identity.tenant}:generation:${id}` : null
  },
})

const writer = await server.streams.open(`${tenant}:generation:${generationId}`)
```

`streamPollMs` and `streamTimeoutMs` set the same two bounds for that endpoint, on `createKetServer`
and on `serve`. The defaults — a 30 second connection, and the interval the store asks for — suit a
stream that has a producer and an end. A deployment watching something that changes rarely wants the
opposite: a long connection so a client is not reconnecting all day, and a long fallback read because
the notification, not the read, is how news arrives.

Returning `null`, or omitting the resolver, returns `404` without reading the stream store. The
high-level deployment API exposes the same seam as `serve.resolveStream` and returns the matching
writers as `BootedDeployment.streams`. The writer and resolver must deliberately share one namespace;
KetJS does not infer it from an actor or from an untrusted header.

This closes HTTP exposure but does not make one deployment-wide stream store durable per tenant. A
database-per-tenant deployment still needs to choose the backing-store ownership model explicitly.

## Infrastructure boundaries

- Keep provider credentials in deployment configuration, not module declarations.
- Namespace every tenant before storage access.
- Stream large bodies and apply explicit byte/part/header limits.
- Put outbound work in durable, idempotent jobs.
- Treat notifications as accelerators, never sources of truth.
- Close custom storage or transport resources from the application lifecycle when their contract
  requires it.
