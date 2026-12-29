import type { File } from '@prisma/client'
import { sourceVersion } from '../media/version.js'
import { DirectStorageUnsupported } from '../s3/direct-requirements.js'
import { verifiedTypes } from '../recovery/verified-type.js'
import { randomUUID } from 'node:crypto'
import { Router } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { requestCallback } from '../../middleware/express-callback.js'
import { HTTP } from '../../utils/http-status.js'
import { pinVerificationSource } from '../recovery/direct-s3.js'
import type { PinnedRecoveryWorker } from '../recovery/remote-auth.js'
import { claimOutputCheck, deferOutputCheck, finishOutputCheck } from './output-verification.js'
import { acceptPublicationCheck } from '../renditions/publication-check.js'
import { acceptVerifiedDigest } from './content-verification.js'

const retryMs = 60_000

async function deferVerification(file: File & { verifyAfter: Date }) {
  await prisma.file.updateMany({ where: { ...fileIdentity(file), contentSha256: file.contentSha256 },
    data: { verifyAfter: new Date(Date.now() + retryMs), updatedAt: file.updatedAt } })
}

function fileIdentity({ id, userId, updatedAt, verifyAfter }: { id: string; userId: string; updatedAt: Date; verifyAfter: Date }) {
  return { id, userId, updatedAt, verifyAfter }
}

const leaseMs = 3_600_000
const completion = z.strictObject({ digest: z.string().regex(/^[a-f0-9]{64}$/), detectedType: z.enum(verifiedTypes).optional() })

async function rejectStorage(file: File & { verifyAfter: Date }, failure: DirectStorageUnsupported) {
  const { id: fileId, userId, connectedAccountId } = file
  await prisma.$transaction(async tx => {
    const released = await tx.file.updateMany({
      where: { ...fileIdentity(file), connectedAccountId, status: 'active', deletedAt: null, contentSha256: file.contentSha256 },
      data: { verifyAfter: null, updatedAt: file.updatedAt },
    })
    if (!released.count || file.contentSha256 !== null) return
    const identity = { fileId, userId, sourceVersion: sourceVersion(file) }
    await tx.compressionJob.updateMany({ where: { ...identity, status: 'queued', leaseHash: null, objectId: null },
      data: { status: 'failed', errorCode: failure.code, completedAt: new Date() } })
    await tx.mediaRecoveryJob.updateMany({ where: { ...identity, status: 'WAITING_SOURCE' },
      data: { status: 'UNAVAILABLE', outcome: 'UNAVAILABLE', reasonCode: failure.code, completedAt: new Date() } })
    await tx.archiveJob.updateMany({ where: { userId, status: 'queued', sources: { array_contains: [{ id: fileId }] } },
      data: { status: 'unsupported' } })
    await tx.connectedAccount.updateMany({ where: { userId, id: connectedAccountId, status: 'connected' },
      data: { lastError: failure.message } })
  })
}

async function claimFile(ownerId: string, verifyAfter: Date) {
  const file = await prisma.file.findFirst({
    where: { userId: ownerId, provider: 's3', status: 'active', deletedAt: null,
      OR: [{ contentSha256: null }, { compressedVersion: { not: null }, pendingSha256: null }],
      verifyAfter: { lte: new Date() }, connectedAccount: { userId: ownerId, provider: 's3', status: 'connected' }, user: { status: 'active' } },
    orderBy: { verifyAfter: 'asc' },
  })
  if (file === null) return
  const claim = await prisma.file.updateMany({ where: { id: file.id, userId: ownerId, updatedAt: file.updatedAt,
    contentSha256: file.contentSha256, compressedVersion: file.compressedVersion, verifyAfter: file.verifyAfter }, data: { verifyAfter, updatedAt: file.updatedAt } })
  return claim.count ? { ...file, verifyAfter } : undefined
}

async function nextUpload(ownerId: string) {
  const verifyAfter = new Date(Date.now() + leaseMs)
  const upload = await claimFile(ownerId, verifyAfter)
  const output = upload ? undefined : await claimOutputCheck(ownerId, verifyAfter)
  const file = output ? { ...output.file, providerFileId: output.key, sizeBytes: output.bytes, contentSha256: output.digest, verifyAfter } : upload
  if (!file) return
  const defer = async (error?: unknown) => {
    if (output) return await deferOutputCheck(output, error instanceof DirectStorageUnsupported ? null : new Date(Date.now() + retryMs))
    if (error instanceof DirectStorageUnsupported) return await rejectStorage(file, error)
    await deferVerification(file)
  }
  const source = await pinVerificationSource(file, AbortSignal.timeout(leaseMs)).catch(async (error: unknown) => {
    await defer(error)
    throw error
  })
  const timer = setTimeout(source.release, Math.max(0, verifyAfter.getTime() - Date.now()))
  timer.unref()
  return { file, output, defer, lease: randomUUID(), source, timer }
}

// WHY: Mounted behind the same pinned-worker authentication and JSON limit as recovery.
export function verificationRouter(pinned: PinnedRecoveryWorker) {
  const router = Router()
  let pending: Awaited<ReturnType<typeof nextUpload>>
  let busy = false
  router.post('/claim', requestCallback(async ([_req, res, next]) => {
    if (busy || (pending !== undefined && pending.file.verifyAfter.getTime() > Date.now())) return res.status(HTTP.NO_CONTENT).end()
    busy = true
    try {
      pending = await nextUpload(pinned.ownerId)
      if (pending === undefined) return res.status(HTTP.NO_CONTENT).end()
      res.json({ lease: pending.lease, inputBytes: Number(pending.file.sizeBytes), input: pending.source.input })
    } catch (error) { next(error) } finally { busy = false }
  }))
  router.post(['/complete', '/release'], requestCallback(async ([req, res, next]) => {
    const job = pending
    const release = req.path === '/release'
    const result = completion.safeParse(req.body)
    if (busy || job === undefined || req.headers['x-recovery-lease'] !== job.lease ||
      job.file.verifyAfter.getTime() <= Date.now()) return res.status(HTTP.CONFLICT).end()
    busy = true
    try {
      const accepted = !release && await finishVerification(job, { pinned, result })
      if (!accepted) await job.defer()
      res.status(accepted || release ? HTTP.NO_CONTENT : HTTP.CONFLICT).end()
    } catch (error) {
      await job.defer().catch(() => undefined)
      next(error)
    } finally {
      clearTimeout(job.timer)
      job.source.release()
      pending = undefined
      busy = false
    }
  }))
  return router
}

async function finishVerification(job: NonNullable<Awaited<ReturnType<typeof nextUpload>>>, { pinned, result }: {
  pinned: PinnedRecoveryWorker; result: ReturnType<typeof completion.safeParse>
}) {
  if (!result.success) return false
  await job.source.recheck()
  if (job.file.verifyAfter.getTime() <= Date.now()) return false
  if (job.output) return await finishOutputCheck(job.output, { pinned, ...result.data, generation: job.source.generation })
  if (job.file.contentSha256 !== null) {
    return await acceptPublicationCheck(job.file, { pinned, ...result.data, generation: job.source.generation })
  }
  return await acceptVerifiedDigest(job.file, { pinned, ...result.data })
}
