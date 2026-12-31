import type { File } from '@prisma/client'
import { sourceVersion } from '../media/version.js'
import { DirectStorageUnsupported } from '../s3/direct-requirements.js'
import { verifiedTypes } from '../verification/verified-type.js'
import { randomUUID } from 'node:crypto'
import { Router } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { requestCallback } from '../../middleware/express-callback.js'
import { HTTP } from '../../utils/http-status.js'
import { pinVerificationSource } from '../verification/direct-s3.js'
import { verificationDeadlineMs, verificationHeartbeatHeader, verificationLeaseMs, verificationSlots } from '../verification/lease-policy.js'
import type { PinnedTransferWorker } from '../verification/remote-auth.js'
import { canEmitFirstVerificationTicket, isFirstVerificationTicket } from '../verification/first-verification-ticket.js'
import { claimOutputCheck, deferOutputCheck, finishOutputCheck } from './output-verification.js'
import { acceptPublicationCheck } from '../renditions/publication-check.js'
import { acceptVerifiedDigest } from './content-verification.js'

const retryMs = 60_000
const inspectionTimeoutMs = 15_000
const claimLanes = ['file', 'derivative', 'private'] as const
const elapsedRenewal = new Error('Verification lease elapsed during renewal')
const completion = z.strictObject({ digest: z.string().regex(/^[a-f0-9]{64}$/), detectedType: z.enum(verifiedTypes).optional() })
type ClaimedFile = File & { verifyAfter: Date }
type Target = { file: ClaimedFile; output?: NonNullable<Awaited<ReturnType<typeof claimOutputCheck>>> }
type Job = Target & {
  lease: string; hardDeadlineMs: number; renewable: boolean; busy: boolean
  source: Awaited<ReturnType<typeof pinVerificationSource>>; timer?: ReturnType<typeof setTimeout>
}

async function deferVerification(file: File & { verifyAfter: Date }) {
  await prisma.file.updateMany({ where: { ...fileIdentity(file), contentSha256: file.contentSha256 },
    data: { verifyAfter: new Date(Date.now() + retryMs), updatedAt: file.updatedAt } })
}

function fileIdentity({ id, userId, updatedAt, verifyAfter }: { id: string; userId: string; updatedAt: Date; verifyAfter: Date }) {
  return { id, userId, updatedAt, verifyAfter }
}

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
      verifyAfter: { lte: new Date(Date.now()) }, connectedAccount: { userId: ownerId, provider: 's3', status: 'connected' }, user: { status: 'active' } },
    orderBy: { verifyAfter: 'asc' },
  })
  if (file === null) return
  const claim = await prisma.file.updateMany({ where: { id: file.id, userId: ownerId, updatedAt: file.updatedAt,
    contentSha256: file.contentSha256, compressedVersion: file.compressedVersion, verifyAfter: file.verifyAfter }, data: { verifyAfter, updatedAt: file.updatedAt } })
  return claim.count ? { ...file, verifyAfter } : undefined
}

async function claimTarget({ ownerId, verifyAfter, lane }: {
  ownerId: string; verifyAfter: Date; lane: typeof claimLanes[number]
}): Promise<Target | undefined> {
  if (lane === 'file') {
    const file = await claimFile(ownerId, verifyAfter)
    return file && { file }
  }
  const output = await claimOutputCheck({ userId: ownerId, deadline: verifyAfter, kind: lane })
  if (output) return { output, file: { ...output.file, providerFileId: output.key, sizeBytes: output.bytes,
    contentSha256: output.digest, verifyAfter } }
}

function expired(file: ClaimedFile) { return file.verifyAfter.getTime() <= Date.now() }

async function defer({ file, output }: Target, error?: unknown) {
  if (expired(file)) return
  if (output) return await deferOutputCheck(output, {
    deadline: file.verifyAfter, retry: error instanceof DirectStorageUnsupported ? null : new Date(Date.now() + retryMs),
  })
  if (error instanceof DirectStorageUnsupported) return await rejectStorage(file, error)
  await deferVerification(file)
}

function inspectionSignal(file: ClaimedFile) {
  return AbortSignal.timeout(Math.max(0, Math.min(inspectionTimeoutMs, file.verifyAfter.getTime() - Date.now())))
}

async function pinTarget(target: Target) {
  const signal = inspectionSignal(target.file)
  try {
    const source = await pinVerificationSource(target.file, signal)
    // WHY: A ticket outside first-verification shape is a pinning bug that would strand a lease.
    // WHY: Dated tickets without a digest are emitted only while the digest is still unknown.
    const valid = isFirstVerificationTicket(source.input) && canEmitFirstVerificationTicket(source.input, target.file.contentSha256)
    if (valid && !signal.aborted && !expired(target.file)) return source
    source.release()
    if (!valid) throw new Error('Invalid verification ticket')
    signal.throwIfAborted()
  } catch (error) {
    await defer(target, error)
    throw error
  }
}

