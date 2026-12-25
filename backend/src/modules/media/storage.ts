import { maxResultBytes as MAX_BYTES, maxEdge as MAX_EDGE, profileVersion } from './profile.js'
import { createHash, randomBytes } from 'node:crypto'
import { constants, promises as fs, type Dir } from 'node:fs'
import path from 'node:path'
import { Prisma } from '@prisma/client'
import sharp from 'sharp'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { sourceVersion } from './queue.js'
import { checkLease, resetFailures } from './scheduler.js'
import { leaseDigest, type WorkerIdentity } from './types.js'

const STALE_MS = 60 * 60 * 1000
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000
const CLEANUP_BATCH = 200
// Keep the job id in the name so cleanup can lock the *same database row* as
// the publisher. The nonce makes every publication immutable, even on retry.
// The complete name fits MediaJob.outputKey (128 characters).
const KEY = /^v1-([A-Za-z0-9_-]{1,36})-([0-9a-f]{16})-([0-9a-f]{64})\.webp$/
const JOB_ID = /^[A-Za-z0-9_-]{1,36}$/
const TX_OPTIONS = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 10_000, timeout: 30_000 }

function directory(): string | null {
  const configured = process.env.MEDIA_OUTPUT_DIR?.trim()
  return configured ? path.resolve(configured) : null
}

function invalidResult(): HttpError {
  return new HttpError(400, 'MEDIA_INVALID_RESULT', 'Invalid thumbnail result.')
}

function staleLease(): HttpError {
  return new HttpError(409, 'MEDIA_LEASE_STALE', 'Media lease is no longer valid.')
}

// Check the entire RIFF container, not just its magic bytes or the dimensions
// in its header. WebP animation is not a valid profile-1 thumbnail.
function validContainer(data: Buffer): boolean {
  if (data.length < 20 || data.toString('latin1', 0, 4) !== 'RIFF' ||
      data.toString('latin1', 8, 12) !== 'WEBP' || data.readUInt32LE(4) !== data.length - 8) return false
  let images = 0
  for (let at = 12; at < data.length;) {
    if (at + 8 > data.length) return false
    const type = data.toString('latin1', at, at + 4)
    const size = data.readUInt32LE(at + 4)
    const end = at + 8 + size
    const paddedEnd = end + (size & 1)
    if (paddedEnd > data.length || (size & 1) !== 0 && data[end] !== 0) return false
    // Never publish metadata, animated frames or private chunks from an external encoder.
    if (!['VP8X', 'ALPH', 'VP8 ', 'VP8L'].includes(type)) return false
    if (type === 'VP8X' && (size !== 10 || (data[at + 8] & 0x02) !== 0)) return false
    if (type === 'VP8 ' || type === 'VP8L') images++
    at = paddedEnd
  }
  return images === 1
}

async function validate(data: Buffer): Promise<void> {
  if (!Buffer.isBuffer(data) || data.length > MAX_BYTES) {
    if (Buffer.isBuffer(data) && data.length > MAX_BYTES) {
      throw new HttpError(413, 'MEDIA_RESULT_TOO_LARGE', 'Thumbnail result is too large.')
    }
    throw invalidResult()
  }
  if (!validContainer(data)) throw invalidResult()
  try {
    const image = sharp(data, { failOn: 'warning', limitInputPixels: MAX_EDGE * MAX_EDGE })
    const metadata = await image.metadata()
    if (metadata.format !== 'webp' || !metadata.width || !metadata.height ||
        metadata.width > MAX_EDGE || metadata.height > MAX_EDGE || (metadata.pages ?? 1) !== 1) throw invalidResult()
    // Force a complete decode; metadata() alone can accept truncated payloads.
    const decoded = await image.raw().toBuffer({ resolveWithObject: true })
    if (decoded.info.width !== metadata.width || decoded.info.height !== metadata.height) throw invalidResult()
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw invalidResult()
  }
}

async function syncDirectory(dir: string): Promise<void> {
  const handle = await fs.open(dir, constants.O_RDONLY | constants.O_DIRECTORY)
  try { await handle.sync() } finally { await handle.close() }
}

