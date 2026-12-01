# KetJS PostgreSQL

The PostgreSQL datastore adapter for KetJS.

> **KetJS PostgreSQL 1.0 release candidate.** Use the same exact candidate version as the core
> package and rehearse the [datastore upgrade](../docs/content/docs/upgrading.md#persisted-format-contracts)
> on a staging copy.

Install the adapter and its optional peer driver:

```bash
# Run from: /path/to/app
npm install @ketvietlab/ketjs-postgres postgres
```

```ts
// File: src/database.ts
import { postgresAdapter } from '@ketvietlab/ketjs-postgres'
```

The core `@ketvietlab/ketjs` package remains independent of database drivers; this package is the explicit
PostgreSQL boundary.

PostgreSQL 17 is supported and tested against a live server in the framework verification gate. See the
[support policy](https://ketjs.dev/docs/support-policy/) for the runtime and platform matrix.

Queue and idempotency schema setup uses a transaction-scoped advisory lock to serialize
first use across replicas. Once the setup commits, subsequent transactions on the same
pool skip the lock and schema introspection.

Documentation and source: [github.com/ketvietlab/ketjs](https://github.com/ketvietlab/ketjs)
