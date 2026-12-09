---
title: Release notes
description: KetJS {{VERSION}} release notes, 1.0 upgrade changes and earlier package releases.
group: Project evolution
order: 1
---

## Current release

Coordinated package version: **{{VERSION}}**.

KetJS releases five packages together: View, View Tools, Create View, the core framework and the optional PostgreSQL adapter. Keep the framework packages used by an application on the same version.

KetSuite, its design system, Flow and website clients are maintained and released from the KetSuite source. They are consumers of the framework rather than packages built in this repository.

Use [npm](https://www.npmjs.com/package/@ketvietlab/ketjs) and the [{{VERSION}} GitHub release](https://github.com/ketvietlab/ketjs/releases/tag/v{{VERSION}}) for the coordinated packages and release status.

## What {{VERSION}} changes

This release candidate coordinates all five KetJS packages. Pin every KetJS package you use to the same exact candidate version. The stable npm tag stays at the latest stable release. See [Changes in 1.0](/docs/upgrading/#changes-in-1-0) for the migration checklist.

- **Composition and public API.** Undeclared cross-module read and write effects fail composition. Declare required modules in `depends` and soft integrations in `optional`. Composition warnings now cover only token conflicts. Remove `registerFunctions`, `registerJobs` and `_resetIdempotency`, and use `ParsedType` in place of `TypeParse`. Check the public API documentation for exports marked experimental.
- **Deployment and HTTP.** `ket serve` binds to loopback by default. Containers that accept external traffic must set `HOST=0.0.0.0`. Review framing, HSTS, CSP nonces, cache behavior and opt-in CORS. Switch platform probes to `/_ket/health/live` or `/_ket/health/ready`, and use CLI commands for workspace diagnostics in production.
- **Datastores and observability.** Rehearse the persisted-format upgrade in staging. Preserve session signing secrets and tenant bindings. Review the nullable queue `traceparent` column before deploying HTTP and worker roles together. KetJS also reuses committed queue and idempotency schema setup on SQLite and PostgreSQL.
- **Integrations and new projects.** SMTP is available from `@ketvietlab/ketjs/smtp`. Both `ket new` starters include a non-root container image with a readiness check.
- **View entry point.** `defineStore`, `createMirror` and their public types are exported from the root `@ketvietlab/ketjs-view` entry point. The `@ketvietlab/ketjs-view/store` and `@ketvietlab/ketjs-view/mirror` subpaths remain supported.
- **Support.** The stable 1.x policy covers SemVer, deprecation windows and the Node.js 24/26 and PostgreSQL 17 support matrix. See the [support policy](/docs/support-policy/) before changing runtime images.

## 1.0 behavior changes

See [Changes in 1.0](/docs/upgrading/#changes-in-1-0) for the release candidate's compatibility
changes, new deployment defaults and datastore upgrade steps.

- **HTTP diagnostics are development-only.** In production, `/_ket/agent` and `/_ket/manifest` return 404, and `/_ket/health` returns only `{ "ok": true }`. Use `ket agent` and `ket manifest` to inspect the workspace and use `/_ket/health/live` and `/_ket/health/ready` for platform probes. See [Framework diagnostics](/docs/http/#framework-diagnostics).

<span id="what-0-9-0-adds"></span>

## Previous release 0.9.0

- **Source development from KetJS.** The generated `npm run dev` runs `ket dev --source`, checks TypeScript incrementally, and keeps the running server on a failed check or island build. A cold island build error still permits the server to render HTML. See [Development islands](/ketjs/quick-start/#development-islands). ([#717](https://github.com/ketvietlab/ketjs/pull/717), [#720](https://github.com/ketvietlab/ketjs/pull/720))
- **Selective island builds.** View Tools reads `ket.dev.json` and keeps a separate dependency graph per island. An edit rebuilds the affected entries. Browser-only edits remount affected islands in place; server and shared-source edits restart the runtime. `ket-view islands` writes the production bundles. ([#717](https://github.com/ketvietlab/ketjs/pull/717))
- **Runtime startup.** `ket serve` and `ket worker` reuse the composed deployment manifest from workspace validation. ([#716](https://github.com/ketvietlab/ketjs/pull/716))

<span id="current-release-0-8-2"></span>
<span id="what-0-8-2-fixes"></span>

## Previous release: 0.8.2

- **Catalogue translation for static sites and islands.** Import `translator`, `missingMessages` and the pseudo-locale from `@ketvietlab/ketjs-view/i18n`. It uses message catalogues directly and keeps the manifest-based server API available. See [Menus and localization](/docs/menus-i18n/#catalogues-for-static-sites). ([#709](https://github.com/ketvietlab/ketjs/pull/709))
- **WebSocket message limits.** `maxMessageBytes` is enforced per message, including its fragments. Receiving one complete message resets the byte budget for the next. ([#708](https://github.com/ketvietlab/ketjs/pull/708))
- **OpenAPI multipart contracts.** A handwritten route can declare `bodyMediaType: 'multipart/form-data'` and `maxBodyBytes` with its body schema. The generated OpenAPI document records the media type and size limit for clients and documentation. See [Streaming request contracts](/docs/openapi/#streaming-request-contracts). ([#707](https://github.com/ketvietlab/ketjs/pull/707))
- **Node.js security floor.** Run Node.js 24.22.3 or later on 24.x, or 26.13.1 or later. Both project scaffolds declare this range and the repository pins 26.13.1. ([#711](https://github.com/ketvietlab/ketjs/pull/711))

<span id="current-release-0-8-1"></span>
<span id="what-0-8-1-fixes"></span>

## Previous release: 0.8.1

- **Node.js security floor.** The release required Node.js 24.22.1 or later on 24.x, or 26.12.1 or later. `create-view` added the same requirement to newly scaffolded sites.
- **Security floor verification.** The daily workflow began comparing the pinned Node.js version and package engine ranges with Node.js security releases and the support schedule.

<span id="current-release-0-8-0"></span>
<span id="what-0-8-0-adds"></span>

## Previous release: 0.8.0

- **Mirror server state.** `@ketvietlab/ketjs-view/mirror` provides keyed reads, shared requests, parsing, invalidation, optimistic writes and rollback. Scope changes isolate cached answers and queued writes; consumers own transport and explicitly start browser wiring. See [Server state with Mirror](/docs/view-mirror/).
- **Island stores.** `@ketvietlab/ketjs-view/store` groups read-only state, derived values, batched actions and cancellable tasks for one island instance. Connections start after mount and owned resources are disposed with the store. See [Island state with stores](/docs/view-stores/).
- **Strict composition checks.** `ket check --strict` fails on contract warnings as well as errors, allowing applications to enforce the upcoming contract boundaries before 1.0. Plain `ket check` keeps its existing warning behavior. See [CLI and configuration](/docs/cli-config/).
- **PDF table wrapping.** Table cells wrap within measured column bounds, and row height accommodates the wrapped content. See [Reports](/docs/reports/).
- **Release verification.** Historical audits survive metadata-only Git rewrites through verifiable original commit objects. Current release evidence still requires the exact source and executable docs/lab checks. The release workflow rebuilds the documentation site after npm publication. See [Publishing packages](/docs/releasing/).

Mirror and stores are opt-in additions. This release changes no application data schema; deploy matching server and client bundles together and review [Upgrading KetJS](/docs/upgrading/). The documented `ket install` and architecture-lint designs remain plans, not shipped CLI commands.

Use [npm](https://www.npmjs.com/package/@ketvietlab/ketjs) and the [0.8.0 GitHub release](https://github.com/ketvietlab/ketjs/releases/tag/v0.8.0) for the coordinated packages and release status.

<span id="current-release-0-6-2"></span>
<span id="what-0-6-2-fixes"></span>

## Previous release: 0.6.2

- **Return anchors survive fragment navigation.** Fetch drops the fragment from a response URL, so a fragment navigation to a link such as a native Back link with `#row=…` lost the row it should return to. The runtime keeps the requested anchor when the response names the same origin, path and query and was not redirected, and uses that complete URL for history, anchor focus and `ket:navigation-complete`. A redirected or changed destination keeps its own URL and never inherits the anchor. See [Fragment navigation and persistent islands](/docs/rendering/#fragment-navigation-and-persistent-islands).

This patch changes no public API or application data schema, and applications need no change. Deploy matching server and client bundles together.

<span id="current-release-0-6-1"></span>
<span id="what-0-6-1-fixes"></span>

## Previous release: 0.6.1

- **Conflict status.** A `/_ket/fn` call whose handler throws `KetError` with code `conflict` or `E_CONFLICT` answers HTTP `409` instead of `400`. The body and the transaction rollback are unchanged, and other domain codes still answer `400`. See [the generic transport](/docs/functions/#the-generic-transport).
- **Text-only elements hydrate.** SSR writes no hydration markers inside `<noscript>`, and hydration builds the content of `<title>`, `<textarea>`, `<style>`, `<script>` and `<noscript>` instead of walking it. An island with a `<noscript>` notice no longer fails hydration and renders again, and a hole in a `<textarea>` keeps updating. See [Server rendering](/docs/rendering/#server-rendering).
- **Working playground.** The [playground](/playground/) preview runs `onSubmit` handlers again and still cannot send a form anywhere.

This patch keeps application data schemas unchanged. Deploy matching server and client bundles together, and check clients that expect `400` for a conflict; see [Changes in 0.6.1](/docs/upgrading/#changes-in-0-6-1).

<span id="current-release-0-6-0"></span>
<span id="what-0-6-0-changes"></span>

## Previous release: 0.6.0

The 0.6.0 release closes defaults that failed open before 1.0, so most applications need changes. Work through [Changes in 0.6.0](/docs/upgrading/#changes-in-0-6-0) on a staging copy first and read every `contract_warning` that `ket check` prints.

- **Company scope is opt-in.** A deployment sets `companies: true` to scope rows by company. Without it, models need no `scope`, and requests, sessions and jobs carry no company. See [Models and scopes](/docs/models/#company-scope-is-opt-in).
- **Fail-closed identity.** Signing users in requires `serve.permissions`. The development identity needs `KET_DEV=1`. Outside development, sessions need a stable secret and the cookie is always `Secure`. A `/_ket/fn` call with a session must be same-origin JSON.
- **Explicit previews.** A real call returns `{ ok, value, dryRun }`. Dry runs are opt-in per function and discard the jobs they enqueue.
- **Stricter contracts.** Effects are held to the transitive `depends` and the new `optional` key. Views cannot expose sensitive fields. Names and `compatible` ranges are validated. A company's row cannot reference another company's row (`E_CROSS_COMPANY_REFERENCE`).
- **Safer values and rendering.** `datetime` accepts ISO-8601, read in `KET_TIMEZONE` when it has no offset, and `int` must be a safe integer. A bound scripting URL renders as `unsafe:`. `text()`, `bytes()` and `streamed()` refuse markup types.
- **Operations.** Migrations take a PostgreSQL advisory lock. Deployments sharing a datastore migrate to the union of their schemas. Schema verification finds PostgreSQL indexes whose names exceed 63 bytes. HTTP shutdown is bounded by `serve.shutdownGraceMs`.

<span id="current-release-0-5-1"></span>
<span id="what-0-5-1-fixes"></span>

## Previous release: 0.5.1

- **Hydrated SVG updates.** Dynamic holes retain their SVG namespace, including nested templates and keyed entries. Content inside `foreignObject` uses the HTML namespace, and its mixed-case tag no longer causes a hydration mismatch. See [Rendering](/docs/rendering/).
- **Reliable keyed moves.** Both hydrated and client-rendered entries move the current content of top-level holes with their anchors. Reordering no longer restores removed server content or leaves current content behind.
- **Minimal first reorder.** Adopted list entries retain their actual positions, so the first reconciliation moves only entries whose position changed.

This patch keeps public APIs and application data schemas unchanged. Deploy matching server and client bundles together; see [Upgrading KetJS](/docs/upgrading/).

<span id="current-release-0-5-0"></span>
<span id="what-0-5-0-adds"></span>

## Previous release: 0.5.0

- **Independent session-auth starter.** `ket new NAME --auth=session` generates application-owned User, Role, Grant and Assignment models, hidden/stdin provisioning, native login/logout/me routes and owner-filtered sample operations. There is no KetSuite dependency or default password. Bare `--auth` preserves the project name and directory options. See [Authentication starter](/docs/auth-starter/).
- **Explicit companyless identities.** `sessions.requireCompany: false` separates authentication from company scope. The default remains company-required; the opt-in does not grant access to company data. Cookie issuance, reads, updates and gateway assertions share company/branch membership validation. See [Sessions and tenants](/docs/sessions-tenants/).
- **Credential and proxy contracts.** The starter preserves UTF-8 credentials across stdin chunks, uses bounded scrypt verification, shares origin host/port checks through TLS termination and supports explicit trusted proxy IPs for per-client login limits. Grants use one combined query, and initial authenticated reads avoid unnecessary session-context revision updates. Existing KetSuite credential helpers and account models remain unchanged.
- **Executable release evidence.** One root `VERSION` drives package, scaffold, docs and learning-lab mirrors. `CHANGE_LOG` records the version commit, reason and verified docs/lab/download evidence; CI rejects missing or stale evidence. See [Publishing packages](/docs/releasing/).

<span id="current-release-0-4-0"></span>
<span id="what-0-4-0-adds"></span>

## Previous release: 0.4.0

- **Shared nested form contracts.** Declare objects, arrays and records, explicit null/empty handling, bounded collections and stable keyed issue paths. The same browser-safe validation contract runs on the client and server. See [Form validation](/docs/form-validation/).
- **Edit sessions and native binding.** `createFormSession` retains immutable drafts and baselines, tracks revision and dirty state, prevents concurrent submits and preserves the intent for an unknown-outcome retry. `attachForm` binds native controls and accessible errors. Existing `createForm` consumers remain supported. See [Forms and edit sessions](/docs/view-forms/).
- **Atomic form actions.** `defineFormAction` commits domain writes and the accepted receipt together. Refusals roll back, declared public projections filter outcomes, and notifications publish after commit. Permissions, ownership and revision checks remain in domain handlers. See [Transactional form actions](/docs/form-actions/).
- **Measured adapter performance.** The adapter indexes controls, groups issues once, avoids unchanged DOM assignments and caches baseline validation. In the recorded 500-field synthetic workload, one invalid edit fell from a 64.05 ms median to 2.35 ms. Full draft validation still scales with form size; these are dispatch-to-DOM-settlement measurements, not paint or INP. See [Benchmarks](/docs/benchmarks/) for the pinned RHF/Formik comparison and limitations.

<span id="current-release-0-3-0"></span>
<span id="what-0-3-0-adds"></span>

## Previous release: 0.3.0

- **HTTP function bindings.** Publish server functions as ordinary HTTP operations using `httpRoutes()`, with input mapping and explicit public output projections. Validation, permissions and idempotency remain in `ctx.call`. See [HTTP contracts and OpenAPI](/docs/openapi/).
- **Declared result cardinality.** Function contracts describe one result, many results or no result, so the runtime and generated response schemas agree.
- **OpenAPI export.** Export the composed deployment with `httpOpenApiDocument()` or `ket openapi`. See [CLI and configuration](/docs/cli-config/).
- **Spec in new projects.** `ket new` scaffolds `npm run openapi` and `npm run api:docs`, using the separately released `@ketvietlab/ketspec@0.1.41`. See [Spec](/spec/) for the static reference and try-it console.

The 0.3.0 history is recorded in its [GitHub release](https://github.com/ketvietlab/ketjs/releases/tag/v0.3.0).

## Previous release: 0.2.0

- **Faster server rendering.** The JSX runtime caches element shapes, and the server writer compiles each template once. See [Benchmarks](/docs/benchmarks/).
- **Opt-in JSX compiler.** `defineConfig({ compileJsx: true })` compiles static JSX subtrees into `html` templates for pages and islands together. See [Compile JSX](/ketjs/view-static-sites/#compile-jsx).
- **Island-local hydration recovery.** A hydration mismatch now re-renders only its island on the client, and the islands after it still hydrate. `ket-view dev` keeps mismatches loud. See [Rendering](/docs/rendering/).
- **View Tools and starter.** `definePages()` collections, Open Graph `property` metadata, safely serialized JSON-LD, external head scripts and TSX starter files.

Server markup must be hydrated by the same ketjs-view version and the same JSX build that rendered it, so deploy server and client together.

<span id="preview-stability"></span>

## Release candidate stability

The 1.0 release candidate is a prerelease for verifying application and deployment compatibility.
Pin the same exact candidate version across the framework packages you use. Review the
[upgrade guide](/docs/upgrading/) and rehearse application and datastore changes in staging.
See the [support policy](/docs/support-policy/) for the compatibility commitments of stable 1.x releases.

## Track changes

Published tags and release descriptions are on [GitHub Releases](https://github.com/ketvietlab/ketjs/releases). Guides state the minimum framework version needed for new contracts; future source-only contracts are labelled separately.

Start a new application with [Installation](/docs/quick-start/). Release maintainers should use [Publishing packages](/docs/releasing/).