async function ensureDirectory(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  if (dir !== path.parse(dir).root) await fs.chmod(dir, 0o700)
  // Flush both configured and physical ancestors (the configured path may
  // contain symlinks), even when mkdir found the path already present: a
  // concurrent writer may have created it but not yet synced its parents.
  const physical = await fs.realpath(dir)
  const synced = new Set<string>()
  for (const name of [dir, physical]) {
    let current = path.dirname(name)
    for (;;) {
      if (!synced.has(current)) {
        await syncDirectory(current)
        synced.add(current)
      }
      const parent = path.dirname(current)
      if (parent === current) break
      current = parent
    }
  }
}

// Called while holding the job row lock. A crash can leave a temp or an
// unreferenced final file; cleanup reconciles both against MySQL later.
async function writeOutput(dir: string, id: string, data: Buffer): Promise<string> {
  if (!JOB_ID.test(id)) throw new Error('Invalid media job id')
  const digest = createHash('sha256').update(data).digest('hex')
  const key = `v1-${id}-${randomBytes(8).toString('hex')}-${digest}.webp`
  const target = path.join(dir, key)
  const temp = path.join(dir, `.tmp-${key}`)
  await ensureDirectory(dir)
  let handle: fs.FileHandle | undefined
  try {
    handle = await fs.open(temp, 'wx', 0o600)
    await handle.writeFile(data)
    await handle.sync()
    await handle.close()
    handle = undefined
    // link() is atomic and unlike rename() cannot overwrite another output.
    await fs.link(temp, target)
    await fs.unlink(temp)
    // Never commit the database pointer until both contents and directory
    // entry have been flushed. These are durable outputs, not a cache.
    await syncDirectory(dir)
    return key
  } finally {
    if (handle) await handle.close().catch(() => {})
    await fs.unlink(temp).catch(() => {})
  }
}

