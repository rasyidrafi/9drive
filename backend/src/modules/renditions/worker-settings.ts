import { setting, type RenditionKind } from './queue.js'

const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
const DEFAULT_ATTEMPTS = 3
const MIN_ATTEMPTS = 1
const MAX_ATTEMPTS = 20
const MIN_TIMEOUT_MS = 100
const MAX_TIMEOUT_MS = DAY_MS
const DEFAULT_IMAGE_TIMEOUT_MS = 120_000
const DEFAULT_VIDEO_TIMEOUT_MS = 7_200_000
const MAX_JOB_BYTES = 2_199_023_255_552 // DESIGN: 2 TiB.
const DEFAULT_IMAGE_JOB_BYTES = 536_870_912 // DESIGN: 512 MiB.
const DEFAULT_VIDEO_JOB_BYTES = 45_097_156_608 // DESIGN: 10 GiB source plus 32 GiB output.
const RETRY_BASE_DEFAULT_MS = 30_000
const RETRY_BASE_MIN_MS = 100
const MAX_RETRY_DELAY_MS = HOUR_MS
const CLEANUP_INTERVAL_DEFAULT_MS = 300_000
const BACKFILL_INTERVAL_DEFAULT_MS = 30_000
const MIN_INTERVAL_MS = 1_000
const MAX_INTERVAL_MS = DAY_MS
const POLL_DEFAULT_MS = 2_000
const POLL_MIN_MS = 100
const POLL_MAX_MS = MINUTE_MS
const LOCK_STALE_DEFAULT_MS = MINUTE_MS
const LOCK_STALE_MIN_MS = 15_000
const LOCK_STALE_MAX_MS = HOUR_MS
export const DIRECT_PREFIX_SIZE = 2_097_152 // DESIGN: 2 MiB.
export const DIRECT_PREFIX_BYTES = BigInt(DIRECT_PREFIX_SIZE)

export function attemptsLimit(): number {
  return setting('RENDITION_MAX_ATTEMPTS', {
    fallback: DEFAULT_ATTEMPTS,
    min: MIN_ATTEMPTS,
    max: MAX_ATTEMPTS,
  })
}

export function timeoutMs(kind: RenditionKind): number {
  return kind === 'image'
    ? setting('RENDITION_IMAGE_TIMEOUT_MS', {
        fallback: DEFAULT_IMAGE_TIMEOUT_MS,
        min: MIN_TIMEOUT_MS,
        max: MAX_TIMEOUT_MS,
      })
    : setting('RENDITION_VIDEO_TIMEOUT_MS', {
        fallback: DEFAULT_VIDEO_TIMEOUT_MS,
        min: MIN_TIMEOUT_MS,
        max: MAX_TIMEOUT_MS,
      })
}

export function jobLimit(kind: RenditionKind): number {
  return kind === 'image'
    ? setting('RENDITION_IMAGE_MAX_JOB_BYTES', {
        fallback: DEFAULT_IMAGE_JOB_BYTES,
        min: 1,
        max: MAX_JOB_BYTES,
      })
    : setting('RENDITION_VIDEO_MAX_JOB_BYTES', {
        fallback: DEFAULT_VIDEO_JOB_BYTES,
        min: 1,
        max: MAX_JOB_BYTES,
      })
}

export function retryAvailableAt(attempts: number): number {
  const base = setting('RENDITION_RETRY_BASE_MS', {
    fallback: RETRY_BASE_DEFAULT_MS,
    min: RETRY_BASE_MIN_MS,
    max: MAX_RETRY_DELAY_MS,
  })
  return Date.now() + Math.min(base * 2 ** Math.max(0, attempts - 1), MAX_RETRY_DELAY_MS)
}

export function cleanupIntervalMs(): number {
  return setting('RENDITION_CLEANUP_INTERVAL_MS', {
    fallback: CLEANUP_INTERVAL_DEFAULT_MS,
    min: MIN_INTERVAL_MS,
    max: MAX_INTERVAL_MS,
  })
}

export function backfillIntervalMs(): number {
  return setting('RENDITION_BACKFILL_INTERVAL_MS', {
    fallback: BACKFILL_INTERVAL_DEFAULT_MS,
    min: MIN_INTERVAL_MS,
    max: MAX_INTERVAL_MS,
  })
}

export function pollMs(): number {
  return setting('RENDITION_POLL_MS', {
    fallback: POLL_DEFAULT_MS,
    min: POLL_MIN_MS,
    max: POLL_MAX_MS,
  })
}

export function staleWorkerLockMs(): number {
  return setting('RENDITION_WORKER_LOCK_STALE_MS', {
    fallback: LOCK_STALE_DEFAULT_MS,
    min: LOCK_STALE_MIN_MS,
    max: LOCK_STALE_MAX_MS,
  })
}
