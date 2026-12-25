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

// Repairs are limited independently of normal upload/backfill work. The job
// row also stores a per-identity cooldown, so competing API processes cannot
// repeatedly regenerate the same corrupt output. The token bucket limits a
// mass outage's repair fan-out per process without retaining per-file state.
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

// Also used inside publication transactions: a committed upload/import and its
// job must become visible together. A crash cannot strand an accepted file.
type RepairObservation = { outputKey: string | null; updatedAt: Date }

export async function enqueueInTransaction(tx: Prisma.TransactionClient, file: QueueSource, priority: number, repair?: RepairObservation): Promise<MediaJob | null> {
  if (file.status !== 'active' || file.deletedAt != null) return null
  const task = taskFor(file.mimeType)
  if (!task) return null
  const policy = await tx.mediaPolicy.findUnique({ where: { userId: file.userId } })
  if (task === 'image.thumbnail' ? policy?.imageEnabled === false : policy?.videoEnabled === false) return null

  const identity = { fileId: file.id, task, sourceVersion: sourceVersion(file), profileVersion }
  // createMany/skipDuplicates uses the database unique key to settle races even
  // when multiple API processes publish or observe the same file at once.
  await tx.mediaJob.createMany({ data: [{ ...identity, userId: file.userId, priority }], skipDuplicates: true })
  const readLocked = async () => {
    // In MySQL REPEATABLE READ, an earlier policy read can establish a snapshot
    // before a competing insert commits. A locking read observes the latest
    // committed row even when our INSERT IGNORE just lost that race.
    const [row] = await tx.$queryRaw<MediaJob[]>`
      SELECT * FROM media_jobs WHERE fileId = ${identity.fileId} AND task = ${identity.task}
        AND sourceVersion = ${identity.sourceVersion} AND profileVersion = ${identity.profileVersion}
      FOR UPDATE
    `
    if (!row || row.userId !== file.userId) throw new Error('Media job was not created')
    return row
  }
  const job = await readLocked()

  if (repair && job.status === 'completed') {
    // Only reset the completion actually observed. A concurrent repair or new
    // publication must not lose a valid output or interrupt a live lease.
    // Do not spend a token on a stale observation. The row lock makes the
    // comparison and the transition atomic across API processes.
    if (job.outputKey !== repair.outputKey || job.updatedAt.getTime() !== repair.updatedAt.getTime() || !takeRepairToken()) return job
    await tx.mediaJob.updateMany({
      where: { id: job.id, status: 'completed', outputKey: repair.outputKey, updatedAt: repair.updatedAt },
      data: {
        // Publication uses the database clock for updatedAt. Using it here
        // avoids host-clock skew and bounds repeat repairs across processes;
        // older missing outputs can be repaired immediately.
        status: 'queued', priority: Math.max(job.priority, priority), attempt: 0,
        availableAt: new Date(job.updatedAt.getTime() + repairIntervalMs),
        workerId: null, leaseHash: null, leaseExpiresAt: null, errorCode: null, outputKey: null, outputBytes: null,
      },
    })
  } else if (job.status === 'queued' && job.priority < priority) {
    // A visible miss promotes an existing upload/backfill; never demote work.
    await tx.mediaJob.updateMany({ where: { id: job.id, status: 'queued', priority: { lt: priority } }, data: { priority } })
  } else {
    return job
  }
  return readLocked()
}

export function enqueue(file: QueueSource, priority: number, repair?: RepairObservation): Promise<MediaJob | null> {
  return workerTransaction(tx => enqueueInTransaction(tx, file, priority, repair))
}

type BackfillPolicy = Pick<Prisma.MediaPolicyGetPayload<object>, 'userId' | 'backfillCursor'>

async function backfillPage(policy: BackfillPolicy) {
  const files = await prisma.file.findMany({
    where: { userId: policy.userId, status: 'active', ...(policy.backfillCursor ? { id: { gt: policy.backfillCursor } } : {}) },
    orderBy: { id: 'asc' }, take: filesPerBatch,
  })
  // Advance the checkpoint only after every job in the page commits. Replays
  // after crashes and concurrent runners are safe because the key is unique.
  for (const file of files) await enqueue(file, 10)
  await prisma.mediaPolicy.updateMany({
    where: { userId: policy.userId, backfillActive: true, backfillCursor: policy.backfillCursor },
    data: { backfillCursor: files.at(-1)?.id ?? policy.backfillCursor, backfillActive: files.length === filesPerBatch },
  })
}

let userAfter: string | null = null
let running = false
let started = false

// One bounded turn is exported for deterministic recovery tests and tooling.
export async function runMediaQueueBatch(): Promise<void> {
  if (running) return
  running = true
  try {
    const policies = await prisma.mediaPolicy.findMany({
      where: { backfillActive: true, ...(userAfter ? { userId: { gt: userAfter } } : {}) },
      orderBy: { userId: 'asc' }, take: usersPerBatch, select: { userId: true, backfillCursor: true },
    })
    if (!policies.length) { userAfter = null; return }
    for (const policy of policies) {
      try {
        await backfillPage(policy)
      } catch {
        // A single bad owner cannot block all the other owners. The checkpoint
        // was not advanced, so this page is retried on the next round.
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
