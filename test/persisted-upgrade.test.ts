import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { promisify } from 'node:util'
import {
  bootWorker,
  callFn,
  compose,
  createQueue,
  createSessions,
  createStreams,
  dbSessionStore,
  dbStreamStore,
  defineDeployment,
  defineModule,
  migrateOne,
  sqliteAdapter,
  verifyPhysicalSchema,
} from '@ketvietlab/ketjs'
import type { Adapter, JobContext } from '@ketvietlab/ketjs'
import { postgresAdapter } from '@ketvietlab/ketjs-postgres'
import { adminUrl, live } from './postgres-live.ts'

const run = promisify(execFile)
const baseline = resolve('test/fixtures/persisted-0.9.0')
const clock = new Date('2026-01-01T00:00:00.000Z')
const deployment = 'persisted_upgrade'
const systemTables = [
  'ket_migration',
  'ket_migration_deployment',
  'ket_session',
  'ket_job',
  'ket_idem',
  'ket_stream',
]

let fixture: string
before(async () => {
  // A directory outside the workspace prevents the generator from resolving the
  // candidate build. npm ci checks the published tarballs against the frozen lock.
  fixture = await mkdtemp(join(tmpdir(), 'ketjs-persisted-090-'))
  await Promise.all(
    ['generate.mjs', 'package.json', 'package-lock.json'].map((file) =>
      copyFile(join(baseline, file), join(fixture, file)),
    ),
  )
  await run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'], {
    cwd: fixture,
    timeout: 60_000,
  })
})
after(async () => {
  if (fixture) await rm(fixture, { recursive: true, force: true })
})

type FixtureState = { cookie: string; sessionId: string; jobIds: string[]; topic: string; cursor: number }

