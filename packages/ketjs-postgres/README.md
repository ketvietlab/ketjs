# KetJS PostgreSQL

The PostgreSQL datastore adapter for KetJS.

> KetJS PostgreSQL 0.x is preview software. APIs may change before 1.0.

Install the adapter and its optional peer driver:

```bash
npm install @ketvietlab/ketjs-postgres postgres
```

```ts
import { postgresAdapter } from '@ketvietlab/ketjs-postgres'
```

The core `@ketvietlab/ketjs` package remains independent of database drivers; this package is the explicit
PostgreSQL boundary.

Queue and idempotency schema setup uses a transaction-scoped advisory lock to serialize
first use across replicas. Once the setup commits, subsequent transactions on the same
pool skip the lock and schema introspection.

Documentation and source: [github.com/ketvietlab/ketjs](https://github.com/ketvietlab/ketjs)
