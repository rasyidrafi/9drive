export const QUOTA_AUDIT_BATCH = 1
export const QUOTA_SCAN_TIMEOUT_MS = 120_000
const LEASE_SETTLEMENT_GRACE_MS = 60_000
// WHY: A lease outlives the scan timeout so a timed-out scan settles its cooldown before another worker can claim it.
export const QUOTA_SCAN_LEASE_MS = QUOTA_SCAN_TIMEOUT_MS + LEASE_SETTLEMENT_GRACE_MS
export const QUOTA_DIRTY_RETRY_MS = 120_000
export const QUOTA_FAILURE_BASE_MS = 300_000
export const QUOTA_FAILURE_MAX_MS = 3_600_000
const QUOTA_FAILURE_JITTER_FLOOR = 0.8
const QUOTA_FAILURE_JITTER_RANGE = 0.4
const QUOTA_FAILURE_MAX_EXPONENT = 30

export function quotaFailureDelayMs(failures: number, random: () => number = Math.random) {
  const exponent = Math.min(Math.max(failures - 1, 0), QUOTA_FAILURE_MAX_EXPONENT)
  const backoff = Math.min(QUOTA_FAILURE_MAX_MS, QUOTA_FAILURE_BASE_MS * 2 ** exponent)
  const jitter = QUOTA_FAILURE_JITTER_FLOOR + random() * QUOTA_FAILURE_JITTER_RANGE
  return Math.min(QUOTA_FAILURE_MAX_MS, Math.round(backoff * jitter))
}

export function quotaFailureNextCheck(failures: number, { settledAt, random }: { settledAt: Date; random?: () => number }) {
  return new Date(settledAt.getTime() + quotaFailureDelayMs(failures, random))
}

export function quotaRescheduleCheck(settledAt: Date) {
  return new Date(settledAt.getTime() + QUOTA_DIRTY_RETRY_MS)
}
