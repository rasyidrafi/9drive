import { recordCaptureMetadata } from '../files/capture-date.js'
import { recordMediaDimensions } from '../files/media-dimensions.js'
import type { MediaDimensions } from '../media-frames/dimensions.js'
import { promises as fs, type Dir } from 'node:fs'
import path from 'node:path'
import { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { maxResultBytes as MAX_BYTES, profileVersion } from './profile.js'
import { taskFor } from './queue.js'
import { checkLease, resetFailures } from './scheduler.js'
import { directory, hasErrno, outputName, requireOutputSpace, unavailable, writeOutput } from './storage-files.js'
import { invalidResult, validate } from './storage-webp.js'
import { leaseDigest, type WorkerIdentity } from './types.js'
import { sourceVersion } from './version.js'

export { readOutput } from './storage-files.js'

const STALE_MS = 3_600_000
const CLEANUP_INTERVAL_MS = 300_000
const CLEANUP_BATCH = 200
const STORAGE_RETRY_SECONDS = 60
const TX_OPTIONS = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 10_000, timeout: 30_000 }

type Lease = { worker: WorkerIdentity; id: string; lease: string }
type Job = Awaited<ReturnType<typeof checkLease>>

function staleLease(): HttpError {
  return new HttpError(HTTP.CONFLICT, 'MEDIA_LEASE_STALE', 'Media lease is no longer valid.')
}

// WHY: An outage should not consume an attempt. Returning the fenced lease also makes a later failure report stale.
async function postponeForStorage({ worker, id, lease }: Lease): Promise<void> {
  await prisma.$transaction(async tx => {
    await checkLease(tx, { worker, id, lease })
    // WHY: The lease may expire after checkLease; check expiry atomically using the database clock.
    await tx.$executeRaw`
      UPDATE media_jobs SET status = 'queued', attempt = GREATEST(attempt - 1, 0),
        availableAt = TIMESTAMPADD(SECOND, ${STORAGE_RETRY_SECONDS}, UTC_TIMESTAMP(3)),
        workerId = NULL, leaseHash = NULL, leaseExpiresAt = NULL,
        errorCode = 'STORAGE_UNAVAILABLE', updatedAt = UTC_TIMESTAMP(3)
      WHERE id = ${id} AND status = 'leased' AND workerId = ${worker.id}
        AND leaseHash = ${leaseDigest(lease)} AND leaseExpiresAt > UTC_TIMESTAMP(3)
    `
  }, TX_OPTIONS)
}

function samePublication(job: Job, initial: Job): boolean {
  return job.fileId === initial.fileId && job.userId === initial.userId && job.task === initial.task &&
    job.sourceVersion === initial.sourceVersion && job.profileVersion === profileVersion
}

async function commitPublication(
  { worker, id, lease }: Lease,
  { dir, data, initial }: { dir: string; data: Buffer; initial: Job },
): Promise<void> {
  await prisma.$transaction(async tx => {
    // WHY: Scheduler lock order fences worker grants/status and prevents source replacement or deletion until commit.
    const job = await checkLease(tx, { worker, id, lease })
    if (!samePublication(job, initial)) throw staleLease()
    const key = await writeOutput(dir, { id, data })
    // WHY: A slow flush can outlast the lease; repeat the checks and fence the update with the database clock.
    await checkLease(tx, { worker, id, lease })
    const updated = await tx.$executeRaw`
      UPDATE media_jobs SET status = 'completed', completedAt = UTC_TIMESTAMP(3), outputKey = ${key}, outputBytes = ${data.length},
        leaseHash = NULL, leaseExpiresAt = NULL, errorCode = NULL, updatedAt = UTC_TIMESTAMP(3)
      WHERE id = ${id} AND fileId = ${job.fileId} AND userId = ${job.userId}
        AND sourceVersion = ${job.sourceVersion} AND profileVersion = ${profileVersion} AND status = 'leased'
        AND workerId = ${worker.id} AND leaseHash = ${leaseDigest(lease)} AND leaseExpiresAt > UTC_TIMESTAMP(3)
    `
    if (updated !== 1) throw staleLease()
    await resetFailures(tx, worker)
  }, TX_OPTIONS)
}

export async function publish({ worker, id, lease, data, capture, dimensions }: Lease & {
  data: Buffer; capture?: Parameters<typeof recordCaptureMetadata>[1]; dimensions?: MediaDimensions
}): Promise<void> {
  // WHY: Reject unauthorized work before decoding; publication repeats these advisory checks under locks.
  const initial = await prisma.$transaction(tx => checkLease(tx, { worker, id, lease }), TX_OPTIONS)
  if (initial.profileVersion !== profileVersion) throw invalidResult()
  await validate(data)
  const dir = directory()
  try {
    if (dir === null) throw unavailable()
    await commitPublication({ worker, id, lease }, { dir, data, initial })
    if (capture) await recordCaptureMetadata(initial.file, capture)
    if (dimensions) await recordMediaDimensions(initial.file, dimensions)
  } catch (error) {
    if (error instanceof HttpError && error.code === 'MEDIA_STORAGE_UNAVAILABLE') {
      // WHY: When the database or lease is unavailable, normal expiry remains the fallback.
      await postponeForStorage({ worker, id, lease }).catch(() => undefined)
    }
    // WHY: Commit acknowledgement can be lost after commit; reconcile rather than unlink a potentially referenced file.
    throw error
  }
}

