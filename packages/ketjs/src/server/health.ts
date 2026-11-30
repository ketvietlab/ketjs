import { KetError } from '../kernel/errors.ts'
import type { Adapter } from '../types.ts'

export const LIVENESS_PATH = '/_ket/health/live'
export const READINESS_PATH = '/_ket/health/ready'

export type ReadinessOptions = {
  /** Check a deployment-wide dependency. The adapter is null for a tenant fleet. */
  check: (context: { adapter: Adapter | null; signal: AbortSignal }) => boolean | Promise<boolean>
  /** Maximum check duration in milliseconds. Defaults to 1000. */
  timeoutMs?: number
}

export function createReadiness(
  options: ReadinessOptions | undefined,
  adapter: Adapter | null,
  isListening: () => boolean,
) {
  const timeoutMs = options?.timeoutMs ?? 1000
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new KetError({
      code: 'E_READINESS_TIMEOUT',
      message: 'readiness.timeoutMs must be an integer between 1 and 2147483647',
    })
  }

  let draining = false
  let pending: { controller: AbortController; verdict: Promise<boolean> } | undefined
  const accepting = () => !draining && isListening()

  return {
    async ready(): Promise<boolean> {
      if (!accepting()) return false
      if (!options) return true
      if (!pending) {
        const controller = new AbortController()
        const { signal } = controller
        const timer = setTimeout(() => controller.abort(), timeoutMs).unref()
        const aborted = new Promise<boolean>((resolve) => {
          signal.addEventListener('abort', () => resolve(false), { once: true })
        })
        // Share a check across concurrent probes. Keep the slot while a timed-out
        // driver is still working so repeated probes cannot pile up datastore calls.
        const checked = Promise.resolve()
          .then(() => options.check({ adapter, signal }))
          .then(
            (ok) => ok === true,
            () => false,
          )
          .finally(() => {
            clearTimeout(timer)
            pending = undefined
          })
        const verdict = Promise.race([checked, aborted]).finally(() => clearTimeout(timer))
        pending = { controller, verdict }
      }
      return (await pending.verdict) && accepting()
    },
    drain() {
      draining = true
      pending?.controller.abort()
    },
  }
}
