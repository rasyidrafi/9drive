import { z } from 'zod'

const MAX_ETA_SECONDS = 604_800
const FULL_PROGRESS = 100
const SECOND_MS = 1000
const renewal = z.strictObject({
  progressPercent: z.number().int().min(0).max(FULL_PROGRESS).nullish(),
  etaSeconds: z.number().int().positive().max(MAX_ETA_SECONDS).nullish(),
})

export function renewalProgress(body: unknown, now = new Date()) {
  const { progressPercent, etaSeconds } = renewal.parse(body ?? {})
  return {
    progressPercent: progressPercent ?? null,
    etaAt: etaSeconds == null ? null : new Date(now.getTime() + etaSeconds * SECOND_MS),
  }
}

type Report = { status: string; leaseExpiresAt: Date | null; progressPercent: number | null; etaAt: Date | null }

export function currentProgress(job: Report, now = Date.now()) {
  if (job.status !== 'leased' || !job.leaseExpiresAt || job.leaseExpiresAt.getTime() <= now) {
    return { progressPercent: null, etaSeconds: null }
  }
  const remaining = (job.etaAt?.getTime() ?? now) - now
  return { progressPercent: job.progressPercent, etaSeconds: remaining > 0 ? Math.ceil(remaining / SECOND_MS) : null }
}