async function upgrade(engine: 'sqlite' | 'postgres', database: string, connect: () => Adapter) {
  const { stdout } = await run(
    process.execPath,
    [join(fixture, 'generate.mjs'), engine, ...(engine === 'sqlite' ? [database] : [])],
    { env: { ...process.env, KET_TEST_PG: engine === 'postgres' ? database : undefined }, timeout: 30_000 },
  )
  const state = JSON.parse(stdout) as FixtureState

  const delivered: Array<{
    args: Record<string, unknown>
    actor: unknown
    company: unknown
    branch: unknown
  }> = []
  const module = defineModule({
    name: 'upgrade_fixture',
    models: { Item: { scope: 'shared', fields: { id: 'id', label: 'text', note: 'text?' } } },
    functions: {
      save: {
        input: { id: 'id', label: 'text' },
        idempotent: true,
        effects: ['write:upgrade_fixture.Item'],
        handler() {
          assert.fail('the upgraded runtime must replay the existing receipt')
        },
      },
    },
    jobs: {
      deliver: {
        input: { item: 'id', data: 'json' },
        idempotent: true,
        async handler(ctx: JobContext, args) {
          delivered.push({ args, actor: ctx.actor, company: ctx.scope.company, branch: ctx.scope.branch })
        },
      },
    },
  })
  const manifest = compose([module], { headless: true, companies: true })
  const openStore = async () => {
    const adapter = connect()
    await adapter.open()
    return adapter
  }

  const adapter = await openStore()
  try {
    const oldTables = await adapter.introspect()
    assert.ok((await migrateOne(adapter, manifest, { deployment })).some((op) => op.op === 'ADD_COLUMN'))
    assert.ok((await verifyPhysicalSchema(adapter, manifest, { deployment })).ok)
    assert.deepEqual(await migrateOne(adapter, manifest, { deployment }), [])
    const [item] = await adapter.all('SELECT id, label, note FROM "upgrade_fixture_item"')
    assert.deepEqual({ ...item }, { id: 'item-1', label: 'Saved by 0.9.0', note: null })
    const currentTables = await adapter.introspect()
    for (const table of systemTables) {
      assert.ok(oldTables[table], `0.9.0 wrote ${table}`)
      for (const column of Object.keys(oldTables[table])) {
        assert.ok(Object.hasOwn(currentTables[table] ?? {}, column), `${table}.${column} survives upgrade`)
      }
    }

    const now = () => clock.getTime()
    const sessions = await createSessions({
      store: dbSessionStore(adapter, { now }),
      secret: 'persisted-upgrade-fixture-key',
      tenant: 'tenant-1',
      now,
    })
    assert.match(state.cookie, /^ket_session=[\w-]{43}\.[\w-]{43};/)
    const request = { headers: { cookie: state.cookie.split(';', 1)[0] } } as IncomingMessage
    const session = await sessions.of(request)
    assert.ok(session)
    assert.deepEqual(session, await sessions.store.read(state.sessionId))
    assert.equal(session.id, state.sessionId)
    assert.equal(session.tenant, 'tenant-1')
    assert.equal(session.userId, 'user-1')
    assert.equal(session.company, 'company-1')
    assert.deepEqual(session.companies, ['company-1', 'company-2'])
    assert.equal(session.branch, 'branch-1')
    assert.deepEqual(session.branches, ['branch-1'])
    assert.equal(session.securityVersion, 2)

    const replay = await callFn(
      'upgrade_fixture.save',
      { id: 'item-1', label: 'Saved by 0.9.0' },
      { adapter, manifest, idempotencyKey: 'save-item-1' },
    )
    assert.equal(replay.replayed, true)
    assert.deepEqual(replay.value, { saved: 'item-1' })

    const streams = await createStreams(dbStreamStore(adapter))
    assert.equal(state.cursor, 1)
    assert.deepEqual(await streams.since(state.topic, state.cursor), {
      chunks: [
        { seq: 1, data: { token: 'resume' } },
        { seq: 1.001, data: { token: 'here' } },
      ],
      done: true,
      summary: { count: 3 },
      nextSeq: 3,
    })

    const queue = await createQueue(adapter, { notify: false })
    assert.equal(await queue.pending('default'), 2)
    const app = defineDeployment({
      name: deployment,
      modules: [module],
      headless: true,
      companies: true,
      worker: { queues: { default: 1 } },
      serve: { openStore },
    })
    const worker = await bootWorker(app, {
      env: { KET_MIGRATE: '0', KET_QUEUE_NOTIFY: '0', KET_LOG: 'null' },
      now: () => clock,
      log: () => {},
    })
    try {
      assert.equal(await worker.drain(), 2)
    } finally {
      await worker.close()
    }
    assert.deepEqual(
      delivered,
      [1, 2].map((count) => ({
        args: { item: 'item-1', data: { count, flags: [true, false] } },
        actor: 'user-1',
        company: 'company-1',
        branch: 'branch-1',
      })),
    )
    assert.equal(await queue.pending('default'), 0)
    for (const id of state.jobIds) assert.equal((await queue.get(id))?.state, 'completed')
  } finally {
    await adapter.close()
  }
}

test('upgrades persisted data from the published KetJS 0.9.0 packages on SQLite', async () => {
  const file = join(fixture, 'baseline.sqlite')
  await upgrade('sqlite', file, () => sqliteAdapter(file))
})

test('upgrades persisted data from the published KetJS 0.9.0 packages on PostgreSQL', live, async (t) => {
  const name = `persisted_upgrade_${randomUUID().replaceAll('-', '')}`
  const admin = postgresAdapter(adminUrl.toString())
  t.after(() => admin.close())
  await admin.open()
  await admin.exec(`CREATE DATABASE "${name}"`)
  try {
    const url = new URL(adminUrl)
    url.pathname = `/${name}`
    const database = url.toString()
    await upgrade('postgres', database, () => postgresAdapter(database))
  } finally {
    await admin.exec(`DROP DATABASE "${name}" WITH (FORCE)`)
  }
})
