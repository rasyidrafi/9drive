import { workerMode } from '../../config/worker-execution.js'

export { workerMode } from '../../config/worker-execution.js'
export type { WorkerMode } from '../../config/worker-execution.js'

export function allowsExecutor(builtin: boolean): boolean {
  const mode = workerMode()
  return mode === 'hybrid' || (builtin ? mode === 'builtin-only' : mode === 'external-only')
}
