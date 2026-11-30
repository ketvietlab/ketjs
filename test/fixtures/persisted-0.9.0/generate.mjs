import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import {
  callFn,
  compose,
  createQueue,
  createSessions,
  createStreams,
  dbSessionStore,
  dbStreamStore,
  defineModule,
  migrateOne,
  sqliteAdapter,
} from '@ketvietlab/ketjs'
import { postgresAdapter } from '@ketvietlab/ketjs-postgres'

const [engine, file] = process.argv.slice(2)
assert.ok(engine === 'sqlite' || engine === 'postgres', 'expected sqlite or postgres')
const url = process.env.KET_TEST_PG
if (engine === 'sqlite') assert.ok(file && !existsSync(file), 'expected a new SQLite file')
else assert.ok(url, 'expected KET_TEST_PG to name an empty scratch database')

const date = new Date('2026-01-01T00:00:00.000Z')
const manifest = compose(
  [
    defineModule({
      name: 'upgrade_fixture',
      models: { Item: { scope: 'shared', fields: { id: 'id', label: 'text' } } },
      functions: {
        save: {
          input: { id: 'id', label: 'text' },
          idempotent: true,
          effects: ['write:upgrade_fixture.Item'],
          async handler(ctx, args) {
            await ctx.db.insert('upgrade_fixture.Item', args)
            return { saved: args.id }
          },
        },
      },
    }),
  ],
  { headless: true, companies: true },
)

const adapter = engine === 'postgres' ? postgresAdapter(url) : sqliteAdapter(file)
await adapter.open()
try {
  assert.deepEqual(Object.keys(await adapter.introspect()), [], 'fixture database must be empty')
  await migrateOne(adapter, manifest, { deployment: 'persisted_upgrade', now: () => date.toISOString() })
  const receipt = await callFn(
    'upgrade_fixture.save',
    { id: 'item-1', label: 'Saved by 0.9.0' },
    { adapter, manifest, idempotencyKey: 'save-item-1' },
  )
  assert.deepEqual(receipt.value, { saved: 'item-1' })

  const now = () => date.getTime()
  const sessions = await createSessions({
    store: dbSessionStore(adapter, { now }),
    secret: 'persisted-upgrade-fixture-key',
    tenant: 'tenant-1',
    now,
  })
  const { cookie, record } = await sessions.start({
    userId: 'user-1',
    company: 'company-1',
    companies: ['company-1', 'company-2'],
    branch: 'branch-1',
    branches: ['branch-1'],
    securityVersion: 2,
  })

  const queue = await createQueue(adapter, { now: () => date, notify: false })
  const jobIds = []
  for (const count of [1, 2]) {
    const job = await queue.enqueue(
      'upgrade_fixture.deliver',
      { item: 'item-1', data: { count, flags: [true, false] } },
      {
        queue: 'default',
        actor: 'user-1',
        scope: { company: 'company-1', companies: ['company-1'], branch: 'branch-1', branches: ['branch-1'] },
        uniqueKey: `delivery-${count}`,
      },
    )
    jobIds.push(job.id)
  }

  const topic = 'upgrade:stream'
  const streams = await createStreams(dbStreamStore(adapter, { now: () => date.toISOString() }))
  const stream = await streams.open(topic)
  stream.write({ token: 'already seen' })
  await stream.flush()
  const { nextSeq: cursor } = await streams.since(topic)
  stream.write({ token: 'resume' })
  stream.write({ token: 'here' })
  await stream.end({ count: 3 })

  console.log(JSON.stringify({ cookie, sessionId: record.id, jobIds, topic, cursor }))
} finally {
  await adapter.close()
}
