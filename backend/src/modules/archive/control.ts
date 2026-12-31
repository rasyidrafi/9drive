import { randomUUID } from 'node:crypto'
import type { ArchiveJob } from '@prisma/client'
import { Router, type Request } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { HTTP } from '../../utils/http-status.js'
import { HttpError } from '../../utils/http-error.js'
import { pinVerificationSource } from '../verification/direct-s3.js'
import { authorizeVerification, type PinnedTransferWorker } from '../verification/remote-auth.js'
import { verifiedEtagSchema, verifiedLastModifiedSchema } from '../s3/direct-requirements.js'
import { signArtifactPut, confirmArchiveArtifact } from '../s3/direct-artifact.js'
import { sourceVersion } from '../media/version.js'
import { tokenHash, workerTransaction } from '../workers/runtime.js'
import { fitsManagedQuota, lockManagedQuota } from '../s3/managed-quota.js'
import { archiveArtifact, archiveOverhead, archiveSource, archiveSources, declaration, destination, unavailable } from './metadata.js'

const retryMs = 30_000
const leaseMs = 1_800_000
const maxAttempts = 3
const indexSchema = z.strictObject({ index: z.number().int().nonnegative() })

function activeLease(job: ArchiveJob) {
  const now = new Date()
  return { id: job.id, userId: job.userId, leaseHash: job.leaseHash, status: 'running',
    leaseUntil: { gt: now }, expiresAt: { gt: now } }
}

function fence(job: ArchiveJob) {
  return { ...activeLease(job), digest: job.digest, outputBytes: job.outputBytes }
}

async function claim(userId: string) {
  const now = new Date()
  const where = { userId, expiresAt: { gt: now }, availableAt: { lte: now },
    OR: [{ status: 'queued' }, { status: 'running', leaseUntil: { lte: now } }] }
  const job = await prisma.archiveJob.findFirst({ where, orderBy: [{ availableAt: 'asc' }, { id: 'asc' }] })
  if (!job) return null
  const files = job.attempts < maxAttempts ? await archiveSources(job).catch((error: unknown) => {
    if (error instanceof HttpError && error.code === 'ARCHIVE_UNAVAILABLE') return null
    throw error
  }) : null
  const match = { id: job.id, userId, status: job.status, leaseHash: job.leaseHash, leaseUntil: job.leaseUntil,
    availableAt: job.availableAt, expiresAt: { gt: new Date() } }
  if (files === null) {
    await prisma.archiveJob.updateMany({ where: match, data: { status: 'failed', leaseHash: null } })
    return null
  }
  if (files.some(file => file.contentSha256 === null || file.pendingSha256 !== null)) {
    await prisma.archiveJob.updateMany({ where: match, data: { availableAt: new Date(Date.now() + retryMs) } })
    return null
  }
  const lease = randomUUID()
  // WHY: An earlier conditional PUT can still be in flight; never shorten its write horizon.
  const leaseUntil = new Date(Math.max(job.leaseUntil?.getTime() ?? 0, Math.min(job.expiresAt.getTime(), Date.now() + leaseMs)))
  const leased = await prisma.archiveJob.updateMany({ where: match,
    data: { status: 'running', leaseHash: tokenHash(lease), leaseUntil, attempts: { increment: 1 },
    sources: files.map(file => ({ id: file.id, name: file.name, version: sourceVersion(file), digest: file.contentSha256 })) } })
  return leased.count ? { lease, count: files.length, totalBytes: Number(job.totalBytes) } : null
}

async function active(req: Request, userId: string) {
  const values = req.headersDistinct['x-transfer-lease']
  if (values?.length !== 1 || !values[0]) unavailable()
  const now = new Date()
  const job = await prisma.archiveJob.findFirst({ where: { userId, leaseHash: tokenHash(values[0]), status: 'running',
    leaseUntil: { gt: now }, expiresAt: { gt: now } } })
  if (!job) unavailable()
  return job
}

async function input(job: ArchiveJob, index: number) {
  const file = await archiveSource(job, index)
  if (file.contentSha256 === null || file.pendingSha256 !== null) unavailable()
  const ticket = await pinVerificationSource(file, AbortSignal.timeout(retryMs))
  try {
    if (!await prisma.archiveJob.findFirst({ where: fence(job), select: { id: true } })) unavailable()
    return { name: file.name, digest: file.contentSha256, bytes: Number(file.sizeBytes), ...ticket.input }
  } finally { ticket.release() }
}

