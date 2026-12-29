export type ThumbnailResponse = { blob: Blob | null; retryAfter: string | null }
export type Budget = { limit: number; prefetch: boolean }
export type Timer = ReturnType<typeof setTimeout>
export type RequestThumbnail = (path: string, signal: AbortSignal) => Promise<ThumbnailResponse>

export type SchedulerOptions = {
  request: RequestThumbnail
  requestReady?: RequestThumbnail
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

export type ResolvedSchedulerOptions = {
  budget: () => Budget
  now: () => number
  random: () => number
  setTimer: (callback: () => void, delay: number) => Timer
  clearTimer: (timer: Timer) => void
  maxAttempts: number
  maxElapsedMs: number
  requestTimeoutMs: number
}

type Connection = {
  effectiveType?: string
  saveData?: boolean
  addEventListener?: (type: string, listener: () => void) => void
}

function connectionInfo() {
  return typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { connection?: Connection }).connection
}

// WHY: Direct GETs occupy separate storage connections. Reserve capacity for the visible row.
const REQUEST_CEILING = 8
const LOW_MEMORY_GB = 4
const MS_PER_SECOND = 1000
const RETRYABLE_STATUS = { timeout: 408, tooEarly: 425, rateLimited: 429, internal: 500, badGateway: 502, unavailable: 503, gatewayTimeout: 504 }
const START_BACKOFF_MS = 2000
const MAX_BACKOFF_MS = 10_000
const BACKOFF_JITTER = 0.25
const SUCCESSES_TO_RECOVER = 6
const MAX_ATTEMPTS = 30
const MAX_ELAPSED_MS = 300_000
const REQUEST_TIMEOUT_MS = 30_000
const MAX_BACKOFF_EXPONENT = 10

function isConstrained(connection: Connection | undefined) {
  return Boolean(connection?.saveData) || connection?.effectiveType === '2g' || connection?.effectiveType === 'slow-2g'
}

export function deviceBudget(): Budget {
  if (typeof navigator === 'undefined') return { limit: REQUEST_CEILING, prefetch: true }
  const connection = connectionInfo()
  if (isConstrained(connection)) return { limit: 1, prefetch: false }
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory
  const limited = connection?.effectiveType === '3g' || (memory !== undefined && memory < LOW_MEMORY_GB) || navigator.hardwareConcurrency <= 2
  return { limit: limited ? 2 : REQUEST_CEILING, prefetch: true }
}

export function observeNetworkChanges(listener: () => void): void {
  connectionInfo()?.addEventListener?.('change', listener)
}

export function resolveSchedulerOptions(options: SchedulerOptions): ResolvedSchedulerOptions {
  return {
    budget: options.budget ?? deviceBudget,
    now: options.now ?? Date.now,
    random: options.random ?? Math.random,
    setTimer: options.setTimer ?? setTimeout,
    clearTimer: options.clearTimer ?? clearTimeout,
    maxAttempts: options.maxAttempts ?? MAX_ATTEMPTS,
    maxElapsedMs: options.maxElapsedMs ?? MAX_ELAPSED_MS,
    requestTimeoutMs: options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
  }
}

type AttemptWatch = { aborted: Promise<never>; didTimeOut: () => boolean; dispose(): void }

type AttemptWatchOptions = {
  setTimer: ResolvedSchedulerOptions['setTimer']
  clearTimer: ResolvedSchedulerOptions['clearTimer']
  requestTimeoutMs: number
  onTimeout: () => void
}

export function abortError(): DOMException {
  return new DOMException('Thumbnail request cancelled', 'AbortError')
}

export function watchAttemptAbort(controller: AbortController, {
  setTimer, clearTimer, requestTimeoutMs, onTimeout,
}: AttemptWatchOptions): AttemptWatch {
  let timedOut = false
  let onAbort!: () => void
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortError())
    controller.signal.addEventListener('abort', onAbort, { once: true })
  })
  const timeout = setTimer(() => {
    if (controller.signal.aborted) return
    timedOut = true
    onTimeout()
    controller.abort()
  }, requestTimeoutMs)
  return {
    aborted,
    didTimeOut: () => timedOut,
    dispose() {
      clearTimer(timeout)
      controller.signal.removeEventListener('abort', onAbort)
    },
  }
}

export class NetworkBudget {
  private adaptiveLimit = REQUEST_CEILING
  private consecutiveSuccesses = 0
  private readonly readBudget: () => Budget

  constructor(readBudget: () => Budget) {
    this.readBudget = readBudget
  }

  current(): Budget {
    const current = this.readBudget()
    // WHY: Unreliable browser hints must not increase the ceiling or stall visible work.
    const limit = Number.isFinite(current.limit) ? Math.max(1, Math.min(REQUEST_CEILING, Math.floor(current.limit))) : 1
    return { limit: Math.min(limit, this.adaptiveLimit), prefetch: current.prefetch }
  }

  pressure(): void {
    this.adaptiveLimit = Math.max(1, this.current().limit - 1)
    this.consecutiveSuccesses = 0
  }

  success(): void {
    if (++this.consecutiveSuccesses >= SUCCESSES_TO_RECOVER) {
      this.adaptiveLimit = Math.min(REQUEST_CEILING, this.adaptiveLimit + 1)
      this.consecutiveSuccesses = 0
    }
  }
}

function retryAfterMs(value: string | null | undefined, now: number): number | null {
  if (value == null || value === '') return null
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * MS_PER_SECOND
  const date = Date.parse(trimmed)
  return Number.isNaN(date) ? null : Math.max(0, date - now)
}

export function isTransientError(error: unknown): boolean {
  if (error instanceof TypeError) return true // WHY: Fetch reports network failures as TypeError.
  if (typeof error !== 'object' || error === null || !('status' in error)) return false
  return Object.values(RETRYABLE_STATUS).includes(Number(error.status))
}

export function errorRetryAfter(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('retryAfter' in error)) return null
  return typeof error.retryAfter === 'string' ? error.retryAfter : null
}

type RetryDelayOptions = {
  attempts: number
  elapsed: number
  currentTime: () => number
  random: () => number
  retryAfter: string | null
  maxAttempts: number
  maxElapsedMs: number
}

export function retryDelayMs({
  attempts, elapsed, currentTime, random, retryAfter, maxAttempts, maxElapsedMs,
}: RetryDelayOptions): number | null {
  if (attempts >= maxAttempts || elapsed >= maxElapsedMs) return null
  const backoff = Math.min(MAX_BACKOFF_MS, START_BACKOFF_MS * 2 ** Math.min(attempts - 1, MAX_BACKOFF_EXPONENT))
  const serverDelay = retryAfterMs(retryAfter, currentTime()) ?? 0
  const jitter = Math.floor(backoff * BACKOFF_JITTER * Math.min(1, Math.max(0, random())))
  const delay = Math.max(backoff, serverDelay) + jitter
  if (!Number.isFinite(delay) || delay > maxElapsedMs - elapsed) {
    // WHY: Giving up respects Retry-After without retaining an unbounded timer.
    return null
  }
  return delay
}
