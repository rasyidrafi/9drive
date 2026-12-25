export type ThumbnailPriority = 'visible' | 'prefetch'

type ThumbnailResponse = { blob: Blob | null; retryAfter: string | null }
type Budget = { limit: number; prefetch: boolean }
type Timer = ReturnType<typeof setTimeout>
type RequestThumbnail = (path: string, signal: AbortSignal) => Promise<ThumbnailResponse>

type SchedulerOptions = {
  request: RequestThumbnail
  budget?: () => Budget
  now?: () => number
  random?: () => number
  setTimer?: (callback: () => void, delay: number) => Timer
  clearTimer?: (timer: Timer) => void
  maxAttempts?: number
  maxElapsedMs?: number
  requestTimeoutMs?: number
  observeNetwork?: boolean
}

export type ThumbnailSchedulerStats = {
  requestsStarted: number
  requestsTimedOut: number
  jobsSucceeded: number
  jobsFailed: number
  jobsCancelled: number
  retriesScheduled: number
  pressureEvents: number
  queueWaitSamples: number
  queueWaitTotalMs: number
  queueWaitMaxMs: number
  active: number
  queuedVisible: number
  queuedPrefetch: number
}

type Job = {
  path: string
  priority: ThumbnailPriority
  state: 'queued' | 'active' | 'waiting' | 'done'
  queuedAt: number
  attempts: number
  firstStartedAt?: number
  lastError?: unknown
  controller?: AbortController
  preempted: boolean
  timer?: Timer
  resolve: (blob: Blob) => void
  reject: (reason: unknown) => void
}

type Connection = {
  effectiveType?: string
  saveData?: boolean
  addEventListener?: (type: string, listener: () => void) => void
}

function connectionInfo() {
  return typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { connection?: Connection }).connection
}

// These are conservative starting limits, not measured throughput targets. Do
// not raise the old three-request ceiling until device/network budgets exist.
function deviceBudget(): Budget {
  if (typeof navigator === 'undefined') return { limit: 3, prefetch: true }
  const connection = connectionInfo()
  if (connection?.saveData || connection?.effectiveType === '2g' || connection?.effectiveType === 'slow-2g') {
    return { limit: 1, prefetch: false }
  }
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory
  if (connection?.effectiveType === '3g' || (memory !== undefined && memory < 4) || navigator.hardwareConcurrency <= 2) {
    return { limit: 2, prefetch: true }
  }
  return { limit: 3, prefetch: true }
}

function abortError() {
  return new DOMException('Thumbnail request cancelled', 'AbortError')
}

function retryAfterMs(value: string | null | undefined, now: number): number | null {
  if (!value) return null
  const trimmed = value.trim()
  // Retry-After is either delta-seconds or an HTTP date. Do not clamp an
  // excessive server delay down and accidentally send an earlier request.
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000
  const date = Date.parse(trimmed)
  return Number.isNaN(date) ? null : Math.max(0, date - now)
}

function isTransient(error: unknown) {
  if (error instanceof TypeError) return true // fetch network failure
  if (typeof error !== 'object' || error === null || !('status' in error)) return false
  return [408, 425, 429, 500, 502, 503, 504].includes(Number(error.status))
}

function errorRetryAfter(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('retryAfter' in error)) return null
  return typeof error.retryAfter === 'string' ? error.retryAfter : null
}

/**
 * Independent request tickets. Sharing/deduplication and ownership live in
 * the cache; the scheduler controls only network work and its cancellation.
 */