async function renew(job: Job) {
  const { file, output } = job
  const deadline = file.verifyAfter
  const next = await prisma.$transaction(async tx => {
    const now = Date.now()
    if (deadline.getTime() <= now) return
    const retry = new Date(Math.max(deadline.getTime(), Math.min(now + verificationLeaseMs, job.hardDeadlineMs)))
    const updated = output ? await output.save(tx, { deadline, retry }) : await tx.file.updateMany({
      where: { ...fileIdentity(file), contentSha256: file.contentSha256, compressedVersion: file.compressedVersion },
      data: { verifyAfter: retry, updatedAt: file.updatedAt },
    })
    // WHY: A blocked CAS must roll back if the previous lease elapsed while it waited for the row.
    if (expired(file)) throw elapsedRenewal
    if (updated.count === 1) return retry
  }).catch((error: unknown) => {
    if (error !== elapsedRenewal) throw error
  })
  if (!next || next.getTime() <= Date.now()) return false
  file.verifyAfter = next
  return true
}

async function finishVerification(job: Job, { pinned, result }: {
  pinned: PinnedTransferWorker; result: ReturnType<typeof completion.safeParse>
}) {
  if (!result.success) return false
  const signal = inspectionSignal(job.file)
  await job.source.recheck(signal)
  if (signal.aborted || expired(job.file)) return false
  if (job.output) return await finishOutputCheck(job.output, {
    deadline: job.file.verifyAfter, proof: { pinned, ...result.data, generation: job.source.generation },
  })
  if (job.file.contentSha256 !== null) {
    return await acceptPublicationCheck(job.file, { pinned, ...result.data, generation: job.source.generation })
  }
  return await acceptVerifiedDigest(job.file, { pinned, ...result.data })
}

// WHY: Mounted behind the pinned-worker authentication and a bounded JSON parser.
export function verificationRouter(pinned: PinnedTransferWorker) {
  const router = Router()
  const pending = new Map<string, Job>()
  let legacyActive = false
  let selecting = false
  let starting = 0
  const lanes = [...claimLanes]

  function discard(job: Job) {
    pending.delete(job.lease)
    clearTimeout(job.timer)
    job.source.release()
    if (!job.renewable) legacyActive = false
  }

  function scheduleExpiry(job: Job) {
    clearTimeout(job.timer)
    job.timer = setTimeout(() => {
      if (!job.busy) discard(job)
    }, Math.max(0, job.file.verifyAfter.getTime() - Date.now()))
    job.timer.unref()
  }

  async function select(deadline: Date) {
    selecting = true
    try {
      for (let attempt = 0; attempt < claimLanes.length; attempt++) {
        if (deadline.getTime() <= Date.now()) return
        const lane = lanes.shift()
        if (!lane) return
        lanes.push(lane)
        const target = await claimTarget({ ownerId: pinned.ownerId, verifyAfter: deadline, lane })
        if (target) return target
      }
    } finally { selecting = false }
  }

  async function stageClaim(renewable: boolean): Promise<Job | undefined> {
    const now = Date.now()
    const hardDeadlineMs = now + verificationDeadlineMs
    const target = await select(new Date(renewable ? now + verificationLeaseMs : hardDeadlineMs))
    if (!target || expired(target.file)) return
    const source = await pinTarget(target)
    if (source) return { ...target, lease: randomUUID(), hardDeadlineMs, renewable, source, busy: false }
  }

  function discardExpired() {
    for (const job of pending.values()) if (!job.busy && expired(job.file)) discard(job)
  }

  async function startClaim(renewable: boolean) {
    discardExpired()
    if (selecting || pending.size + starting >= verificationSlots || (!renewable && legacyActive)) return
    starting++
    if (!renewable) legacyActive = true
    let job: Job | undefined
    try {
      job = await stageClaim(renewable)
      if (job) {
        pending.set(job.lease, job)
        scheduleExpiry(job)
      }
      return job
    } finally {
      starting--
      if (!renewable && !job) legacyActive = false
    }
  }

  function availableJob(leases: string[] | undefined) {
    const job = leases?.length === 1 ? pending.get(leases[0]) : undefined
    if (job && !job.busy && !expired(job.file)) return job
  }

  router.post('/claim', requestCallback(async ([req, res, next]) => {
    const renewable = req.get(verificationHeartbeatHeader) === '1'
    try {
      const job = await startClaim(renewable)
      if (!job) return res.status(HTTP.NO_CONTENT).end()
      if (renewable) res.set(verificationHeartbeatHeader, '1')
      res.json({ lease: job.lease, inputBytes: Number(job.file.sizeBytes), input: job.source.input })
    } catch (error) { next(error) }
  }))

  router.post('/renew', requestCallback(async ([req, res, next]) => {
    const job = availableJob(req.headersDistinct['x-transfer-lease'])
    if (!job?.renewable) return res.status(HTTP.CONFLICT).end()
    job.busy = true
    let keep = false
    try {
      keep = await renew(job)
      if (keep) scheduleExpiry(job)
      res.status(keep ? HTTP.NO_CONTENT : HTTP.CONFLICT).end()
    } catch (error) { next(error) } finally {
      if (keep) job.busy = false
      else discard(job)
    }
  }))

  router.post(['/complete', '/release'], requestCallback(async ([req, res, next]) => {
    const job = availableJob(req.headersDistinct['x-transfer-lease'])
    if (!job) return res.status(HTTP.CONFLICT).end()
    const release = req.path === '/release'
    job.busy = true
    try {
      const accepted = !release && await finishVerification(job, { pinned, result: completion.safeParse(req.body) })
      if (!accepted) await defer(job)
      res.status(accepted || release ? HTTP.NO_CONTENT : HTTP.CONFLICT).end()
    } catch (error) {
      await defer(job).catch(() => undefined)
      next(error)
    } finally { discard(job) }
  }))
  return router
}
