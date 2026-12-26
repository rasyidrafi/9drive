import {
  NetworkBudget,
  abortError,
  errorRetryAfter,
  isTransientError,
  observeNetworkChanges,
  resolveSchedulerOptions,
  retryDelayMs,
  watchAttemptAbort,
  type ResolvedSchedulerOptions,
  type SchedulerOptions,
  type Timer,
} from './thumbnail-scheduler-policy.ts'

export type ThumbnailPriority = 'visible' | 'prefetch'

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

function add(value: number, amount = 1) {
  return Math.min(Number.MAX_SAFE_INTEGER, value + (Number.isFinite(amount) ? Math.max(0, Math.floor(amount)) : 0))
}

class ThumbnailScheduler {
  private readonly config: ResolvedSchedulerOptions
  private readonly options: SchedulerOptions
  private readonly queues: Record<ThumbnailPriority, Job[]> = { visible: [], prefetch: [] }
  private readonly active = new Set<Job>()
  private readonly networkBudget: NetworkBudget
  // WHY: Aggregate stats avoid exposing request details or retaining samples.
  private readonly counters = {
    requestsStarted: 0, requestsTimedOut: 0, jobsSucceeded: 0, jobsFailed: 0, jobsCancelled: 0,
    retriesScheduled: 0, pressureEvents: 0, queueWaitSamples: 0, queueWaitTotalMs: 0, queueWaitMaxMs: 0,
  }

  constructor(options: SchedulerOptions) {
    this.options = options
    this.config = resolveSchedulerOptions(options)
    this.networkBudget = new NetworkBudget(this.config.budget)
    if (options.observeNetwork) observeNetworkChanges(this.pump)
  }

  private enqueue(job: Job) {
    const { now } = this.config
    job.state = 'queued'
    job.queuedAt = now()
    this.queues[job.priority].push(job)
  }

  private removeQueued(job: Job) {
    const queue = this.queues[job.priority]
    const index = queue.indexOf(job)
    if (index >= 0) queue.splice(index, 1)
  }

  private fail(job: Job, reason: unknown) {
    this.counters.jobsFailed = add(this.counters.jobsFailed)
    this.rejectJob(job, reason)
  }

  private rejectJob(job: Job, reason: unknown) {
    const { clearTimer } = this.config
    job.state = 'done'
    if (job.timer !== undefined) clearTimer(job.timer)
    job.timer = undefined
    job.reject(reason)
  }

  private waitForRetry(job: Job, { reason, retryAfter }: { reason: unknown; retryAfter: string | null }) {
    const { now, random, setTimer, maxAttempts, maxElapsedMs } = this.config
    job.lastError = reason
    const elapsed = job.firstStartedAt === undefined ? 0 : now() - job.firstStartedAt
    const delay = retryDelayMs({
      attempts: job.attempts, elapsed, currentTime: now, random, retryAfter, maxAttempts, maxElapsedMs,
    })
    if (delay === null) {
      this.fail(job, reason)
      return
    }

    job.state = 'waiting'
    this.counters.retriesScheduled = add(this.counters.retriesScheduled)
    job.timer = setTimer(() => {
      if (job.state !== 'waiting') return
      job.timer = undefined
      this.enqueue(job)
      this.pump()
    }, delay)
  }

  private onPressure() {
    this.counters.pressureEvents = add(this.counters.pressureEvents)
    this.networkBudget.pressure()
  }