async function sign(job: ArchiveJob, body: unknown) {
  const { bytes, digest } = declaration.parse(body)
  const size = BigInt(bytes)
  if (size < job.totalBytes || size > job.totalBytes + archiveOverhead) unavailable()
  const file = destination(job, await archiveSources(job))
  const data = { digest, outputBytes: size }
  if (job.digest === null) {
    await workerTransaction(async tx => {
      const accountId = job.accountId
      const quota = await lockManagedQuota(tx, accountId)
      if (!quota) unavailable()
      // WHY: Archive cleanup releases quota through a trigger; lock the archive row before the ledger.
      await tx.$queryRaw`SELECT id FROM archive_jobs WHERE id = ${job.id} AND userId = ${job.userId} AND accountId = ${accountId} FOR UPDATE`
      const current = await tx.archiveJob.findFirst({ where: activeLease(job), select: { digest: true, outputBytes: true } })
      if (!current) unavailable()
      if (current.digest === digest && current.outputBytes === size) return
      if (current.digest !== null || !await fitsManagedQuota(tx, { accountId, size, ...quota })) unavailable()
      if (!(await tx.archiveJob.updateMany({ where: fence(job), data })).count) unavailable()
    })
  } else if (job.digest !== digest || job.outputBytes !== size) unavailable()
  const expiresAt = job.leaseUntil && job.leaseUntil < job.expiresAt ? job.leaseUntil : job.expiresAt
  const signed = await signArtifactPut(file, { ...archiveArtifact({ ...job, ...data }), expiresAt })
  if (!await prisma.archiveJob.findFirst({ where: fence({ ...job, ...data }), select: { id: true } })) unavailable()
  return signed
}

async function publish(job: ArchiveJob, { pinned, verifiedEtag, verifiedLastModified }: { pinned: PinnedTransferWorker; verifiedEtag?: string; verifiedLastModified?: string }) {
  const files = await archiveSources(job)
  const { ticket, generation } = await confirmArchiveArtifact(destination(job, files), { ...archiveArtifact(job), expiresAt: job.leaseUntil, verifiedEtag, verifiedLastModified })
  if (ticket) {
    if (!await prisma.archiveJob.findFirst({ where: fence(job), select: { id: true } })) unavailable()
    return ticket
  }
  await prisma.$transaction(async tx => {
    if (!await authorizeVerification(tx, { pinned, ownerId: job.userId })) unavailable()
    const count = await tx.file.count({ where: { userId: job.userId, status: 'active', deletedAt: null,
      connectedAccount: { userId: job.userId, status: 'connected' }, OR: files.map(file => ({ id: file.id, updatedAt: file.updatedAt,
        contentSha256: file.contentSha256, pendingSha256: null, providerFileId: file.providerFileId, connectedAccountId: file.connectedAccountId })) } })
    if (count !== files.length) unavailable()
    const saved = await tx.archiveJob.updateMany({ where: fence(job), data: { status: 'ready', leaseHash: null,
      verifiedEtag: generation.etag, verifiedVersion: generation.version, verifiedModifiedAt: generation.modifiedAt } })
    if (!saved.count) unavailable()
  })
  return undefined
}

export function archiveRouter(pinned: PinnedTransferWorker) {
  const router = Router()
  const { ownerId } = pinned
  router.post('/claim', async (_req, res) => {
    const job = await claim(ownerId)
    if (job === null) return res.status(HTTP.NO_CONTENT).end()
    return res.json(job)
  })
  router.post('/input', async (req, res) => res.json(await input(await active(req, ownerId), indexSchema.parse(req.body).index)))
  router.post('/sign', async (req, res) => res.json(await sign(await active(req, ownerId), req.body)))
  router.post('/complete', async (req, res) => {
    const job = await active(req, ownerId)
    const { bytes, digest, verifiedEtag, verifiedLastModified } = declaration.extend({ verifiedEtag: verifiedEtagSchema, verifiedLastModified: verifiedLastModifiedSchema }).parse(req.body)
    if (digest !== job.digest || BigInt(bytes) !== job.outputBytes) unavailable()
    const ticket = await publish(job, { pinned, verifiedEtag, verifiedLastModified })
    if (ticket) return void res.status(HTTP.ACCEPTED).json(ticket)
    res.status(HTTP.NO_CONTENT).end()
  })
  router.post('/release', async (req, res) => {
    const job = await active(req, ownerId)
    const { capacity } = z.strictObject({ capacity: z.boolean().default(false) }).parse(req.body)
    await prisma.archiveJob.updateMany({ where: activeLease(job), data: { leaseHash: null,
      attempts: capacity ? Math.max(0, job.attempts - 1) : job.attempts,
      status: !capacity && job.attempts >= maxAttempts ? 'failed' : 'queued', availableAt: new Date(Date.now() + retryMs) } })
    res.status(HTTP.NO_CONTENT).end()
  })
  return router
}
