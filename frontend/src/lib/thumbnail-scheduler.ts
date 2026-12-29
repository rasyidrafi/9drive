import {
  NetworkBudget,
  abortError,
  errorRetryAfter,
  isTransientError,
  observeNetworkChanges,
  resolveSchedulerOptions,
  retryDelayMs,
  watchAttemptAbort,
  type RequestThumbnail,
  type ResolvedSchedulerOptions,
  type SchedulerOptions,
  type Timer,
} from './thumbnail-scheduler-policy.ts'

export type ThumbnailPriority = 'visible' | 'prefetch'
export type ThumbnailScheduleRequest = { path: string; priority: ThumbnailPriority; readyOnly?: boolean; request?: RequestThumbnail }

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
  queuedCold: number
}

type Job = {
  path: string
  priority: ThumbnailPriority
  state: 'queued' | 'coldqueued' | 'active' | 'waiting' | 'done'
  queuedAt: number
  attempts: number
  firstStartedAt?: number
  lastError?: unknown
  controller?: AbortController
  readyOnly: boolean
  request?: RequestThumbnail
  cold: boolean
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
  private readonly coldQueue: Job[] = []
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

  private enqueueCold(job: Job) {
    job.state = 'coldqueued'
    job.queuedAt = this.config.now()
    this.coldQueue.push(job)
  }

  private removeQueued(job: Job) {
    const queue = job.state === 'coldqueued' ? this.coldQueue : this.queues[job.priority]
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
      if (job.cold) this.enqueueCold(job)
      else this.enqueue(job)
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

  private readyMiss(job: Job) {
    // WHY: A ready-only miss is a handoff to foreground work, not a poll/retry.
    job.readyOnly = false
    job.cold = true
    job.attempts = Math.max(0, job.attempts - 1)
    job.firstStartedAt = undefined
    this.enqueueCold(job)
  }

  private receive(job: Job, result: { blob: Blob | null; retryAfter: string | null }) {
    if (result.blob) {
      this.networkBudget.success()
      this.counters.jobsSucceeded = add(this.counters.jobsSucceeded)
      job.state = 'done'
      job.resolve(result.blob)
    } else if (job.readyOnly) this.readyMiss(job)
    else this.waitForRetry(job, { reason: new Error('Thumbnail still pending'), retryAfter: result.retryAfter })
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
      const request = job.readyOnly && this.options.requestReady ? this.options.requestReady : job.request ?? this.options.request
      const result = await Promise.race([request(job.path, controller.signal), attempt.aborted])
      if (!isInterrupted(job)) this.receive(job, result)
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
    if (job.cold) this.enqueueCold(job)
    else this.enqueue(job)
  }

  private activeColdCount() {
    return [...this.active].filter(job => job.cold && job.state === 'active').length
  }

  private takeVisibleReadyProbe() {
    const index = this.queues.visible.findIndex(job => job.readyOnly)
    return index < 0 ? undefined : this.queues.visible.splice(index, 1)[0]
  }

  private takePrefetch(prefetchLimit: number): Job | undefined {
    if (prefetchLimit === 0) return undefined
    const activePrefetch = [...this.active].filter(item => item.priority === 'prefetch').length
    if (activePrefetch >= prefetchLimit) return undefined
    const index = this.queues.prefetch.findIndex(item => item.readyOnly)
    return index < 0 ? this.queues.prefetch.shift() : this.queues.prefetch.splice(index, 1)[0]
  }

  private takeVisibleCold(): Job | undefined {
    const index = this.coldQueue.findIndex(job => job.priority === 'visible')
    return index < 0 ? undefined : this.coldQueue.splice(index, 1)[0]
  }

  private takePrefetchCold(prefetchLimit: number): Job | undefined {
    if (prefetchLimit === 0) return undefined
    const activePrefetch = [...this.active].filter(job => job.priority === 'prefetch').length
    if (activePrefetch >= prefetchLimit) return undefined
    const index = this.coldQueue.findIndex(job => job.priority === 'prefetch')
    return index < 0 ? undefined : this.coldQueue.splice(index, 1)[0]
  }

  private takeNext(prefetchLimit: number): Job | undefined {
    const { visible } = this.queues
    const visibleJob = this.takeVisibleReadyProbe() ?? visible.shift()
    if (visibleJob) return visibleJob
    if (this.activeColdCount() === 0) {
      const visibleCold = this.takeVisibleCold()
      if (visibleCold) return visibleCold
    }
    const prefetchJob = this.takePrefetch(prefetchLimit)
    if (prefetchJob) return prefetchJob
    if (this.activeColdCount() > 0) return undefined
    return this.takePrefetchCold(prefetchLimit)
  }

  private expired(job: Job): boolean {
    return job.firstStartedAt !== undefined && this.config.now() - job.firstStartedAt >= this.config.maxElapsedMs
  }

  private reclaimSlots(limit: number, prefetchLimit: number) {
    const { active, queues: { visible } } = this
    const queuedVisibleCold = this.coldQueue.some(job => job.priority === 'visible')
    const activeVisibleCold = [...active].some(job => job.cold && job.priority === 'visible' && job.state === 'active')
    const runnableVisibleCold = queuedVisibleCold && !activeVisibleCold ? 1 : 0
    const speculative = [...active].filter(job => job.state === 'active' && job.priority === 'prefetch' && !job.preempted)
    if (runnableVisibleCold > 0) {
      for (const job of speculative) {
        if (job.cold) preempt(job)
      }
    }
    // WHY: Reclaim speculative slots for visible work without reusing them until abort settles.
    for (const job of speculative.slice(prefetchLimit)) preempt(job)
    const aborting = [...active].filter(job => job.preempted).length
    const spare = Math.max(0, limit - active.size)
    let needed = Math.max(0, visible.length + runnableVisibleCold - spare - aborting)
    for (const job of speculative) {
      if (needed === 0) break
      if (!job.preempted) { preempt(job); needed-- }
    }
  }

  readonly pump = () => {
    const { active } = this
    const { limit, prefetch: allowPrefetch } = this.networkBudget.current()
    const prefetchLimit = allowPrefetch ? Math.min(2, Math.max(1, limit - 1)) : 0
    this.reclaimSlots(limit, prefetchLimit)
    while (active.size < limit) {
      const job = this.takeNext(prefetchLimit)
      if (!job) break
      if (this.expired(job)) {
        this.fail(job, job.lastError ?? new Error('Thumbnail retry timed out'))
        continue
      }
      void this.start(job)
    }
  }

  readonly schedule = ({ path, priority, readyOnly = false, request }: ThumbnailScheduleRequest) => {
    const { now } = this.config
    let resolve!: (blob: Blob) => void
    let reject!: (reason: unknown) => void
    const ready = new Promise<Blob>((accept, decline) => { resolve = accept; reject = decline })
    const job: Job = {
      path, priority, request, state: 'queued', queuedAt: now(), attempts: 0,
      readyOnly: readyOnly && this.options.requestReady !== undefined,
      cold: false, preempted: false, resolve, reject,
    }
    this.enqueue(job)
    this.pump()
    return {
      ready,
      cancel: () => {
        if (job.state === 'done') return
        if (job.state === 'queued' || job.state === 'coldqueued') this.removeQueued(job)
        job.controller?.abort()
        this.counters.jobsCancelled = add(this.counters.jobsCancelled)
        this.rejectJob(job, abortError())
        this.pump()
      },
      promote: () => {
        if (job.state === 'done' || job.priority === 'visible') return
        const wasColdQueued = job.state === 'coldqueued'
        if (job.state === 'queued' || wasColdQueued) this.removeQueued(job)
        job.priority = 'visible'
        // WHY: Preserve the original queuedAt so promotion does not erase queue wait.
        if (job.state === 'queued') this.queues.visible.push(job)
        else if (wasColdQueued) this.coldQueue.push(job)
        this.pump()
      },
    }
  }

  readonly stats = (): ThumbnailSchedulerStats => ({
    ...this.counters,
    active: this.active.size,
    queuedVisible: this.queues.visible.length + this.coldQueue.filter(job => job.priority === 'visible').length,
    queuedPrefetch: this.queues.prefetch.length + this.coldQueue.filter(job => job.priority === 'prefetch').length,
    queuedCold: this.coldQueue.length,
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
