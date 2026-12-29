import { z } from 'zod'
import { renewalProgress } from '../workers/progress.js'

const MAX_REPORTS = 1024
const FRESH_MS = 35_000
const PERCENT = 100
const SECOND_MS = 1000
const stage = z.union([
  z.strictObject({ name: z.enum(['processing', 'encoding', 'hashing', 'finishing']) }),
  z.strictObject({ name: z.enum(['download', 'remuxing', 'upload']), bytes: z.int().nonnegative(), bytesPerSecond: z.int().positive().optional() }),
])
const renewal = z.object({ stage: stage.optional() }).catchall(z.unknown())
type Report = z.infer<typeof stage>
type ActiveJob = { id: string; leaseHash: string | null; status: string; leaseExpiresAt: Date | null; originalBytes: bigint; outputBytes: bigint | null }
// WHY: Stage samples are ephemeral, not job state. A restart or a different API instance simply loses the sample until renewal.
const reports = new Map<string, { hash: string; at: number; value: Report }>()

export function parseRenewal(body: unknown) {
  const { stage: value, ...measurements } = renewal.parse(body ?? {})
  return { value, progress: renewalProgress(measurements) }
}

export function recordStage(id: string, { hash, value }: { hash: string; value?: Report }) {
  reports.delete(id)
  if (!value) return
  if (reports.size >= MAX_REPORTS) {
    const oldest = reports.keys().next().value
    if (oldest !== undefined) reports.delete(oldest)
  }
  reports.set(id, { hash, at: Date.now(), value })
}

export function activeStage(job: ActiveJob, now = Date.now()) {
  const report = reports.get(job.id)
  if (!report || job.status !== 'leased' || report.hash !== job.leaseHash ||
    (job.leaseExpiresAt?.getTime() ?? 0) <= now || now - report.at > FRESH_MS) return {}
  const { value } = report
  if (!('bytes' in value)) return { stage: value.name }
  return transferProgress(value, { job, age: now - report.at })
}

function transferProgress(value: Extract<Report, { bytes: number }>, { job, age }: { job: ActiveJob; age: number }) {
  const total = Number(value.name === 'upload' ? job.outputBytes : job.originalBytes)
  if (!Number.isSafeInteger(total) || total <= 0 || value.bytes > total) return {}
  const remaining = value.bytesPerSecond === undefined ? 0 :
    (total - value.bytes) / value.bytesPerSecond - age / SECOND_MS
  return { stage: value.name, transferredBytes: String(value.bytes), bytesPerSecond: value.bytesPerSecond,
    progressPercent: Math.floor(value.bytes / total * PERCENT), etaSeconds: remaining > 0 ? Math.ceil(remaining) : null }
}
