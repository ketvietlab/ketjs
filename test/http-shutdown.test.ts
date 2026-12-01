import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { bootDeployment, defineDeployment, defineModule, json } from '@ketvietlab/ketjs'
import { createReadiness } from '../packages/ketjs/src/server/health.ts'

const probeEnv = { KET_SQLITE: ':memory:', KET_LOG: 'null' }
const livePath = '/_ket/health/live'
const readyPath = '/_ket/health/ready'

test('readiness changes from starting to listening and then to draining', async () => {
  let listening = false
  const check = createReadiness(undefined, null, () => listening)
  assert.equal(await check.ready(), false)
  listening = true
  assert.equal(await check.ready(), true)
  check.drain()
  assert.equal(await check.ready(), false)
})

test('health probes are uncached and bypass identity, rate limiting and tenant resolution', async (t) => {
  const calls: string[] = []
  const booted = await bootDeployment(
    defineDeployment({
      name: 'private_fleet',
      modules: [slow],
      headless: true,
      serve: {
        resolveIdentity: async () => {
          calls.push('identity')
          return null
        },
        permissions: async () => {
          calls.push('permissions')
          return []
        },
        rateLimit: () => {
          calls.push('rate limit')
          return null
        },
        tenants: {
          resolve: () => {
            calls.push('tenant')
            return null
          },
          list: async () => ['private_tenant'],
          open: () => {
            throw new Error('health probes must never open a tenant datastore')
          },
        },
      },
    }),
    { env: probeEnv, port: 0 },
  )
  t.after(() => booted.close())
  const at = `http://127.0.0.1:${booted.port}`
  for (const path of [livePath, readyPath]) {
    const response = await fetch(at + path)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await response.json(), { ok: true })

    const head = await fetch(at + path, { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(head.headers.get('cache-control'), 'no-store')
    assert.equal(await head.text(), '')

    const post = await fetch(at + path, { method: 'POST' })
    assert.equal(post.status, 405)
    assert.equal(post.headers.get('allow'), 'GET, HEAD')
  }
  assert.deepEqual(calls, [])
})

test('readiness checks the datastore, returns a generic failure and recovers after a timeout', async (t) => {
  const hung = Promise.withResolvers<boolean>()
  let attempt = 0
  let timedOut: AbortSignal | undefined
  const booted = await bootDeployment(
    defineDeployment({
      name: 'readiness_check',
      modules: [],
      headless: true,
      serve: {
        readiness: {
          timeoutMs: 50,
          async check({ adapter, signal }) {
            attempt++
            if (attempt === 1) throw new Error('private datastore details')
            if (attempt === 2) {
              timedOut = signal
              return hung.promise
            }
            if (!adapter) return false
            await adapter.exec('SELECT 1')
            return true
          },
        },
      },
    }),
    { env: probeEnv, port: 0 },
  )
  t.after(() => booted.close())
  const at = `http://127.0.0.1:${booted.port}`
  assert.equal((await fetch(at + livePath)).status, 200)
  assert.equal(attempt, 0, 'liveness never consults the datastore')

  for (let index = 0; index < 3; index++) {
    const response = await fetch(at + readyPath, { signal: AbortSignal.timeout(2_000) })
    assert.equal(response.status, 503)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await response.json(), { ok: false })
  }
  assert.equal(timedOut?.aborted, true)
  assert.equal(attempt, 2, 'a timed-out driver still occupies its slot until it settles')

  hung.resolve(true)
  await setImmediate()
  const ready = await fetch(at + readyPath)
  assert.equal(ready.status, 200)
  assert.deepEqual(await ready.json(), { ok: true })
  assert.equal(attempt, 3)
})

test('an in-flight readiness probe answers 503 as soon as HTTP starts draining', async (t) => {
  const checking = Promise.withResolvers<AbortSignal>()
  const booted = await bootDeployment(
    defineDeployment({
      name: 'readiness_drain',
      modules: [],
      headless: true,
      serve: {
        readiness: {
          timeoutMs: 10_000,
          check({ signal }) {
            checking.resolve(signal)
            return new Promise<boolean>(() => {})
          },
        },
      },
    }),
    { env: probeEnv, port: 0 },
  )
  let close: Promise<void> | undefined
  t.after(() => close ?? booted.close())
  const pending = fetch(`http://127.0.0.1:${booted.port}${readyPath}`, {
    headers: { connection: 'close' },
    signal: AbortSignal.timeout(2_000),
  })
  const signal = await checking.promise
  close = booted.close()
  assert.equal(signal.aborted, true)
  const response = await pending
  assert.equal(response.status, 503)
  assert.deepEqual(await response.json(), { ok: false })
  await close
})

/**
 * close() waited for every request with no bound, and an open /_ket/stream never
 * finished at all, so a platform's SIGKILL arrived before the adapter and the log
 * sink were closed. A slow request now gets a grace period; a stream is ended.
 */
const slow = defineModule({
  name: 'slow',
  routes: {
    '/slow': {
      anonymous: true,
      handler: () => async () => {
        await new Promise((resolve) => setTimeout(resolve, 30_000).unref())
        return json({ late: true })
      },
    },
  },
})

const within = async (ms: number, work: Promise<unknown>): Promise<boolean> =>
  Promise.race([
    work.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms).unref()),
  ])

test('http shutdown: a request still running gets the grace period, then its connection is dropped', async () => {
  const booted = await bootDeployment(
    defineDeployment({ name: 'shutdown', modules: [slow], headless: true, serve: { shutdownGraceMs: 200 } }),
    { env: { KET_SQLITE: ':memory:', KET_LOG: 'null' }, port: 0 },
  )
  const pending = fetch(`http://127.0.0.1:${booted.port}/slow`).then(
    () => 'answered',
    () => 'dropped',
  )
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(await within(3_000, booted.close()), true, 'close() finished within the grace period')
  assert.equal(await pending, 'dropped')
})

test('http shutdown: an open event stream is ended rather than waited for', async () => {
  const booted = await bootDeployment(
    defineDeployment({
      name: 'shutdown_stream',
      modules: [slow],
      headless: true,
      serve: { resolveStream: async (_ctx, id) => id },
    }),
    { env: { KET_SQLITE: ':memory:', KET_LOG: 'null' }, port: 0 },
  )
  const response = await fetch(`http://127.0.0.1:${booted.port}/_ket/stream/quiet-topic`)
  assert.equal(response.headers.get('content-type'), 'text/event-stream')
  const body = response.text().then(
    () => 'ended',
    () => 'dropped',
  )
  assert.equal(await within(3_000, booted.close()), true, 'close() did not wait for the stream')
  assert.equal(await body, 'ended')
})
