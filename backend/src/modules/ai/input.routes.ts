import { timingSafeEqual } from 'node:crypto'
import { Router, type NextFunction, type Request, type Response } from 'express'
import { Prisma, type AiJob, type RegisteredWorker, type ConnectedAccount, type File } from '@prisma/client'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { createVisualFrames } from './still-preview.js'
import { frameDigest, inputRendition, MAX_INPUT_FRAMES, MAX_PREVIEW_BYTES } from './input-rendition.js'
import { isVideo, mediaAllowsTask } from './media-task-policy.js'
import { requireWorker, tokenHash } from './worker-auth.js'
import { permitsExecution } from './tasks.js'

/**
 * Scoped, bounded image preview for a leased AI job: `GET /jobs/:id/input`
 * on the parent-mounted `/worker/v1` router.
 *
 * `requireWorker` proves a live session for an active worker owned by an
 * active admin. This handler additionally requires the per-job lease in
 * `X-Lease-Token` and re-reads a fresh job/file/worker/owner snapshot both
 * before production and after it, immediately before sending: revocation,
 * pause, session replacement, lease expiry/release/transfer, owner
 * deactivation, file deletion or replacement during production all fail
 * closed. Every authorization mismatch returns one uniform generic 404.
 *
 * Only the bounded WebP rendition selected by the leased task is served.
 * Sources stay in memory and are re-encoded without metadata. Responses
 * are private and never reflect a filename, provider identifier or internal
 * detail. A client disconnect aborts reads and prevents delivery.
 */

const jobIdSchema = z.uuid()

type PreviewFile = File & { connectedAccount: ConnectedAccount }
type LeaseWorker = RegisteredWorker & { user: { status: string; role: string } }
type LeaseSnapshot = { job: Omit<AiJob, 'result'>; file: PreviewFile; worker: LeaseWorker | null }

async function loadLease(jobId: string): Promise<LeaseSnapshot | null> {
  const row = await prisma.aiJob.findFirst({
    where: { id: jobId },
    omit: { result: true },
    include: {
      file: { include: { connectedAccount: true } },
      worker: { include: { user: { select: { status: true, role: true } } } },
    },
  })
  if (!row) return null
  const { file, worker, ...job } = row
  return { job, file, worker }
}

