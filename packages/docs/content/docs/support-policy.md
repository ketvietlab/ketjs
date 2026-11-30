---
title: Support policy
description: Understand KetJS 1.x compatibility, deprecations, supported runtimes and vulnerability reporting.
group: Project evolution
order: 9
---

## Versioning from 1.0

KetJS releases its framework packages together. From 1.0, stable public API and behavior contracts
follow [Semantic Versioning 2.0.0](https://semver.org/), with the Node.js security-floor exception
below.

- **Patch releases** fix bugs and security issues while maintaining compatibility.
- **Minor releases** add backward-compatible functionality and may mark public contracts as deprecated.
  Each deprecation is documented with a migration path. It stays usable for at least one minor release
  before removal.
- **Major releases** may remove deprecated contracts and make other breaking changes. The
  [upgrade guide](/docs/upgrading/) records what applications need to change.

The [public API compatibility guide](/docs/api/#compatibility-policy) describes the contracts covered,
including documented behavior and persisted identifiers, and the policy for `@experimental` exports.
During the 0.x preview, minor releases may make breaking changes and patch releases preserve
compatibility. See [Upgrading KetJS](/docs/upgrading/) before changing a pinned version.

## Supported runtimes

| Runtime or platform | Support |
| --- | --- |
| Node.js 24 and 26 | Both majors run the framework suite in the Linux verification gate. See the [installation requirements](/docs/quick-start/#requirements) for the current minimum versions. |
| Linux | Supported for development and production. The verification gate runs the full framework suite on Linux against live PostgreSQL. |
| macOS | Supported for development. The verification gate runs the development CLI and native SQLite smoke tests. |
| Windows | Unsupported. |
| PostgreSQL 17 | Supported by `@ketvietlab/ketjs-postgres` and tested against a live server in the Linux gate. Other PostgreSQL majors are outside the support matrix. |

A minor release may raise the minimum Node.js patch version within a supported major to require a
Node.js security fix. Dropping a supported Node.js major requires a KetJS major release. Check
`engines.node` and the [release notes](/docs/release-notes/) when updating your development, CI, and
production runtimes.

The compatibility gate runs on promotion from `integration` to `develop` and release pull requests
into `master`. See [Publishing packages](/docs/releasing/#verification-gates) for gate details.

## Security fixes and disclosure

See the [repository security policy](https://github.com/ketvietlab/ketjs/security/policy) for supported
release lines, response expectations, and how to report a vulnerability privately on GitHub.