  private recordStart(job: Job) {
    const { config: { now }, counters: stats } = this
    const wait = Math.max(0, now() - job.queuedAt)
    stats.queueWaitSamples = add(stats.queueWaitSamples)
    stats.queueWaitTotalMs = add(stats.queueWaitTotalMs, wait)
    if (Number.isFinite(wait)) {
      stats.queueWaitMaxMs = Math.max(stats.queueWaitMaxMs, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(wait)))
    }
    stats.requestsStarted = add(stats.requestsStarted)
    job.firstStartedAt ??= now()
    job.attempts++
  }

  private async start(job: Job) {
    job.state = 'active'
    job.preempted = false
    const controller = new AbortController()
    job.controller = controller
    this.recordStart(job)
    this.active.add(job)
    const attempt = watchAttemptAbort(controller, {
      setTimer: this.config.setTimer, clearTimer: this.config.clearTimer,
      requestTimeoutMs: this.config.requestTimeoutMs,
      onTimeout: () => { this.counters.requestsTimedOut = add(this.counters.requestsTimedOut) },
    })
    try {
      // WHY: Release the slot even when the transport does not settle on abort.
      const result = await Promise.race([this.options.request(job.path, controller.signal), attempt.aborted])
      if (isInterrupted(job)) return
      if (result.blob) {
        this.networkBudget.success()
        this.counters.jobsSucceeded = add(this.counters.jobsSucceeded)
        job.state = 'done'
        job.resolve(result.blob)
      } else {
        this.waitForRetry(job, { reason: new Error('Thumbnail still pending'), retryAfter: result.retryAfter })
      }
    } catch (error) {
      if (!isInterrupted(job)) this.handleError(job, { error, timedOut: attempt.didTimeOut() })
    } finally {
      attempt.dispose()
      this.release(job)
      this.pump()
    }
  }

  private handleError(job: Job, { error, timedOut }: { error: unknown; timedOut: boolean }) {
    if (!timedOut && !isTransientError(error)) return this.fail(job, error)
    this.onPressure()
    if (timedOut) this.waitForRetry(job, { reason: new Error('Thumbnail request timed out'), retryAfter: null })
    else this.waitForRetry(job, { reason: error, retryAfter: errorRetryAfter(error) })
  }

  private release(job: Job) {
    this.active.delete(job)
    job.controller = undefined
    if (job.state === 'done' || !job.preempted) return
    // WHY: Aborted speculation must not spend an attempt, even if promoted during abort.
    job.attempts--
    if (job.attempts === 0) job.firstStartedAt = undefined
    this.enqueue(job)
  }

  private reclaimSlots(limit: number, prefetchLimit: number) {
    const { active, queues: { visible } } = this
    const speculative = [...active].filter(job => job.state === 'active' && job.priority === 'prefetch' && !job.preempted)
    // WHY: Reclaim speculative slots for visible work without reusing them until abort settles.
    for (const job of speculative.slice(prefetchLimit)) preempt(job)
    const aborting = [...active].filter(job => job.preempted).length
    const spare = Math.max(0, limit - active.size)
    let needed = Math.max(0, visible.length - spare - aborting)
    for (const job of speculative) {
      if (needed === 0) break
      if (!job.preempted) { preempt(job); needed-- }
    }
  }

  readonly pump = () => {
    const { config: { now, maxElapsedMs }, active, queues: { visible, prefetch } } = this
    const { limit, prefetch: allowPrefetch } = this.networkBudget.current()
    const prefetchLimit = allowPrefetch ? Math.max(1, limit - 1) : 0
    this.reclaimSlots(limit, prefetchLimit)
    while (active.size < limit) {
      let job = visible.shift()
      if (!job && prefetchLimit > 0) {
        const activePrefetch = [...active].filter(item => item.priority === 'prefetch').length
        if (activePrefetch < prefetchLimit) job = prefetch.shift()
      }
      if (!job) break
      if (job.firstStartedAt !== undefined && now() - job.firstStartedAt >= maxElapsedMs) {
        this.fail(job, job.lastError ?? new Error('Thumbnail retry timed out'))
        continue
      }
      void this.start(job)
    }
  }

  readonly schedule = (path: string, priority: ThumbnailPriority) => {
    const { now } = this.config
    let resolve!: (blob: Blob) => void
    let reject!: (reason: unknown) => void
    const ready = new Promise<Blob>((accept, decline) => { resolve = accept; reject = decline })
    const job: Job = { path, priority, state: 'queued', queuedAt: now(), attempts: 0, preempted: false, resolve, reject }
    this.enqueue(job)
    this.pump()
    return {
      ready,
      cancel: () => {
        if (job.state === 'done') return
        if (job.state === 'queued') this.removeQueued(job)
        job.controller?.abort()
        this.counters.jobsCancelled = add(this.counters.jobsCancelled)
        this.rejectJob(job, abortError())
        this.pump()
      },
      promote: () => {
        if (job.state === 'done' || job.priority === 'visible') return
        if (job.state === 'queued') this.removeQueued(job)
        job.priority = 'visible'
        // WHY: Preserve the original queuedAt so promotion does not erase queue wait.
        if (job.state === 'queued') this.queues.visible.push(job)
        this.pump()
      },
    }
  }

  readonly stats = (): ThumbnailSchedulerStats => ({
    ...this.counters, active: this.active.size, queuedVisible: this.queues.visible.length, queuedPrefetch: this.queues.prefetch.length,
  })
}

function isInterrupted(job: Job) { return job.state === 'done' || job.preempted }

function preempt(job: Job) {
  if (job.state !== 'active' || job.preempted) return
  job.preempted = true
  job.controller?.abort()
}

export function createThumbnailScheduler(options: SchedulerOptions) {
  // WHY: The cache owns sharing; the scheduler owns only network tickets and cancellation.
  const scheduler = new ThumbnailScheduler(options)
  return { schedule: scheduler.schedule, refreshBudget: scheduler.pump, stats: scheduler.stats }
}
