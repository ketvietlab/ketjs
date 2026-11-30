// Job declarations are data in the manifest and executable handlers in this
// process. Keeping the two joined by one qualified key mirrors server functions
// while allowing `ket worker` to load the same DeploymentSpec without booting HTTP.

import { KetError } from '../kernel/errors.ts'
import type { JobSpec } from '../types.ts'

export function defineJob(spec: JobSpec): JobSpec {
  if (spec.idempotent !== true)
    throw new KetError({
      code: 'E_JOB_NOT_IDEMPOTENT',
      message: 'defineJob() requires idempotent: true because delivery is at-least-once',
    })
  if (typeof spec.handler !== 'function')
    throw new KetError({ code: 'E_JOB_NO_HANDLER', message: 'defineJob() requires a handler' })
  return spec
}