/** Read only a bounded, regular, non-symlink file whose bytes match its key. */
export async function readOutput(key: string): Promise<Buffer | null> {
  const dir = directory()
  const match = typeof key === 'string' ? KEY.exec(key) : null
  if (!dir || !match) return null
  let handle: fs.FileHandle | undefined
  try {
    handle = await fs.open(path.join(dir, key), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size < 20 || stat.size > MAX_BYTES) return null
    // Read at most one byte beyond the stat size, even if the file grows.
    const data = Buffer.alloc(stat.size + 1)
    let length = 0
    while (length < data.length) {
      const { bytesRead } = await handle.read(data, length, data.length - length, length)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length !== stat.size) return null
    const result = data.subarray(0, length)
    if (createHash('sha256').update(result).digest('hex') !== match[3]) return null
    return result
  } catch {
    return null
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}

/** Validate, then publish only while the worker, source and lease are fenced. */
export async function publish(worker: WorkerIdentity, id: string, lease: string, data: Buffer): Promise<void> {
  // Reject unauthorized work before invoking a decoder. This first read is
  // advisory; all checks are repeated under locks before publication.
  const initial = await prisma.$transaction(tx => checkLease(tx, worker, id, lease), TX_OPTIONS)
  if (initial.profileVersion !== profileVersion) throw invalidResult()
  await validate(data)
  const dir = directory()
  if (!dir) throw new HttpError(503, 'MEDIA_STORAGE_UNAVAILABLE', 'Media output storage is not configured.')

  await prisma.$transaction(async tx => {
    // checkLease takes worker/policy, owner, file and job locks in scheduler
    // order. In particular its file SHARE lock prevents replacement/deletion
    // until commit, and its worker lock prevents grant/status changes.
    const job = await checkLease(tx, worker, id, lease)
    if (job.fileId !== initial.fileId || job.userId !== initial.userId || job.task !== initial.task ||
        job.sourceVersion !== initial.sourceVersion || job.profileVersion !== profileVersion) throw staleLease()
    const key = await writeOutput(dir, id, data)
    // Filesystem flush can take long enough for the lease to expire. Check it
    // again and use an atomic predicate immediately before completing.
    await checkLease(tx, worker, id, lease)
    // Use the database clock, consistently with claim/renew. A skewed API
    // host clock must neither extend a lease nor reject a valid one.
    const updated = await tx.$executeRaw`
      UPDATE media_jobs SET status = 'completed', outputKey = ${key}, outputBytes = ${data.length},
        leaseHash = NULL, leaseExpiresAt = NULL, errorCode = NULL, updatedAt = UTC_TIMESTAMP(3)
      WHERE id = ${id} AND fileId = ${job.fileId} AND userId = ${job.userId}
        AND sourceVersion = ${job.sourceVersion} AND profileVersion = ${profileVersion} AND status = 'leased'
        AND workerId = ${worker.id} AND leaseHash = ${leaseDigest(lease)} AND leaseExpiresAt > UTC_TIMESTAMP(3)
    `
    if (updated !== 1) throw staleLease()
    await resetFailures(tx, worker)
  }, TX_OPTIONS)
  // Do not unlink a final file on an error: commit acknowledgement can be
  // lost after MySQL commits. Reconciliation removes only unreferenced files.
}

let scan: { dir: string; handle: Dir } | undefined
let cleaning = false
let started = false

async function cleanupBatch(dir: string): Promise<string[]> {
  if (scan && scan.dir !== dir) {
    await scan.handle.close().catch(() => {})
    scan = undefined
  }
  try {
    if (!scan) scan = { dir, handle: await fs.opendir(dir) }
    const batch: string[] = []
    // Bound both directory entries examined and database work per turn, even
    // with millions of outputs or unrelated files. Keep the directory stream
    // between turns; at EOF the next turn starts a new reconciliation pass.
    for (let examined = 0; examined < CLEANUP_BATCH; examined++) {
      const entry = await scan.handle.read()
      if (!entry) {
        await scan.handle.close()
        scan = undefined
        break
      }
      if (KEY.test(entry.name.startsWith('.tmp-') ? entry.name.slice(5) : entry.name)) batch.push(entry.name)
    }
    return batch
  } catch (error) {
    if (scan) await scan.handle.close().catch(() => {})
    scan = undefined
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

// A bounded pass also removes outputs from old content versions, but keeps a
// trashed file's current version so a restore can reuse it. Hard deletion
// cascades the job and the resulting orphan is reclaimed on a later pass.
export async function cleanupOutputs(): Promise<void> {
  if (cleaning) return
  const dir = directory()
  if (!dir) {
    if (scan) await scan.handle.close().catch(() => {})
    scan = undefined
    return
  }
  cleaning = true
  try {
    const batch = await cleanupBatch(dir)
    for (const name of batch) {
      const temp = name.startsWith('.tmp-')
      const key = temp ? name.slice(5) : name
      const match = KEY.exec(key)!
      const filePath = path.join(dir, name)
      try {
        const stat = await fs.lstat(filePath)
        if ((!stat.isFile() && !stat.isSymbolicLink()) || Date.now() - stat.mtimeMs < STALE_MS) continue
        const id = match[1]
        const candidate = await prisma.mediaJob.findUnique({ where: { id }, select: { fileId: true } })
        // Clear stale source references under the same file -> job lock order
        // used by publish. Never clear the pointer before a successful commit.
        await prisma.$transaction(async tx => {
          if (candidate) await tx.$queryRaw`SELECT id FROM files WHERE id = ${candidate.fileId} FOR UPDATE`
          await tx.$queryRaw`SELECT id FROM media_jobs WHERE id = ${id} FOR UPDATE`
          const job = await tx.mediaJob.findUnique({ where: { id }, include: { file: true } })
          if (temp || !job || job.outputKey !== key) return false
          if (!candidate || job.fileId !== candidate.fileId) return false
          if (job.file.userId === job.userId && sourceVersion(job.file) === job.sourceVersion) return false
          const result = await tx.mediaJob.updateMany({
            where: { id, outputKey: key }, data: { outputKey: null, outputBytes: null },
          })
          return result.count === 1
        }, TX_OPTIONS)

        // Lock the job again after any pointer-clear transaction has committed.
        // A publisher holds this lock from before creating the file through DB
        // commit, so even a very long process pause cannot race orphan cleanup.
        await prisma.$transaction(async tx => {
          await tx.$queryRaw`SELECT id FROM media_jobs WHERE id = ${id} FOR UPDATE`
          if (!temp) {
            const reference = await tx.mediaJob.findFirst({ where: { outputKey: key }, select: { id: true } })
            if (reference) return
          }
          await fs.unlink(filePath).catch(error => {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          })
        }, TX_OPTIONS)
      } catch {
        // Retry on the next pass; one inaccessible file or DB failure must not
        // stop other owners' cleanup or delete an unverified reference.
      }
    }
  } finally {
    cleaning = false
  }
}

export function startCleanup(): void {
  if (started) return
  started = true
  const tick = () => { void cleanupOutputs().catch(() => console.warn('[media] output cleanup failed')) }
  tick()
  setInterval(tick, CLEANUP_INTERVAL_MS).unref()
}
