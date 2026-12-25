import { builtinCapacity } from '../modules/media/profile.js'
import { setTimeout as sleep } from 'node:timers/promises'
import { flushRenderMetrics } from '../modules/media-renderer/metrics.js'
import { MediaWorkerClient } from '../modules/media-renderer/client.js'
import { MEDIA_FORMATS, renderThumbnail } from '../modules/media-renderer/renderer.js'
import { MediaWorkerError, type MediaClaim, type WorkerFailureCode } from '../modules/media-renderer/types.js'

type WorkerClient = Pick<MediaWorkerClient, 'heartbeat' | 'claim' | 'renew' | 'readRange' | 'result' | 'fail'>
type Renderer = typeof renderThumbnail

export interface WorkerTiming {
  heartbeatMs?: number
  idlePollMs?: number
  errorPollMs?: number
  renewMaxMs?: number
  render?: Renderer
}

async function delay(ms: number, signal: AbortSignal) {
  if (signal.aborted) return
  try { await sleep(ms, undefined, { signal }) } catch { /* stopped */ }
}

/** Process one claim. Loss of the lease cancels reads/decoding and publication. */
export async function processMediaJob(
  client: WorkerClient, job: MediaClaim, shutdown: AbortSignal, timing: WorkerTiming = {},
): Promise<void> {
  const leaseLost = new AbortController()
  const stopRenewal = new AbortController()
  const workSignal = AbortSignal.any([shutdown, leaseLost.signal])
  const renewSignal = AbortSignal.any([workSignal, stopRenewal.signal])
  let expiresAt = Date.parse(job.expiresAt)
  let deadline: NodeJS.Timeout | undefined

  const armDeadline = () => {
    if (deadline) clearTimeout(deadline)
    const remaining = expiresAt - Date.now()
    if (!Number.isFinite(remaining) || remaining <= 0) leaseLost.abort()
    else deadline = setTimeout(() => leaseLost.abort(), Math.min(remaining, 2_147_483_647))
  }
  armDeadline()

  const renewal = (async () => {
    try {
      while (!renewSignal.aborted) {
        const remaining = expiresAt - Date.now()
        if (!Number.isFinite(remaining) || remaining <= 0) throw new MediaWorkerError('LEASE_LOST')
        await delay(Math.max(1, Math.min(timing.renewMaxMs ?? 15_000, Math.floor(remaining / 2))), renewSignal)
        if (renewSignal.aborted) return
        const renewed = await client.renew(job, renewSignal)
        expiresAt = Date.parse(renewed)
        if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw new MediaWorkerError('LEASE_LOST')
        armDeadline()
      }
    } catch {
      // An uncertain or revoked renewal cannot authorize a result. Let the
      // scheduler expire/retry it rather than risking a stale publication.
      if (!renewSignal.aborted) leaseLost.abort()
    }
  })()

  try {
    if (workSignal.aborted) return
    const renderer = timing.render ?? renderThumbnail
    const output = await renderer(job, (start, end, total, signal) =>
      client.readRange(job, start, end, total, signal), workSignal)
    if (workSignal.aborted) return
    await client.result(job, output, workSignal)
  } catch (error) {
    if (workSignal.aborted || (error instanceof MediaWorkerError && error.code === 'LEASE_LOST')) return
    const code: WorkerFailureCode = error instanceof MediaWorkerError ? error.code : 'RENDER_FAILED'
    try { await client.fail(job, code, workSignal) } catch { /* lease expires and the scheduler recovers */ }
  } finally {
    stopRenewal.abort()
    if (deadline) clearTimeout(deadline)
    await renewal
  }
}

/** One polling loop; the scheduler enforces the separate video and still limits. */
export async function runMediaWorker(client: WorkerClient, signal: AbortSignal, timing: WorkerTiming = {}) {
  const heartbeat = (async () => {
    while (!signal.aborted) {
      try { await client.heartbeat(MEDIA_FORMATS, signal, builtinCapacity) } catch { /* retry, without exposing response data */ }
      await delay(timing.heartbeatMs ?? 15_000, signal)
    }
  })()
  const active = new Set<Promise<void>>()
  try {
    while (!signal.aborted) {
      try {
        if (active.size >= builtinCapacity) await Promise.race(active)
        if (signal.aborted) break
        const job = await client.claim(signal)
        if (signal.aborted) break
        if (job) {
          const work = processMediaJob(client, job, signal, timing).finally(() => active.delete(work))
          active.add(work)
        } else await delay(timing.idlePollMs ?? 2_000, signal)
      } catch {
        // No response bodies, URLs, raw leases or tokens in logs.
        await delay(timing.errorPollMs ?? 5_000, signal)
      }
    }
  } finally {
    await Promise.allSettled([heartbeat, ...active])
  }
}

async function main() {
  const token = process.env.MEDIA_WORKER_TOKEN
  if (!token) throw new Error('Missing media worker credential')
  const client = new MediaWorkerClient(process.env.MEDIA_API_URL ?? 'http://backend:4000/media-worker/v1', token)
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  const metrics = setInterval(flushRenderMetrics, 60_000).unref()
  try { await runMediaWorker(client, controller.signal) } finally {
    clearInterval(metrics)
    flushRenderMetrics()
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
  }
}

if (require.main === module) {
  main().catch(() => {
    console.error('Media worker could not start. Check its configuration.')
    process.exitCode = 1
  })
}
