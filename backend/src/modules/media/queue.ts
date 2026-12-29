import { imageFormats, videoFormats, profileVersion } from './profile.js'
import { workerTransaction } from '../workers/runtime.js'
import { performance } from 'node:perf_hooks'
import type { MediaJob, Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import type { MediaTask } from './types.js'
import { sourceVersion, type QueueSource } from './version.js'

const images = new Set<string>(imageFormats)
const videos = new Set<string>(videoFormats)
const filesPerBatch = 50
const usersPerBatch = 4
const intervalMs = 5_000
const BACKFILL_PRIORITY = 10

/* WHY: The token bucket bounds repair fan-out per process without per-file state; the job row bounds repeated repair across processes. */
const repairIntervalMs = 60_000
const repairBurst = 20
let repairTokens = repairBurst
let repairTokenTime = performance.now()

function takeRepairToken(): boolean {
  const now = performance.now()
  repairTokens = Math.min(repairBurst, repairTokens + Math.max(0, now - repairTokenTime) * repairBurst / repairIntervalMs)
  repairTokenTime = now
  if (repairTokens < 1) return false
  repairTokens--
  return true
}

export function taskFor(mime: string): MediaTask | null {
  const type = mime.toLowerCase()
  if (images.has(type)) return 'image.thumbnail'
  if (videos.has(type)) return 'video.thumbnail'
  return null
}

type RepairObservation = { outputKey: string | null; updatedAt: Date }
type EnqueueOptions = { file: QueueSource; priority: number; repair?: RepairObservation }
type JobIdentity = Pick<MediaJob, 'fileId' | 'task' | 'sourceVersion' | 'profileVersion' | 'userId'>

async function readOwnedJobForUpdate(tx: Prisma.TransactionClient, identity: JobIdentity): Promise<MediaJob> {
  /* WHY: A locking read sees the winner of INSERT IGNORE even after a policy read established an older MySQL snapshot. */
  const row = (await tx.$queryRaw<MediaJob[]>`
    SELECT * FROM media_jobs WHERE fileId = ${identity.fileId} AND task = ${identity.task}
      AND sourceVersion = ${identity.sourceVersion} AND profileVersion = ${identity.profileVersion}
    FOR UPDATE
  `).at(0)
  if (row == null || row.userId !== identity.userId) throw new Error('Media job was not created')
  return row
}

async function repairCompletedJob(tx: Prisma.TransactionClient, { job, priority, repair }: { job: MediaJob; priority: number; repair: RepairObservation }): Promise<boolean> {
  /* WHY: Spend a repair token only for the observed completion, while holding the row lock. */
  if (job.outputKey !== repair.outputKey || job.updatedAt.getTime() !== repair.updatedAt.getTime() || !takeRepairToken()) return false
  await tx.mediaJob.updateMany({
    where: { id: job.id, status: 'completed', outputKey: repair.outputKey, updatedAt: repair.updatedAt },
    data: {
      /* WHY: Publication uses database time; the cooldown avoids host skew and allows immediate repair of older output. */
      status: 'queued', priority: Math.max(job.priority, priority), attempt: 0,
      availableAt: new Date(job.updatedAt.getTime() + repairIntervalMs),
      workerId: null, leaseHash: null, leaseExpiresAt: null, errorCode: null, outputKey: null, outputBytes: null,
    },
  })
  return true
}

/* WHY: Upload/import publication and enqueue must commit together so a crash cannot strand an accepted file. */
export async function enqueueInTransaction(tx: Prisma.TransactionClient, options: EnqueueOptions): Promise<MediaJob | null> {
  return await enqueueOwnedJob(tx, options)
}

async function queueTask(tx: Prisma.TransactionClient, file: QueueSource): Promise<MediaTask | null> {
  if (file.provider !== 's3' || file.status !== 'active' || file.deletedAt != null) return null
  const task = taskFor(file.mimeType)
  if (!task) return null
  const policy = await tx.mediaPolicy.findUnique({ where: { userId: file.userId } })
  if (task === 'image.thumbnail' ? policy?.imageEnabled === false : policy?.videoEnabled === false) return null
  return task
}

async function enqueueOwnedJob(tx: Prisma.TransactionClient, { file, priority, repair }: EnqueueOptions): Promise<MediaJob | null> {
  const task = await queueTask(tx, file)
  if (task === null) return null
  const identity = { fileId: file.id, task, sourceVersion: sourceVersion(file), profileVersion, userId: file.userId }
  await tx.mediaJob.createMany({ data: [{ ...identity, priority }], skipDuplicates: true })
  const job = await readOwnedJobForUpdate(tx, identity)

  if (repair && job.status === 'completed') {
    if (!await repairCompletedJob(tx, { job, priority, repair })) return job
  } else if (job.status === 'queued' && job.priority < priority) {
    await tx.mediaJob.updateMany({ where: { id: job.id, status: 'queued', priority: { lt: priority } }, data: { priority } })
  } else {
    return job
  }
  return await readOwnedJobForUpdate(tx, identity)
}

export function enqueue(options: EnqueueOptions): Promise<MediaJob | null> {
  return workerTransaction(tx => enqueueOwnedJob(tx, options))
}

type BackfillPolicy = Pick<Prisma.MediaPolicyGetPayload<object>, 'userId' | 'backfillCursor'>

async function backfillPage(policy: BackfillPolicy) {
  const files = await prisma.file.findMany({
    where: { userId: policy.userId, provider: 's3', status: 'active', ...(policy.backfillCursor != null && policy.backfillCursor !== '' ? { id: { gt: policy.backfillCursor } } : {}) },
    orderBy: { id: 'asc' }, take: filesPerBatch,
  })
  const published = await prisma.mediaJob.findMany({
    where: { userId: policy.userId, fileId: { in: files.map(file => file.id) }, status: 'completed', outputKey: { not: null } },
    select: { fileId: true, task: true, sourceVersion: true },
  })
  const ready = new Set(published.map(job => JSON.stringify([job.fileId, job.task, job.sourceVersion])))
  /* WHY: Keep the completion independent of worker profile, and move the cursor only after all writes commit. */
  for (const file of files) {
    if (!ready.has(JSON.stringify([file.id, taskFor(file.mimeType), sourceVersion(file)]))) await enqueue({ file, priority: BACKFILL_PRIORITY })
  }
  await prisma.mediaPolicy.updateMany({
    where: { userId: policy.userId, backfillActive: true, backfillCursor: policy.backfillCursor },
    data: { backfillCursor: files.at(-1)?.id ?? policy.backfillCursor, backfillActive: files.length === filesPerBatch },
  })
}

let userAfter: string | null = null
let running = false
let started = false

export async function runMediaQueueBatch(): Promise<void> {
  if (running) return
  running = true
  try {
    const policies = await prisma.mediaPolicy.findMany({
      where: { backfillActive: true, ...(userAfter != null && userAfter !== '' ? { userId: { gt: userAfter } } : {}) },
      orderBy: { userId: 'asc' }, take: usersPerBatch, select: { userId: true, backfillCursor: true },
    })
    if (!policies.length) { userAfter = null; return }
    for (const policy of policies) {
      try {
        await backfillPage(policy)
      } catch {
        /* WHY: Other owners can progress; the failed owner's unchanged checkpoint is retried next round. */
        console.warn('[media] backfill page failed')
      } finally {
        userAfter = policy.userId
      }
    }
  } finally {
    running = false
  }
}

export function startMediaQueue(): void {
  if (started) return
  started = true
  const tick = () => { void runMediaQueueBatch().catch(() => console.warn('[media] queue sweep failed')) }
  tick()
  setInterval(tick, intervalMs).unref()
}
