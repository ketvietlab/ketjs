import { AsyncLocalStorage } from 'node:async_hooks'
import { tracingChannel, type TracingChannel } from 'node:diagnostics_channel'
import { KetError } from '../kernel/errors.ts'
import type { Adapter } from '../types.ts'

type TraceFields =
  | { kind: 'request'; method: string; upgrade: boolean }
  | { kind: 'function'; function: string | null }
  | { kind: 'query'; operation: 'all' | 'run'; owner: string }
  | { kind: 'job'; job: string; jobId: string; queue: string; attempt: number }

export type TraceSpan = Readonly<TraceFields & { parent: TraceSpan | null; traceparent: string | null }>
export type TraceError = Readonly<{ span: TraceSpan; code: string }>
export type TraceEnd = Readonly<{
  span: TraceSpan
  durationMs: number
  route: string | null
  statusCode: number | null
}>

export const requestTrace = tracingChannel('ketjs:request')
export const functionTrace = tracingChannel('ketjs:function')
export const queryTrace = tracingChannel('ketjs:query')
export const jobTrace = tracingChannel('ketjs:job')

const active = new AsyncLocalStorage<{ span: TraceSpan | null; traceparent: string | null }>()
const TRACEPARENT = /^[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/

export function parseTraceparent(value: unknown): string | null {
  if (typeof value !== 'string' || value.length < 55) return null
  const version = value.slice(0, 2)
  if (
    version === 'ff' ||
    (value.length > 55 && (version === '00' || value[55] !== '-' || value.includes(',')))
  )
    return null
  const base = value.slice(0, 55)
  const match = TRACEPARENT.exec(base)
  if (!match || match[1] === '0'.repeat(32) || match[2] === '0'.repeat(16)) return null
  return version === '00' ? base : `00${base.slice(2)}`
}

export const currentTraceparent = (): string | null => active.getStore()?.traceparent ?? null
export const hasTraceContext = (): boolean => active.getStore() !== undefined

/** Requests and job attempts begin new local trees, even in an in-process worker. */
export function atTraceBoundary<Args extends unknown[], T>(
  header: unknown,
  run: (...args: Args) => T,
  ...args: Args
): T {
  const traceparent = parseTraceparent(header)
  if (traceparent) return active.run({ span: null, traceparent }, run, ...args)
  if (hasTraceContext()) return active.exit(run, ...args)
  return run(...args)
}

export type TraceOutcome = { code: string | null; route: string | null; statusCode: number | null }

export const traceErrorCode = (error: unknown): string =>
  error instanceof KetError ? error.code : 'E_INTERNAL'

/** Call only after checking hasSubscribers, so tracing never wraps the default path. */
export function traceOperation<T>(
  channels: TracingChannel,
  fields: TraceFields,
  run: (outcome: TraceOutcome) => Promise<T>,
): Promise<T> {
  const span: TraceSpan = {
    ...fields,
    parent: active.getStore()?.span ?? null,
    traceparent: currentTraceparent(),
  }
  const outcome: TraceOutcome = { code: null, route: null, statusCode: null }
  const started = performance.now()
  return active.run({ span, traceparent: span.traceparent }, async () => {
    channels.start.publish(span)
    try {
      return await run(outcome)
    } catch (error) {
      outcome.code ??= traceErrorCode(error)
      throw error
    } finally {
      const durationMs = performance.now() - started
      if (outcome.code !== null) channels.error.publish({ span, code: outcome.code } satisfies TraceError)
      channels.end.publish({
        span,
        durationMs,
        route: outcome.route,
        statusCode: outcome.statusCode,
      } satisfies TraceEnd)
    }
  })
}

export function tracedAll(adapter: Adapter, owner: string, sql: string, params?: unknown[]) {
  if (!queryTrace.hasSubscribers) return adapter.all(sql, params)
  return traceOperation(queryTrace, { kind: 'query', operation: 'all', owner }, () =>
    adapter.all(sql, params),
  )
}

export function tracedRun(adapter: Adapter, owner: string, sql: string, params?: unknown[]) {
  if (!queryTrace.hasSubscribers) return adapter.run(sql, params)
  return traceOperation(queryTrace, { kind: 'query', operation: 'run', owner }, () =>
    adapter.run(sql, params),
  )
}
