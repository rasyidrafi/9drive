import { readFile } from 'node:fs/promises'
import { replicaEndpoint, runReplicaWorker } from '../modules/thumbnail-replicas/worker-client.js'
import { acquireHostSlot, type HostSlotRelease } from '../modules/workers/host-budget.js'
import { setTimeout as sleep } from 'node:timers/promises'
import { mediaCapacity, mediaSlots, imageFormats, videoFormats } from '../modules/media/profile.js'
import { DEFAULT_MEDIA_API } from '../modules/media-renderer/client-protocol.js'
import { MediaWorkerClient } from '../modules/media-renderer/client.js'
import { flushRenderMetrics } from '../modules/media-renderer/metrics.js'
import type { MediaDimensions } from '../modules/media-frames/dimensions.js'
import type { renderThumbnail } from '../modules/media-renderer/renderer.js'
import { MediaWorkerError, type MediaClaim, type WorkerFailureCode } from '../modules/media-renderer/types.js'
import { createHostResourceReporter } from '../modules/workers/host-resources.js'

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
type WorkerOptions = { signal: AbortSignal; claimSignal?: AbortSignal; timing?: WorkerTiming }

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
  let release: HostSlotRelease | undefined
  try {
    if (isStopped(signal)) return
    const renderer = timing.render ?? (await import('../modules/media-renderer/renderer.js')).renderThumbnail
    if (isStopped(signal)) return
    release = await acquireHostSlot({ task: job.task, signal })
    let dimensions: MediaDimensions | undefined
    const output = await renderer(job, {
      read: (range) => client.readRange(job, range), signal,
      onDimensions: (value) => { dimensions = value },
    })
    if (!isStopped(signal)) await client.result(job, { output, signal, dimensions })
  } catch (error) {
    await reportFailure(error, { client, job, signal })
  } finally {
    await lease.stop()
    await release?.()
  }
}

async function sendHeartbeats(client: WorkerClient, { signal, intervalMs, active }: { signal: AbortSignal; intervalMs: number; active: Set<Promise<void>> }) {
  const reportResources = createHostResourceReporter()
  while (!isStopped(signal)) {
    try {
      const resources = await reportResources({ activeJobs: active.size })
      await client.heartbeat({ formats: [
        ...(mediaSlots['image.thumbnail'] > 0 ? imageFormats : []),
        ...(mediaSlots['video.thumbnail'] > 0 ? videoFormats : []),
      ], signal, capacity: mediaCapacity, resources })
    } catch {
      // WHY: Keep heartbeating after transient failures without leaking response details.
    }
    await delay(intervalMs, signal)
  }
}

export async function runMediaWorker(client: WorkerClient, { signal, claimSignal: claimOption, timing = {} }: WorkerOptions) {
  const claimSignal = claimOption ?? signal
  const active = new Set<Promise<void>>()
  const heartbeat = sendHeartbeats(client, { signal: claimSignal, intervalMs: timing.heartbeatMs ?? DEFAULT_HEARTBEAT_MS, active })
  try {
    while (!isStopped(claimSignal)) {
      try {
        if (active.size >= mediaCapacity) await Promise.race(active)
        claimSignal.throwIfAborted()
        const job = await client.claim(claimSignal)
        claimSignal.throwIfAborted()
        if (job) {
          const work = processMediaJob(client, { job, shutdown: signal, timing }).finally(() => active.delete(work))
          active.add(work)
        } else await delay(timing.idlePollMs ?? DEFAULT_IDLE_POLL_MS, claimSignal)
      } catch {
        await delay(timing.errorPollMs ?? DEFAULT_ERROR_POLL_MS, claimSignal)
      }
    }
  } finally {
    await Promise.allSettled([heartbeat, ...active])
  }
}

async function credential(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const direct = env.MEDIA_WORKER_TOKEN?.trim()
  if (direct !== undefined && direct !== '') return direct
  const file = env.MEDIA_WORKER_TOKEN_FILE
  if (file === undefined || file === '') throw new Error('Missing media worker credential')
  const token = (await readFile(file, 'utf8')).trim()
  if (token === '') throw new Error('Missing media worker credential')
  return token
}

const STOP_GRACE_MS = 40_000

/* WHY: Stop claiming immediately on SIGTERM/SIGINT but let in-flight jobs
 * finish within the unit's 45s TimeoutStopSec grace instead of aborting
 * them mid-flight; a second signal aborts jobs right away. */
function gracefulStopControllers() {
  const jobController = new AbortController()
  const claimController = new AbortController()
  let stopping = false
  let grace: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    if (stopping) {
      jobController.abort()
      return
    }
    stopping = true
    claimController.abort()
    grace = setTimeout(() => jobController.abort(), STOP_GRACE_MS)
    grace.unref()
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  const clearGrace = () => { if (grace) clearTimeout(grace) }
  return { jobController, claimController, stop, clearGrace }
}

async function main() {
  const token = await credential()
  const endpoint = replicaEndpoint(process.env.THUMBNAIL_REPLICA_URL)
  const client = new MediaWorkerClient(process.env.MEDIA_API_URL ?? DEFAULT_MEDIA_API, token)
  const { renderThumbnail: render } = await import('../modules/media-renderer/renderer.js')
  const { jobController, claimController, stop, clearGrace } = gracefulStopControllers()
  const metrics = setInterval(flushRenderMetrics, METRICS_INTERVAL_MS).unref()
  const replica = runReplicaWorker({ endpoint, token, signal: claimController.signal })
  try { await runMediaWorker(client, { signal: jobController.signal, claimSignal: claimController.signal, timing: { render } }) } finally {
    claimController.abort()
    await replica
    jobController.abort()
    clearGrace()
    clearInterval(metrics)
    flushRenderMetrics()
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

if (import.meta.main) {
  main().catch(() => {
    console.error('Media worker could not start. Check its configuration.')
    process.exitCode = 1
  })
}
