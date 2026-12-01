import assert from 'node:assert/strict'
import { tracingChannel } from 'node:diagnostics_channel'
import { test, type TestContext } from 'node:test'
import {
  createQueue,
  defineDeployment,
  defineModule,
  from,
  json,
  KetError,
  text,
  type TraceEnd,
  type TraceError,
  type TraceSpan,
} from '@ketvietlab/ketjs'
import { createTestDeployment } from '@ketvietlab/ketjs/testing'

const parentA = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'
const parentB = '00-8bf92f3577b34da6a3ce929d0e0e4736-10f067aa0ba902b7-00'
const notes = 'traced.Note'
const app = defineDeployment({
  name: 'tracing_e2e',
  headless: true,
  modules: [
    defineModule({
      name: 'traced',
      models: { Note: { scope: 'shared', fields: { id: 'id' } } },
      functions: {
        submit: {
          input: { label: 'text' },
          effects: ['read:traced.Note', 'write:traced.Note', 'enqueue:traced.work'],
          handler: (ctx, args) =>
            ctx.tx(async (tx) => {
              await tx.db.all(from(tx.table(notes)))
              await tx.db.insert(notes, { id: args.label })
              return tx.jobs.enqueue('traced.work', args)
            }),
        },
      },
      jobs: {
        work: {
          idempotent: true,
          maxAttempts: 1,
          input: { label: 'text' },
          effects: ['read:traced.Note'],
          handler: async (ctx, args) => {
            await ctx.db.all(from(ctx.table(notes)))
            if (args.label === 'private-failure')
              throw new KetError({ code: 'E_EXPECTED', message: 'private job error' })
          },
        },
      },
    }),
  ],
  serve: {
    routes: ({ callUnchecked }) => ({
      '/submit/{label}': async (url, req, params) =>
        json(await callUnchecked('traced.submit', { label: params.label }, url, req)),
      '/ping': () => text('pong'),
    }),
  },
  worker: { queues: { default: 2 } },
})

function collect(t: TestContext, kinds: ReadonlyArray<TraceSpan['kind']>) {
  const events = new Map<TraceSpan, Array<'start' | 'error' | 'end'>>()
  const errors = new Map<TraceSpan, TraceError>()
  const ends = new Map<TraceSpan, TraceEnd>()
  for (const kind of kinds) {
    const channels = tracingChannel(`ketjs:${kind}`)
    const subscribers = {
      start(payload: unknown) {
        const span = payload as TraceSpan
        events.set(span, ['start'])
      },
      error(payload: unknown) {
        const error = payload as TraceError
        errors.set(error.span, error)
        events.get(error.span)?.push('error')
      },
      end(payload: unknown) {
        const end = payload as TraceEnd
        ends.set(end.span, end)
        events.get(end.span)?.push('end')
      },
    }
    channels.subscribe(subscribers)
    t.after(() => {
      channels.unsubscribe(subscribers)
    })
  }
  return { events, errors, ends, spans: () => [...events.keys()] }
}

test('traces HTTP, function, query and durable job outcomes with isolated parents', async (t) => {
  const deployment = await createTestDeployment(app)
  t.after(() => deployment.close())
  const trace = collect(t, ['request', 'function', 'query', 'job'])
  const responses = await Promise.all([
    deployment.client.get('/submit/private-success?secret=value', { headers: { traceparent: parentA } }),
    deployment.client.get('/submit/private-failure', { headers: { traceparent: parentB } }),
  ])
  const queue = await createQueue(deployment.adapter!)
  for (const [index, response] of responses.entries()) {
    assert.equal(response.status, 200)
    const { id } = (await response.json()) as { id: string }
    assert.equal((await queue.get(id))?.traceparent, index === 0 ? parentA : parentB)
  }
  assert.equal(await deployment.drainJobs(), 2)

  for (const parent of [parentA, parentB]) {
    const spans = trace.spans().filter((span) => span.traceparent === parent)
    assert.equal(spans.length, 6)
    const request = spans.find((span) => span.kind === 'request')!
    const fn = spans.find((span) => span.kind === 'function')!
    const job = spans.find((span) => span.kind === 'job')!
    assert.deepEqual([request.parent, fn.parent, job.parent], [null, request, null])
    assert.equal(fn.function, 'traced.submit')
    assert.equal(job.job, 'traced.work')
    assert.equal(job.attempt, 1)
    const queries = spans.filter((span) => span.kind === 'query')
    assert.deepEqual(
      queries.map((span) => span.parent),
      [fn, fn, job],
    )
    assert.deepEqual(
      queries.map((span) => span.operation),
      ['all', 'run', 'all'],
    )
    assert.equal(trace.ends.get(request)?.route, '/submit/{label}')
    assert.equal(trace.ends.get(request)?.statusCode, 200)
    assert.equal(trace.errors.get(job)?.code, parent === parentA ? undefined : 'E_EXPECTED')
  }

  await deployment.adapter!.exec('DROP TABLE traced_note')
  const result = await deployment.client.get('/submit/private-query-failure')
  assert.equal(result.status, 500)
  assert.deepEqual(
    [...trace.errors.values()].map(({ span, code }) => [span.kind, code]),
    [
      ['job', 'E_EXPECTED'],
      ['query', 'E_INTERNAL'],
      ['function', 'E_INTERNAL'],
      ['request', 'E_INTERNAL'],
    ],
  )
  assert.equal(trace.ends.size, trace.events.size)
  for (const [span, phases] of trace.events) {
    assert.deepEqual(phases, trace.errors.has(span) ? ['start', 'error', 'end'] : ['start', 'end'])
    assert.ok(trace.ends.get(span)!.durationMs >= 0)
  }
  // Only the route pattern and error code are exposed, even to in-process subscribers.
  assert.doesNotMatch(
    JSON.stringify([...trace.ends.values(), ...trace.errors.values()]),
    /private-|secret=|DROP TABLE/,
  )
})

test('keeps W3C context across enqueue without subscribers and ignores invalid headers', async (t) => {
  const deployment = await createTestDeployment(app)
  t.after(() => deployment.close())
  const futureHeader = `01${parentA.slice(2)}-future-data`
  const response = await deployment.client.get('/submit/no-subscriber', {
    headers: { traceparent: futureHeader },
  })
  assert.equal(response.status, 200)

  const trace = collect(t, ['query', 'request'])
  assert.equal(await deployment.drainJobs(), 1)
  const [query] = trace.spans()
  assert.equal(query?.kind, 'query')
  assert.equal(query?.traceparent, parentA)
  assert.equal(query?.parent, null)

  for (const invalid of [
    `ff${parentA.slice(2)}`,
    `${parentA}-extra`,
    parentA.toUpperCase(),
    `00-${'0'.repeat(32)}-00f067aa0ba902b7-01`,
    `00-4bf92f3577b34da6a3ce929d0e0e4736-${'0'.repeat(16)}-01`,
    `${parentA}, ${parentB}`,
    `${futureHeader}, ${parentB}`,
  ]) {
    const ping = await deployment.client.get('/ping', { headers: { traceparent: invalid } })
    assert.equal(ping.status, 200)
    assert.equal(trace.spans().at(-1)?.traceparent, null, invalid)
  }
})
