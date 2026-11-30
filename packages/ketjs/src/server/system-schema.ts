import type { Adapter } from '../types.ts'

// Use the same PostgreSQL lock for both system tables so callers can prepare them in either order.
const SYSTEM_SCHEMA_LOCK = 1262835793

export function oncePerDatabase(initialize: (adapter: Adapter) => Promise<void>) {
  const ready = new WeakSet<object>()
  const pending = new WeakMap<object, Promise<void>>()

  return async (adapter: Adapter): Promise<void> => {
    const database = adapter.databaseIdentity ?? adapter
    if (ready.has(database)) return

    // A cold transaction must use its own connection. Waiting for another initializer
    // can deadlock if it needs a connection or a lock held by this transaction.
    const key = adapter.transaction ? adapter : database
    let setup = pending.get(key)
    if (!setup) {
      const prepare = async (tx: Adapter): Promise<void> => {
        if (ready.has(database)) return
        if (tx.name === 'postgres') {
          await tx.all(`SELECT pg_advisory_xact_lock(${SYSTEM_SCHEMA_LOCK})`)
          if (ready.has(database)) return
        }
        await initialize(tx)
      }
      setup = (async () => {
        if (adapter.transaction) {
          await prepare(adapter)
          adapter.afterCommit?.(() => ready.add(database))
        } else {
          await adapter.tx(prepare)
          ready.add(database)
        }
      })()
      pending.set(key, setup)
      setup.catch(() => pending.delete(key))
    }
    await setup
  }
}
