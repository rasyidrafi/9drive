import { rm } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import type { RenditionKind } from './queue.js'
import { treeBytes } from './worker-fs.js'
import { jobLimit, timeoutMs } from './worker-settings.js'
import type { JobRun } from './worker-types.js'

const WATCHDOG_INTERVAL_MS = 1_000
const CANCELLATION_GRACE_MS = 5_000

type GuardState = {
  signal: AbortSignal
  markUnsettled: (value: boolean) => void
  refGraceTimer?: boolean
}
type JobRunOptions = { scratch: string; kind: RenditionKind; shutdown: AbortSignal }
type WatchdogOptions = { scratch: string; kind: RenditionKind; abort: AbortController }

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  return reason instanceof Error ? reason : new Error('aborted', { cause: reason })
}

function abortWatcher(signal: AbortSignal): { promise: Promise<never>; cleanup: () => void } {
  let onAbort: (() => void) | undefined
  const promise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortError(signal))
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  return {
    promise,
    cleanup: () => {
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
    },
  }
}

export async function guardWork<T>(work: Promise<T>, state: GuardState): Promise<T> {
  let settled = false
  const isSettled = () => settled
  const observed = work.finally(() => {
    settled = true
  })
  void observed.catch(() => undefined)
  const watcher = abortWatcher(state.signal)
  try {
    return await Promise.race([observed, watcher.promise])
  } catch (error) {
    if (state.signal.aborted && !isSettled()) {
      await Promise.race([
        observed.catch(() => undefined),
        sleep(CANCELLATION_GRACE_MS, undefined, { ref: state.refGraceTimer ?? true }),
      ])
      state.markUnsettled(!isSettled())
    }
    throw error
  } finally {
    watcher.cleanup()
  }
}

function startWatchdog(options: WatchdogOptions): NodeJS.Timeout {
  let monitoring = false
  return setInterval(() => {
    if (monitoring || options.abort.signal.aborted) return
    monitoring = true
    void treeBytes(options.scratch, jobLimit(options.kind))
      .catch((error: NodeJS.ErrnoException) => {
        // WHY: Renderers rename staged files; the final quiescent size check remains strict.
        if (error.code !== 'ENOENT') options.abort.abort(new Error('scratch limit'))
      })
      .finally(() => {
        monitoring = false
      })
  }, WATCHDOG_INTERVAL_MS)
}

export function createJobRun(options: JobRunOptions): JobRun {
  const { scratch, kind, shutdown } = options
  const abort = new AbortController()
  const onShutdown = () => abort.abort(new Error('shutdown'))
  shutdown.addEventListener('abort', onShutdown, { once: true })
  if (shutdown.aborted) onShutdown()
  const deadline = setTimeout(() => abort.abort(new Error('deadline')), timeoutMs(kind))
  const watchdog = startWatchdog({ scratch, kind, abort })
  let unsettled = false
  const state: GuardState = {
    signal: abort.signal,
    markUnsettled: (value: boolean) => {
      unsettled = value
    },
  }
  return {
    signal: abort.signal,
    guarded: <T>(work: Promise<T>) => guardWork(work, state),
    isUnsettled: () => unsettled,
    dispose: async () => {
      clearTimeout(deadline)
      clearInterval(watchdog)
      shutdown.removeEventListener('abort', onShutdown)
      if (!unsettled) await rm(scratch, { recursive: true, force: true }).catch(() => undefined)
    },
  }
}
