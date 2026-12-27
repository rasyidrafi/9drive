import { setTimeout as delay } from 'node:timers/promises'
import { drainValidations } from './validation-queue.js'
import { videoTimeoutMs } from './video-policy.js'

const POLL_MS = 2_000

export async function runValidator({ standalone, signal }: { standalone: boolean; signal?: AbortSignal }) {
  while (!signal?.aborted) {
    try {
      const timeout = AbortSignal.timeout(videoTimeoutMs)
      await drainValidations({ signal: signal ? AbortSignal.any([timeout, signal]) : timeout })
    } catch {
      console.warn('[compression] Validation deferred.')
    }
    try {
      await delay(POLL_MS, undefined, { signal, ref: standalone })
    } catch {
      return
    }
  }
}
