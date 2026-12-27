import sharp from 'sharp'
import { z } from 'zod'
import { Prisma, type RegisteredWorker } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { decryptText } from '../../utils/crypto.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { classifyCloud, cloudConfigSchema } from './cloud.js'
import { leasedFrames } from './input-service.js'
import { allowsExecutor } from '../workers/executor-mode.js'
import { claimJob, actOnLease } from './job-service.js'
import { hierarchicalClassificationSchema } from './taxonomy/validate-result.js'
import { loadTaxonomy } from './taxonomy-repository.js'
import { issueToken, tokenHash } from './worker-auth.js'

export const cloudSchedules = z.enum(['0 * * * *', '0 */6 * * *', '0 2 * * *', '0 2 * * 0'])
const SIX_HOUR_INTERVAL = 6
const MINUTE_MS = 60_000
const SESSION_TTL_MINUTES = 50
const SESSION_TTL_MS = SESSION_TTL_MINUTES * MINUTE_MS
const SESSION_CLEANUP_MARGIN_MS = 120_000
const RUN_TIMEOUT_MS = SESSION_TTL_MS - SESSION_CLEANUP_MARGIN_MS
const MAX_JOBS_PER_RUN = 100
const TYPESAFE_IMAGE_SIDE_PX = 384
const JPEG_QUALITY = 92
const SCHEDULE_CHECK_INTERVAL_MS = 20_000

type CloudRun = { worker: RegisteredWorker; config: z.infer<typeof cloudConfigSchema>; signal: AbortSignal }
type CloudJob = NonNullable<Awaited<ReturnType<typeof claimJob>>>

export function readCloudSchedule(value: string) {
  const decoded: unknown = JSON.parse(decryptText(value))
  const { cron, config } = z.object({ cron: z.unknown(), config: z.unknown() }).parse(decoded)
  return { cron: cloudSchedules.parse(cron), config: cloudConfigSchema.parse(config) }
}

export function due(cron: string, now: Date) {
  if (now.getUTCMinutes() !== 0) return false
  const hour = now.getUTCHours()
  switch (cron) {
    case '0 * * * *': return true
    case '0 */6 * * *': return hour % SIX_HOUR_INTERVAL === 0
    case '0 2 * * *': return hour === 2
    case '0 2 * * 0': return hour === 2 && now.getUTCDay() === 0
    default: return false
  }
}

async function completeCloudJob({ worker, config, signal }: CloudRun, job: CloudJob) {
  if (job.task !== 'image.classification' || job.taxonomyVersion == null) throw new Error('Missing classification binding')
  const remaining = Date.parse(job.leaseExpiresAt) - Date.now()
  if (remaining <= 0) throw new Error('Cloud lease expired')
  const leaseSignal = AbortSignal.any([signal, AbortSignal.timeout(remaining)])
  const taxonomy = await loadTaxonomy(job.taxonomyVersion)
  const frames = await leasedFrames({ worker, id: job.id, leaseHash: tokenHash(job.leaseToken), signal: leaseSignal })
  if (frames?.length !== 1) throw new Error('Preview unavailable')
  const image = sharp(frames[0].encoded).flatten({ background: '#fff' })
  if (config.provider === 'typesafe') image.resize(TYPESAFE_IMAGE_SIDE_PX, TYPESAFE_IMAGE_SIDE_PX, { fit: 'contain', background: '#fff' })
  const jpeg = await image.jpeg({ quality: JPEG_QUALITY }).toBuffer()
  const result = hierarchicalClassificationSchema.parse(await classifyCloud(config, { image: jpeg, taxonomy, signal: leaseSignal }))
  leaseSignal.throwIfAborted()
  await actOnLease(worker, { id: job.id, rawToken: job.leaseToken, action: { kind: 'complete', result } })
}

async function settleFailedCloudJob(worker: RegisteredWorker, job: CloudJob) {
  try {
    await actOnLease(worker, { id: job.id, rawToken: job.leaseToken, action: { kind: 'fail', code: 'TEMPORARY', retryable: true } })
  } catch (error) {
    if (error instanceof HttpError && (error.status === HTTP.NOT_FOUND || error.status === HTTP.CONFLICT)) return
    throw error
  }
  throw new Error('Cloud job failed')
}

async function processCloudJobs(run: CloudRun) {
  for (let claimed = 0; claimed < MAX_JOBS_PER_RUN && !run.signal.aborted; claimed++) {
    const job = await claimJob(run.worker, run.signal)
    if (!job) break
    try {
      await completeCloudJob(run, job)
    } catch {
      await settleFailedCloudJob(run.worker, job)
    }
  }
}

async function runScheduledWorker(row: RegisteredWorker, { now, slot }: { now: Date; slot: Date }) {
  if (row.cloudConfig === null) return
  const { cron, config } = readCloudSchedule(row.cloudConfig)
  if (!due(cron, now)) return
  const sessionHash = tokenHash(issueToken())
  const sessionExpiresAt = new Date(now.getTime() + SESSION_TTL_MS)
  const reserved = await prisma.registeredWorker.updateMany({ where: { id: row.id, status: 'active', updatedAt: row.updatedAt, cloudLastRun: row.cloudLastRun },
    data: { sessionHash, sessionExpiresAt, cloudLastRun: slot, lastSeenAt: now, cloudError: null } })
  if (reserved.count === 0) return
  const worker = { ...row, sessionHash, sessionExpiresAt }
  const signal = AbortSignal.timeout(RUN_TIMEOUT_MS)
  let error = null
  try {
    await processCloudJobs({ worker, config, signal })
  } catch {
    error = 'Stopped after a failed job. Check provider settings, quota and image access.'
  } finally {
    await prisma.registeredWorker.updateMany({ where: { id: row.id, sessionHash }, data: { cloudError: error, sessionHash: null, sessionExpiresAt: null } })
  }
}

export async function runSchedules(now: Date) {
  if (!allowsExecutor(true)) return
  if (now.getUTCMinutes() !== 0) return
  const slot = new Date(Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS)
  const rows = await prisma.registeredWorker.findMany({ where: { managedKey: 'cloud', status: 'active', cloudConfig: { not: null }, compressionGrants: { equals: Prisma.DbNull },
    updatedAt: { lt: slot }, user: { role: 'admin', status: 'active' }, OR: [{ cloudLastRun: null }, { cloudLastRun: { lt: slot } }] } })
  const runs = await Promise.allSettled(rows.map(row => runScheduledWorker(row, { now, slot })))
  if (runs.some(run => run.status === 'rejected')) throw new Error('Schedule check failed')
}

export function startCloudScheduler() {
  const tick = () => void runSchedules(new Date()).catch(() => console.warn('Cloud schedule check failed'))
  tick()
  setInterval(tick, SCHEDULE_CHECK_INTERVAL_MS).unref()
}
