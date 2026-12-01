---
title: Open questions
description: Features outside the KetJS 1.0 scope, open design questions, and known limitations.
group: Project evolution
order: 4
---

# Open questions

Static asset and island bundling are available through `ketjs-view-tools`. The following gaps and
design questions remain open after the 1.0 release.

<span id="not-built"></span>

## Post-1.0 non-goals

These features are outside the 1.0 scope. The linked plans track deferred work.

- **Installing packaged modules with `ket install`.** Install the npm package and list its modules
  in the deployment by hand. See [D79](/docs/architecture-decisions/#d79-packaged-modules-enter-a-deployment-through-its-source)
  and the [module installation plan](/docs/module-installation-plan/).
- **Generated function client for Mirror.** Applications own function calls from islands. See
  [D83](/docs/architecture-decisions/#d83-a-function-client-for-mirror-generated-from-the-manifest)
  and the [function client proposal](/docs/view-functions-plan/).
- **KTL language server.** Template completion and editor type checking are outside the 1.0 tooling.
- **Image processing.** Storage keeps the bytes it receives. Applications can use jobs for resizing,
  transforms, focal points and document previews.
- **OAuth, social login and two-factor authentication (2FA).** The [authentication starter](/docs/auth-starter/)
  ships local sign-in. Applications choose and integrate their own identity services for these flows.
- **MySQL.** The supported datastore options are SQLite and PostgreSQL. See the
  [support matrix](/docs/support-policy/#supported-runtimes).
- **Edge and serverless runtimes.** The supported production deployment runs HTTP and worker processes
  on Node.js on Linux. See [Deployment](/docs/deployment/).
- **Theme-owned routes.** Themes fill regions. Applications and modules own [HTTP routes](/docs/http/).
  Merchant-editable section ordering in JSON templates is sketched in the agent composition schema.

## Not settled

- **Should a module be able to patch another module's declarations?** A module currently changes another
  through `extend`, `fills` and `omits`, all checked against `depends`.
- **Cross-process stream durability and latency.** Stores already wake local readers and can use adapter notifications. `tail()` retains a recovery poll (5 seconds for a notifying store, 250ms otherwise). A production workload still needs to measure recovery latency and database load; see [Streams](/docs/integrations/).

## Known weak spots in what *is* built
- The KTL parser accepts a small expression grammar with no operator precedence
  beyond comparison and filters. Adding arithmetic later needs a real precedence climb.
