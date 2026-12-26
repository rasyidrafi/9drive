import { setTimeout as sleep } from 'node:timers/promises'
import { builtinCapacity, supportedFormats } from '../modules/media/profile.js'
import { BUILTIN_MEDIA_API } from '../modules/media-renderer/client-protocol.js'
import { MediaWorkerClient } from '../modules/media-renderer/client.js'
import { flushRenderMetrics } from '../modules/media-renderer/metrics.js'
import type { renderThumbnail } from '../modules/media-renderer/renderer.js'
import { MediaWorkerError, type MediaClaim, type WorkerFailureCode } from '../modules/media-renderer/types.js'

type WorkerClient = Pick<MediaWorkerClient, 'heartbeat' | 'claim' | 'renew' | 'readRange' | 'result' | 'fail'>
type Renderer = typeof renderThumbnail

const DEFAULT_HEARTBEAT_MS = 15_000
const DEFAULT_RENEW_MAX_MS = 15_000
const DEFAULT_IDLE_POLL_MS = 2_000
const DEFAULT_ERROR_POLL_MS = 5_000
const METRICS_INTERVAL_MS = 60_000
const MAX_TIMER_DELAY_MS = 2_147_483_647

export type WorkerTiming = {
  heartbeatMs?: number
  idlePollMs?: number
  errorPollMs?: number
  renewMaxMs?: number
  render?: Renderer
}

type ProcessJobOptions = { job: MediaClaim; shutdown: AbortSignal; timing?: WorkerTiming }
type WorkerOptions = { signal: AbortSignal; timing?: WorkerTiming }

async function delay(ms: number, signal: AbortSignal) {
  if (isStopped(signal)) return
  try { await sleep(ms, undefined, { signal }) } catch { return }
}

function isStopped(signal: AbortSignal) {
  return signal.aborted
}

type LeaseOptions = { expiresAt: string; shutdown: AbortSignal; renewMaxMs: number }

function maintainLease(renew: (signal: AbortSignal) => Promise<string>, options: LeaseOptions) {
  const leaseLost = new AbortController()
  const stopRenewal = new AbortController()
  const workSignal = AbortSignal.any([options.shutdown, leaseLost.signal])
  const renewSignal = AbortSignal.any([workSignal, stopRenewal.signal])
  let expiresAt = Date.parse(options.expiresAt)
  let deadline: NodeJS.Timeout | undefined

  const armDeadline = () => {
    if (deadline) clearTimeout(deadline)
    const remaining = expiresAt - Date.now()
    if (!Number.isFinite(remaining) || remaining <= 0) leaseLost.abort()
    else deadline = setTimeout(() => leaseLost.abort(), Math.min(remaining, MAX_TIMER_DELAY_MS))
  }
  armDeadline()

  const renewal = (async () => {
    try {
      while (!isStopped(renewSignal)) {
        const remaining = expiresAt - Date.now()
        if (!Number.isFinite(remaining) || remaining <= 0) throw new MediaWorkerError('LEASE_LOST')
        await delay(Math.max(1, Math.min(options.renewMaxMs, Math.floor(remaining / 2))), renewSignal)
        if (isStopped(renewSignal)) return
        const renewed = await renew(renewSignal)
        if (isStopped(renewSignal)) return
        expiresAt = Date.parse(renewed)
        armDeadline()
      }
    } catch {
      // WHY: Uncertain renewal cannot authorize publication. The scheduler can retry the expired claim.
      if (!isStopped(renewSignal)) leaseLost.abort()
    }
  })()

  return {
    workSignal,
    async stop() {
      stopRenewal.abort()
      if (deadline) clearTimeout(deadline)
      await renewal
    },
  }
}

async function reportFailure(error: unknown, { client, job, signal }: { client: WorkerClient; job: MediaClaim; signal: AbortSignal }) {
  if (isStopped(signal) || (error instanceof MediaWorkerError && error.code === 'LEASE_LOST')) return
  const code: WorkerFailureCode = error instanceof MediaWorkerError ? error.code : 'RENDER_FAILED'
  try { await client.fail(job, { code, signal }) } catch {
    // WHY: The scheduler can recover the lease even when reporting fails; never expose transport details.
  }
}

export async function processMediaJob(
  client: WorkerClient, { job, shutdown, timing = {} }: ProcessJobOptions,
): Promise<void> {
  const lease = maintainLease(client.renew.bind(client, job), {
    expiresAt: job.expiresAt, shutdown, renewMaxMs: timing.renewMaxMs ?? DEFAULT_RENEW_MAX_MS,
  })
  const signal = lease.workSignal
  try {
    if (isStopped(signal)) return
    const renderer = timing.render ?? (await import('../modules/media-renderer/renderer.js')).renderThumbnail
    if (isStopped(signal)) return
    const output = await renderer(job, { read: (range) => client.readRange(job, range), signal })
    if (!isStopped(signal)) await client.result(job, { output, signal })
  } catch (error) {
    await reportFailure(error, { client, job, signal })
  } finally {
    await lease.stop()
  }
}

async function sendHeartbeats(client: WorkerClient, { signal, intervalMs }: { signal: AbortSignal; intervalMs: number }) {
  while (!isStopped(signal)) {
    try { await client.heartbeat({ formats: [...supportedFormats], signal, capacity: builtinCapacity }) } catch {
      // WHY: Keep heartbeating after transient failures without leaking response details.
    }
    await delay(intervalMs, signal)
  }
}

export async function runMediaWorker(client: WorkerClient, { signal, timing = {} }: WorkerOptions) {
  const heartbeat = sendHeartbeats(client, { signal, intervalMs: timing.heartbeatMs ?? DEFAULT_HEARTBEAT_MS })
  const active = new Set<Promise<void>>()
  try {
    while (!isStopped(signal)) {
      try {
        if (active.size >= builtinCapacity) await Promise.race(active)
        signal.throwIfAborted()
        const job = await client.claim(signal)
        signal.throwIfAborted()
        if (job) {
          const work = processMediaJob(client, { job, shutdown: signal, timing }).finally(() => active.delete(work))
          active.add(work)
        } else await delay(timing.idlePollMs ?? DEFAULT_IDLE_POLL_MS, signal)
      } catch {
        await delay(timing.errorPollMs ?? DEFAULT_ERROR_POLL_MS, signal)
      }
    }
  } finally {
    await Promise.allSettled([heartbeat, ...active])
  }
}

async function main() {
  const token = process.env.MEDIA_WORKER_TOKEN
  if (token === undefined || token.length === 0) throw new Error('Missing media worker credential')
  const client = new MediaWorkerClient(process.env.MEDIA_API_URL ?? BUILTIN_MEDIA_API, token)
  const { renderThumbnail: render } = await import('../modules/media-renderer/renderer.js')
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  const metrics = setInterval(flushRenderMetrics, METRICS_INTERVAL_MS).unref()
  try { await runMediaWorker(client, { signal: controller.signal, timing: { render } }) } finally {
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