function hashesEqual(stored: string, presented: string): boolean {
  const a = Buffer.from(stored, 'utf8')
  const b = Buffer.from(presented, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

// Strict (case-sensitive) re-checks: MySQL collations may compare loosely,
// so equality here is enforced in JS against the freshly loaded row.
function leaseIsLive(snapshot: LeaseSnapshot | null, worker: RegisteredWorker, leaseHash: string, now: Date): snapshot is LeaseSnapshot {
  if (!snapshot) return false
  const { job, file, worker: current } = snapshot
  if (!current) return false
  if (job.status !== 'leased' || job.automaticRevoked) return false
  if (job.workerId !== worker.id || current.id !== worker.id) return false
  if (job.userId !== worker.userId || current.userId !== worker.userId) return false
  if (current.status !== 'active' || current.compressionGrants != null || current.user.status !== 'active' || current.user.role !== 'admin') return false
  if (!permitsExecution(current, job)) return false
  if (!job.leaseHash || !job.leaseExpiresAt || job.leaseExpiresAt.getTime() <= now.getTime()) return false
  if (!hashesEqual(job.leaseHash, leaseHash)) return false
  if (!current.sessionHash || !current.sessionExpiresAt || current.sessionExpiresAt.getTime() <= now.getTime()) return false
  if (!worker.sessionHash || !worker.sessionExpiresAt || worker.sessionExpiresAt.getTime() <= now.getTime()) return false
  if (!hashesEqual(current.sessionHash, worker.sessionHash)) return false
  if (file.connectedAccount.userId !== job.userId || file.connectedAccount.status !== 'connected') return false
  if (file.id !== job.fileId || file.userId !== job.userId || file.status !== 'active') return false
  if (!mediaAllowsTask(file.mimeType, job.task)) return false
  if (isVideo(file.mimeType) && (!job.videoFaceConsent || current.managedKey === 'cloud')) return false
  return true
}

function sameFileVersion(a: PreviewFile, b: PreviewFile): boolean {
  return a.id === b.id
    && a.userId === b.userId
    && a.connectedAccountId === b.connectedAccountId
    && a.provider === b.provider
    && a.providerFileId === b.providerFileId
    && a.checksum === b.checksum
    && a.mimeType.toLowerCase() === b.mimeType.toLowerCase()
    && String(a.sizeBytes) === String(b.sizeBytes)
    && a.updatedAt.getTime() === b.updatedAt.getTime()
}

function isWebP(data: Buffer): boolean {
  return data.length >= 12
    && data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46 // RIFF
    && data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50 // WEBP
}

function denyNotFound(res: Response): void {
  if (res.headersSent || res.destroyed) return
  res.status(404).json({ code: 'AI_INPUT_NOT_FOUND', message: 'Input not found.' })
}

export async function leasedFrames(worker: RegisteredWorker, id: string, leaseHash: string, signal: AbortSignal) {
  const before = await loadLease(id)
  if (!leaseIsLive(before, worker, leaseHash, new Date())) return null
  if (signal.aborted) return
  const { file, job } = before
  const { edge } = inputRendition(job.task)

  const rendered = await createVisualFrames(file, job.task, edge, signal, worker.managedKey === 'cloud')
    .then(async frames => {
      if (signal.aborted) return null
      if (!frames.length || frames.length > MAX_INPUT_FRAMES || frames.some(frame => frame.length > MAX_PREVIEW_BYTES || !isWebP(frame))) {
        throw new HttpError(502, 'AI_INPUT_UNAVAILABLE', 'Could not retrieve image.')
      }
      // Bind the ordered canvases to this attempt. A second fetch by a different
      // replica cannot replace the basis for coordinates mid-lease.
      const frameDigests = frames.map(frameDigest)
      const bound = await prisma.aiJob.updateMany({
        where: { id, workerId: worker.id, status: 'leased', leaseHash, attempt: job.attempt,
          leaseExpiresAt: { gt: new Date() }, automaticRevoked: false,
          OR: [{ frameDigests: { equals: Prisma.DbNull } }, { frameDigests: { equals: frameDigests } }] },
        data: { frameDigests },
      })
      return bound.count === 1 ? frames : null
    }).catch((error: unknown) => ({ error }))
  if (signal.aborted) return

  const after = await loadLease(id)
  if (!leaseIsLive(after, worker, leaseHash, new Date()) || !sameFileVersion(file, after.file)
      || job.id !== after.job.id || job.attempt !== after.job.attempt || job.task !== after.job.task
      || job.modelId !== after.job.modelId || job.modelRevision !== after.job.modelRevision
      || job.executionModelId !== after.job.executionModelId || job.executionModelRevision !== after.job.executionModelRevision) {
    return null
  }
  if (signal.aborted) return
  if (rendered && 'error' in rendered) throw rendered.error
  return rendered
}

async function handler(req: Request, res: Response, next: NextFunction): Promise<void> {
  const controller = new AbortController()
  const onClose = () => controller.abort()
  res.once('close', onClose)
  if (res.destroyed) controller.abort()
  try {
    const parsed = jobIdSchema.safeParse(req.params.id)
    const leaseToken = req.get('X-Lease-Token')
    if (!parsed.success || !leaseToken || leaseToken.length > 256) return denyNotFound(res)
    const worker = req.aiWorker
    const leaseHash = tokenHash(leaseToken)

    const frames = await leasedFrames(worker, parsed.data, leaseHash, controller.signal)
    if (!frames) return denyNotFound(res)
    res.set('Cache-Control', 'private, no-store')
    res.set('X-Content-Type-Options', 'nosniff')
    res.set('Vary', 'Authorization, X-Lease-Token')
    if (frames.length === 1) res.type('image/webp').send(frames[0])
    else res.json({ frames: frames.map(frame => frame.toString('base64')) })
  } catch (error) {
    if (!controller.signal.aborted) next(error)
  } finally {
    res.off('close', onClose)
  }
}

export const inputRouter = Router()
inputRouter.get('/jobs/:id/input', requireWorker, handler)