export function createThumbnailScheduler(options: SchedulerOptions) {
  const budget = options.budget ?? deviceBudget
  const now = options.now ?? Date.now
  const random = options.random ?? Math.random
  const setTimer = options.setTimer ?? setTimeout
  const clearTimer = options.clearTimer ?? clearTimeout
  const maxAttempts = options.maxAttempts ?? 30
  const maxElapsedMs = options.maxElapsedMs ?? 5 * 60_000
  const requestTimeoutMs = options.requestTimeoutMs ?? 30_000
  const visible: Job[] = []
  const prefetch: Job[] = []
  const active = new Set<Job>()
  let adaptiveLimit = 3
  let consecutiveSuccesses = 0
  // Aggregate only: no paths, identities, response bodies or unbounded samples.
  const stats = {
    requestsStarted: 0, requestsTimedOut: 0, jobsSucceeded: 0, jobsFailed: 0, jobsCancelled: 0,
    retriesScheduled: 0, pressureEvents: 0, queueWaitSamples: 0, queueWaitTotalMs: 0, queueWaitMaxMs: 0,
  }

  function add(value: number, amount = 1) {
    return Math.min(Number.MAX_SAFE_INTEGER, value + (Number.isFinite(amount) ? Math.max(0, Math.floor(amount)) : 0))
  }

  function currentBudget() {
    const current = budget()
    // A bad/missing browser hint must never increase the ceiling or stop work.
    const limit = Number.isFinite(current.limit) ? Math.max(1, Math.min(3, Math.floor(current.limit))) : 1
    return { limit: Math.min(limit, adaptiveLimit), prefetch: current.prefetch }
  }

  function enqueue(job: Job) {
    job.state = 'queued'
    job.queuedAt = now()
    if (job.priority === 'visible') visible.push(job)
    else prefetch.push(job)
  }

  function removeQueued(job: Job) {
    const queue = job.priority === 'visible' ? visible : prefetch
    const index = queue.indexOf(job)
    if (index >= 0) queue.splice(index, 1)
  }

  function fail(job: Job, reason: unknown, cancelled = false) {
    job.state = 'done'
    if (cancelled) stats.jobsCancelled = add(stats.jobsCancelled)
    else stats.jobsFailed = add(stats.jobsFailed)
    if (job.timer !== undefined) clearTimer(job.timer)
    job.timer = undefined
    job.reject(reason)
  }

  function waitForRetry(job: Job, reason: unknown, retryAfter: string | null) {
    job.lastError = reason
    const elapsed = now() - job.firstStartedAt!
    if (job.attempts >= maxAttempts || elapsed >= maxElapsedMs) {
      fail(job, reason)
      return
    }

    const backoff = Math.min(10_000, 2000 * 2 ** Math.min(job.attempts - 1, 10))
    const serverDelay = retryAfterMs(retryAfter, now()) ?? 0
    const jitter = Math.floor(backoff * 0.25 * Math.min(1, Math.max(0, random())))
    const delay = Math.max(backoff, serverDelay) + jitter
    if (!Number.isFinite(delay) || delay > maxElapsedMs - elapsed) {
      // Give up rather than violating Retry-After or retaining an unbounded timer.
      fail(job, reason)
      return
    }

    job.state = 'waiting'
    stats.retriesScheduled = add(stats.retriesScheduled)
    job.timer = setTimer(() => {
      if (job.state !== 'waiting') return
      job.timer = undefined
      enqueue(job)
      pump()
    }, delay)
  }

  function onPressure() {
    stats.pressureEvents = add(stats.pressureEvents)
    adaptiveLimit = Math.max(1, currentBudget().limit - 1)
    consecutiveSuccesses = 0
  }

  function onSuccess() {
    if (++consecutiveSuccesses >= 6) {
      adaptiveLimit = Math.min(3, adaptiveLimit + 1)
      consecutiveSuccesses = 0
    }
  }

  // Cancellation can mutate the job while the request is awaiting I/O.
  function isDone(job: Job) { return job.state === 'done' }

  async function start(job: Job) {
    job.state = 'active'
    job.preempted = false
    const controller = new AbortController()
    job.controller = controller
    const wait = Math.max(0, now() - job.queuedAt)
    stats.queueWaitSamples = add(stats.queueWaitSamples)
    stats.queueWaitTotalMs = add(stats.queueWaitTotalMs, wait)
    if (Number.isFinite(wait)) {
      stats.queueWaitMaxMs = Math.max(stats.queueWaitMaxMs, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(wait)))
    }
    stats.requestsStarted = add(stats.requestsStarted)
    job.firstStartedAt ??= now()
    job.attempts++
    active.add(job)
    let timedOut = false
    let onAbort = () => {}
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(abortError())
      controller.signal.addEventListener('abort', onAbort, { once: true })
    })
    const timeout = setTimer(() => {
      if (controller.signal.aborted) return
      timedOut = true
      stats.requestsTimedOut = add(stats.requestsTimedOut)
      controller.abort()
    }, requestTimeoutMs)
    try {
      // The separate abort promise releases the slot even if a transport fails
      // to settle after abort; late transport results cannot complete the job.
      const result = await Promise.race([options.request(job.path, controller.signal), aborted])
      if (isDone(job) || job.preempted) return
      if (result.blob) {
        onSuccess()
        stats.jobsSucceeded = add(stats.jobsSucceeded)
        job.state = 'done'
        job.resolve(result.blob)
      } else {
        waitForRetry(job, new Error('Thumbnail still pending'), result.retryAfter)
      }
    } catch (error) {
      if (isDone(job) || job.preempted) return
      if (timedOut) {
        onPressure()
        waitForRetry(job, new Error('Thumbnail request timed out'), null)
      } else if (!isTransient(error)) {
        fail(job, error)
      } else {
        onPressure()
        waitForRetry(job, error, errorRetryAfter(error))
      }
    } finally {
      clearTimer(timeout)
      controller.signal.removeEventListener('abort', onAbort)
      active.delete(job)
      job.controller = undefined
      if (job.state !== 'done' && job.preempted) {
        // Aborted speculation is not a failed attempt, and must be requeued
        // even if it was promoted while abort was in flight.
        job.attempts--
        if (job.attempts === 0) job.firstStartedAt = undefined
        enqueue(job)
      }
      pump()
    }
  }

  function preempt(job: Job) {
    if (job.state !== 'active' || job.preempted) return
    job.preempted = true
    job.controller?.abort()
  }

  function pump() {
    const { limit, prefetch: allowPrefetch } = currentBudget()
    const speculative = [...active].filter(job => job.state === 'active' && job.priority === 'prefetch' && !job.preempted)
    const prefetchLimit = allowPrefetch ? Math.max(1, limit - 1) : 0
    // Reclaim speculative requests when the device budget drops or visible
    // work arrives. Wait for abort to settle before reusing their network slot.
    for (const job of speculative.slice(prefetchLimit)) preempt(job)
    const aborting = [...active].filter(job => job.preempted).length
    const spare = Math.max(0, limit - active.size)
    let needed = Math.max(0, visible.length - spare - aborting)
    for (const job of speculative) {
      if (!needed) break
      if (!job.preempted) { preempt(job); needed-- }
    }

    while (active.size < limit) {
      let job = visible.shift()
      if (!job && allowPrefetch) {
        const activePrefetch = [...active].filter(item => item.priority === 'prefetch').length
        if (activePrefetch < prefetchLimit) job = prefetch.shift()
      }
      if (!job) break
      if (job.firstStartedAt !== undefined && now() - job.firstStartedAt >= maxElapsedMs) {
        fail(job, job.lastError ?? new Error('Thumbnail retry timed out'))
        continue
      }
      void start(job)
    }
  }

  if (options.observeNetwork) connectionInfo()?.addEventListener?.('change', pump)

  function schedule(path: string, priority: ThumbnailPriority) {
    let resolve!: (blob: Blob) => void
    let reject!: (reason: unknown) => void
    const ready = new Promise<Blob>((accept, decline) => { resolve = accept; reject = decline })
    const job: Job = { path, priority, state: 'queued', queuedAt: now(), attempts: 0, preempted: false, resolve, reject }
    enqueue(job)
    pump()
    return {
      ready,
      cancel() {
        if (job.state === 'done') return
        if (job.state === 'queued') removeQueued(job)
        job.controller?.abort()
        fail(job, abortError(), true)
        pump()
      },
      promote() {
        if (job.state === 'done' || job.priority === 'visible') return
        if (job.state === 'queued') {
          removeQueued(job)
          job.priority = 'visible'
          // Keep the original queuedAt: promotion must not erase queue wait.
          visible.push(job)
        } else {
          job.priority = 'visible'
        }
        pump()
      },
    }
  }

  return {
    schedule,
    refreshBudget: pump,
    stats: (): ThumbnailSchedulerStats => ({
      ...stats, active: active.size, queuedVisible: visible.length, queuedPrefetch: prefetch.length,
    }),
  }
}