let scan: { dir: string; handle: Dir } | undefined
let cleaning = false
let started = false
let monitoring = false
let spaceHealthy: boolean | undefined

async function isOutputSpaceHealthy(dir: string | null): Promise<boolean> {
  if (dir === null) return false
  try {
    await requireOutputSpace(dir, MAX_BYTES)
    return true
  } catch {
    return false
  }
}

async function monitorOutputSpace(): Promise<void> {
  if (monitoring) return
  monitoring = true
  try {
    const healthy = await isOutputSpaceHealthy(directory())
    if (healthy === spaceHealthy) return
    if (!healthy) console.warn('[media] output storage unavailable or below free-space watermark')
    else if (spaceHealthy === false) process.stdout.write('[media] output storage free-space check recovered\n')
    spaceHealthy = healthy
  } finally { monitoring = false }
}

async function closeScan(): Promise<void> {
  if (scan) await scan.handle.close().catch(() => undefined)
  scan = undefined
}

type CleanupEntry = NonNullable<ReturnType<typeof outputName>> & { name: string }

async function cleanupBatch(dir: string): Promise<CleanupEntry[]> {
  if (scan && scan.dir !== dir) await closeScan()
  try {
    scan ??= { dir, handle: await fs.opendir(dir) }
    const batch: CleanupEntry[] = []
    // WHY: Bound entries examined as well as DB work; continue the directory stream across turns until EOF.
    for (let examined = 0; examined < CLEANUP_BATCH; examined++) {
      const entry = await scan.handle.read()
      if (!entry) {
        await scan.handle.close()
        scan = undefined
        break
      }
      const output = outputName(entry.name)
      if (output) batch.push({ ...output, name: entry.name })
    }
    return batch
  } catch (error) {
    await closeScan()
    if (hasErrno(error, ['ENOENT'])) return []
    throw error
  }
}

type StoredJob = Prisma.MediaJobGetPayload<{ include: { file: true } }>

// WHY: Keep published bytes for the same source and role, including older execution profiles and trash.
function isCurrentOutput(job: StoredJob): boolean {
  return job.status === 'completed' && job.file.userId === job.userId &&
    sourceVersion(job.file) === job.sourceVersion && taskFor(job.file.mimeType) === job.task
}

async function clearStaleReference({ id, temp, key }: CleanupEntry): Promise<void> {
  const candidate = await prisma.mediaJob.findUnique({ where: { id }, select: { fileId: true } })
  await prisma.$transaction(async tx => {
    // WHY: Match publication's file -> job lock order, including when reconciling a temporary file.
    if (candidate) await tx.$queryRaw`SELECT id FROM files WHERE id = ${candidate.fileId} FOR UPDATE`
    await tx.$queryRaw`SELECT id FROM media_jobs WHERE id = ${id} FOR UPDATE`
    const job = await tx.mediaJob.findUnique({ where: { id }, include: { file: true } })
    if (temp || !job || job.outputKey !== key) return
    if (!candidate || job.fileId !== candidate.fileId || isCurrentOutput(job)) return
    await tx.mediaJob.updateMany({
      where: { id, outputKey: key }, data: { outputKey: null, outputBytes: null },
    })
  }, TX_OPTIONS)
}

async function unlinkOrphan({ id, temp, key }: CleanupEntry, filePath: string): Promise<void> {
  // WHY: Re-lock after the pointer clear commits; publishers hold this lock from before file creation through commit.
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM media_jobs WHERE id = ${id} FOR UPDATE`
    if (!temp) {
      const reference = await tx.mediaJob.findFirst({ where: { outputKey: key }, select: { id: true } })
      if (reference) return
    }
    try {
      await fs.unlink(filePath)
    } catch (error) {
      if (!hasErrno(error, ['ENOENT'])) throw error
    }
  }, TX_OPTIONS)
}

async function reconcileOutput(dir: string, entry: CleanupEntry): Promise<void> {
  const filePath = path.join(dir, entry.name)
  try {
    const stat = await fs.lstat(filePath)
    if ((!stat.isFile() && !stat.isSymbolicLink()) || Date.now() - stat.mtimeMs < STALE_MS) return
    await clearStaleReference(entry)
    await unlinkOrphan(entry, filePath)
  } catch {
    // WHY: Retry on the next pass without blocking other owners or deleting an unverified reference.
  }
}

export async function cleanupOutputs(): Promise<void> {
  if (cleaning) return
  const dir = directory()
  if (dir === null) {
    await closeScan()
    return
  }
  cleaning = true
  try {
    const batch = await cleanupBatch(dir)
    for (const entry of batch) await reconcileOutput(dir, entry)
  } finally {
    cleaning = false
  }
}

export function startCleanup(): void {
  if (started) return
  started = true
  const tick = () => {
    void cleanupOutputs().catch(() => console.warn('[media] output cleanup failed'))
    void monitorOutputSpace()
  }
  tick()
  setInterval(tick, CLEANUP_INTERVAL_MS).unref()
}
