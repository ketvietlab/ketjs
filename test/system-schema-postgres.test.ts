import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { callFn, compose, createIdempotency, createQueue, defineModule, queueFor } from '@ketvietlab/ketjs'
import type { Adapter } from '@ketvietlab/ketjs'
import { postgresAdapter } from '@ketvietlab/ketjs-postgres'
import { adminUrl, live } from './postgres-live.ts'

const manifest = compose(
  [
    defineModule({
      name: 'producer',
      functions: {
        schedule: {
          input: { item: 'id' },
          effects: ['enqueue:producer.run'],
          idempotent: true,
          handler: (ctx, { item }) => ctx.jobs.enqueue('producer.run', { item }),
        },
      },
      jobs: {
        run: { input: { item: 'id' }, idempotent: true, handler: async () => {} },
      },
    }),
  ],
  { headless: true },
)

async function withDatabase(body: (adapter: Adapter, url: string) => Promise<void>): Promise<void> {
  const name = `system_schema_${randomUUID().replaceAll('-', '')}`
  const admin = postgresAdapter(adminUrl.toString())
  const url = new URL(adminUrl)
  url.pathname = `/${name}`
  const adapter = postgresAdapter(url.toString(), { max: 1 })
  await admin.open()
  try {
    await admin.exec(`CREATE DATABASE "${name}"`)
    await adapter.open()
    await body(adapter, url.toString())
  } finally {
    try {
      await adapter.close()
      await admin.exec(`DROP DATABASE IF EXISTS "${name}"`)
    } finally {
      await admin.close()
    }
  }
}

test('PostgreSQL enqueue and idempotency transactions reuse committed schema setup', {
  ...live,
  timeout: 15_000,
}, async () => {
  await withDatabase(async (db) => {
    let advisoryLocks = 0
    let introspections = 0
    const schedule = (tx: Adapter, item: string, queueNotify?: boolean) =>
      callFn(
        'producer.schedule',
        { item },
        {
          adapter: {
            ...tx,
            async all(sql, params) {
              if (sql.includes('pg_advisory_xact_lock')) advisoryLocks++
              return tx.all(sql, params)
            },
            async introspect() {
              introspections++
              return tx.introspect()
            },
          },
          manifest,
          idempotencyKey: item,
          queueNotify,
        },
      )

    // First use is scoped to a single-connection pool. Failed transactions must
    // leave neither the system tables nor a cache entry for their setup behind.
    await assert.rejects(
      db.tx(async (tx) => {
        await schedule(tx, 'rolled-back')
        throw new Error('abort first use')
      }),
      /abort first use/,
    )
    const afterRollback = await db.introspect()
    assert.equal(afterRollback.ket_job, undefined)
    assert.equal(afterRollback.ket_idem, undefined)

    advisoryLocks = 0
    introspections = 0
    await db.tx((tx) => schedule(tx, 'first'))
    assert.equal(advisoryLocks, 2, 'queue and idempotency each take a schema lock on first use')
    assert.equal(introspections, 2, 'queue and idempotency each inspect the schema on first use')

    advisoryLocks = 0
    introspections = 0
    await db.tx((tx) => schedule(tx, 'second'))
    await db.tx((tx) => schedule(tx, 'quiet', false))
    const replay = await db.tx((tx) => schedule(tx, 'second'))
    assert.equal(replay.replayed, true)
    assert.equal(advisoryLocks, 0, 'warm transactions take no schema advisory lock')
    assert.equal(introspections, 0, 'warm transactions issue no information_schema query')
    assert.equal((await db.all('SELECT id FROM ket_job')).length, 3)
    assert.equal((await db.all('SELECT key FROM ket_idem')).length, 3)
  })
})

test('PostgreSQL pools can initialize system schemas concurrently', {
  ...live,
  timeout: 15_000,
}, async () => {
  await withDatabase(async (db, url) => {
    const peer = postgresAdapter(url)
    await peer.open()
    try {
      const [first, second] = await Promise.all([queueFor(db), createQueue(peer)])
      const [firstStore, secondStore] = await Promise.all([createIdempotency(db), createIdempotency(peer)])
      const job = await first.enqueue('producer.run', { item: 'first' })
      assert.equal((await second.get(job.id))?.job, 'producer.run')
      assert.equal(await firstStore.claim('shared', 'producer.schedule'), true)
      assert.equal(await secondStore.claim('shared', 'producer.schedule'), false)
    } finally {
      await peer.close()
    }
  })
})

test('PostgreSQL producers upgrade an existing queue without losing jobs', {
  ...live,
  timeout: 15_000,
}, async () => {
  await withDatabase(async (db, url) => {
    const before = await createQueue(db)
    const { id } = await before.enqueue('producer.run', { item: 'old' })
    await db.exec('ALTER TABLE ket_job DROP COLUMN traceparent')

    const peers = [postgresAdapter(url), postgresAdapter(url)]
    try {
      await Promise.all(peers.map((peer) => peer.open()))
      const [first, second] = await Promise.all(peers.map((peer) => createQueue(peer)))
      assert.equal((await first!.get(id))?.traceparent, null)
      assert.deepEqual((await first!.get(id))?.args, { item: 'old' })
      const next = await second!.enqueue('producer.run', { item: 'new' })
      assert.equal((await first!.get(next.id))?.traceparent, null)
    } finally {
      await Promise.all(peers.map((peer) => peer.close()))
    }
  })
})
