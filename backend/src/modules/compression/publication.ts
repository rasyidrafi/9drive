import { recoveryOriginalRetentionEnabled } from '../../config/recovery.js'
import { threeArgumentCallback } from '../../utils/positional-callback.js'
import { Writable } from 'node:stream'
import { HTTP } from '../../utils/http-status.js'
import { mediaConfig } from '../../config/media.js'
import { type CompressionJob, Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { workerTransaction, retryDelay } from '../workers/runtime.js'
import { sourceVersion } from '../media/version.js'
import { enqueueInTransaction } from '../media/queue.js'
import { conflict, current, includeFile, inspectOutput, inspectSource, type Job, type ObjectInfo } from './provider.js'
import { outputName, savesEnough } from './policy.js'
import { discardClips } from './review-clips.js'
import { attemptTiming, resetAttempt } from './attempt.js'
import { hasValue, leaseWhere } from './transfer.js'
import { transfer } from './validate-io.js'
import { fenceRecoveryReplacement } from './recovery-fence.js'

import { delayAi, retireAi } from './dependencies.js'

const maxAttempts = 3
const workerCooldownMs = 60_000
const maxNameCandidates = 1000
const replacementMediaPriority = 50
const originalHashTimeoutMs = 1_800_000

async function detach(tx: Prisma.TransactionClient, job: CompressionJob) {
  if (job.objectId !== null && job.objectId !== '') await tx.compressionObject.updateMany({ where: { jobId: job.id, objectId: job.objectId,
    state: { in: ['uploading', 'staged'] } }, data: { state: 'discard', nextCheck: new Date() } })
}

type EndAttemptOptions = { code: string; outcome: 'skip' | 'retry' | 'fail'; expired?: boolean }

export async function endAttempt(job: CompressionJob, { code, outcome, expired = false }: EndAttemptOptions) {
  const retry = outcome === 'retry' && job.attempt < maxAttempts
  await workerTransaction(async tx => {
    const changed = await tx.compressionJob.updateMany({ where: { ...leaseWhere(job),
      ...(expired ? { leaseExpiresAt: { lte: new Date() } } : {}) }, data: {
      ...resetAttempt, ...attemptTiming(retry), status: retry ? 'queued' : outcome === 'skip' ? 'skipped' : 'failed', errorCode: code,
      availableAt: new Date(Date.now() + retryDelay(job.attempt)) } })
    if (!changed.count) conflict()
    await detach(tx, job)
    if (job.workerId !== null && job.workerId !== '' && outcome === 'retry') {
      const until = new Date(Date.now() + workerCooldownMs)
      if (job.workerId === 'builtin') {
        await tx.$executeRaw`INSERT INTO media_runtime (id, failures, cooldownUntil) VALUES ('compression', 0, ${until}) ON DUPLICATE KEY UPDATE cooldownUntil = GREATEST(COALESCE(cooldownUntil, VALUES(cooldownUntil)), VALUES(cooldownUntil))`
      } else {
        await tx.registeredWorker.updateMany({ where: { id: job.workerId }, data: { compressionCooldownUntil: until } })
      }
    }
  })
}

export async function review(userId: string, id: string) {
  const job = await prisma.compressionJob.findFirst({ where: { id, userId, status: 'review', expiresAt: { gt: new Date() },
    file: { user: { status: 'active' } } }, include: includeFile })
  if (!job) conflict()
  current(job)
  return job
}

async function nameFor(tx: Prisma.TransactionClient, job: Job) {
  const { file, outputMime } = job
  if (outputMime === null || outputMime === '') conflict()
  for (let collisionIndex = 0; collisionIndex < maxNameCandidates; collisionIndex++) {
    const name = outputName(file.name, { mime: outputMime, collisionIndex })
    if (!await tx.file.findFirst({ where: { userId: job.userId, folderId: file.folderId, status: 'active',
      id: { not: file.id }, name }, select: { id: true } })) return name
  }
  return conflict()
}

async function readOriginalDigest(job: Job, original: ObjectInfo) {
  const store = current(job)
  const dest = new Writable({ write: threeArgumentCallback(([, , done]: [unknown, BufferEncoding, () => void]) => done()) })
  const hash = await transfer({ size: original.size, mimeType: job.mimeType,
    open: (start, end) => store.read(job.file, { id: original.id, etag: original.etag, start, end }),
  }, { dest, signal: AbortSignal.timeout(originalHashTimeoutMs) }).catch(conflict)
  await inspectSource(job)
  return hash
}

async function prepareReplacement(job: Job) {
  const contentSha256 = job.sha256
  if (!hasValue(job.sourceEtag) || !hasValue(job.outputEtag) || !hasValue(contentSha256)) conflict()
  if (job.file.provider === 'google_drive' && !mediaConfig.driveConditionalWrites) {
    throw new HttpError(HTTP.CONFLICT, 'COMPRESSION_DRIVE_FENCE', 'Drive replacement requires verified conditional writes.')
  }
  const original = await inspectSource(job)
  const originalSha256 = job.file.originalSha256 ?? job.file.contentSha256 ?? original.verifiedSha256 ?? await readOriginalDigest(job, original)
  const output = await inspectOutput(job)
  if (!savesEnough(original.size, output.size)) conflict()
  return { original, output, originalSha256, contentSha256 }
}

async function updateAnalysis(tx: Prisma.TransactionClient, { job, next, original, output }: {
  job: Job; next: Omit<Job['file'], 'connectedAccount'>; original: ObjectInfo; output: ObjectInfo
}) {
  const { file } = job
  const video = job.task === 'video.compress' && file.mimeType.startsWith('video/') && next.mimeType.startsWith('video/')
  await retireAi({ tx, userId: job.userId, fileId: file.id,
    ...(video ? { replacement: { before: file, after: next, original, output } } : {}) })
  if (!video) await tx.aiCanonicalPreview.deleteMany({ where: { userId: job.userId, fileId: file.id } })
}

async function replace(job: Job) {
  if (job.mode === 'replace' && recoveryOriginalRetentionEnabled()) conflict()
  const { original, output, originalSha256, contentSha256 } = await prepareReplacement(job)
  await workerTransaction(async tx => {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${job.userId} FOR UPDATE`
    await tx.$queryRaw`SELECT id FROM files WHERE id = ${job.fileId} FOR UPDATE`
    const live = await tx.compressionJob.findFirst({ where: { id: job.id, userId: job.userId, file: { user: { status: 'active' } } }, include: includeFile })
    if (!live || live.sourceVersion !== job.sourceVersion || live.objectId !== output.id || live.sha256 !== contentSha256 ||
      live.sourceEtag !== original.etag || live.outputEtag !== output.etag) conflict()
    current(live)
    const file = live.file
    await fenceRecoveryReplacement(tx, file)
    const name = await nameFor(tx, live)
    await completeReview(tx, { job, output })
    const accountId = file.connectedAccountId
    const stage = await tx.compressionObject.updateMany({ where: { accountId, jobId: job.id, objectId: output.id,
      state: 'staged', etag: output.etag }, data: { state: 'promote', nextCheck: new Date() } })
    if (!stage.count) conflict()
    const replacement = { providerFileId: output.id, mimeType: output.mimeType, sizeBytes: output.size, checksum: output.checksum }
    const version = sourceVersion({ ...file, ...replacement })
    await tx.mediaJob.deleteMany({ where: { fileId: file.id } })
    const next = await tx.file.update({ where: { id: file.id }, data: { ...replacement, name, compressedVersion: version,
      originalSha256, originalSizeBytes: file.originalSizeBytes ?? original.size,
      contentSha256, pendingSha256: null, verifyAfter: null,
      mediaIndexedAt: null, animationDelaysMs: Prisma.DbNull, mediaWidth: null, mediaHeight: null } })
    await updateAnalysis(tx, { job: live, next, original, output })
    await enqueueInTransaction(tx, { file: next, priority: replacementMediaPriority })
    await tx.compressionObject.create({ data: { accountId, userId: job.userId, jobId: job.id,
      objectId: original.id, bytes: original.size, etag: original.etag, state: 'retire' } })
  })
}

type Decision = { userId: string; id: string; action: 'replace' | 'discard' | 'retry' }

export async function decide({ userId, id, action }: Decision) {
  if (action === 'replace') return await replace(await review(userId, id))
  await workerTransaction(async tx => {
    const job = await tx.compressionJob.findFirst({ where: { id, userId }, include: includeFile })
    if (!job) conflict()
    if (action === 'retry') {
      await tx.$queryRaw`SELECT id FROM files WHERE id = ${job.fileId} FOR UPDATE`
      current(job)
      const changed = await tx.compressionJob.updateMany({ where: { id, userId, status: 'failed' }, data: {
        ...resetAttempt, ...attemptTiming(true), status: 'queued', attempt: 0, errorCode: null, availableAt: new Date() } })
      if (!changed.count) conflict()
      await delayAi({ tx, userId, fileId: job.fileId })
    } else {
      const changed = await tx.compressionJob.updateMany({ where: { id, userId, status: 'review', objectId: job.objectId },
        data: { status: job.expiresAt && job.expiresAt <= new Date() ? 'expired' : 'discarded', completedAt: new Date(), previewHash: null } })
      if (!changed.count) conflict()
      await discardClips(tx, job)
      await detach(tx, job)
    }
  })
}

async function completeReview(tx: Prisma.TransactionClient, { job, output }: { job: Job; output: ObjectInfo }) {
  const changed = await tx.compressionJob.updateMany({ where: { id: job.id, status: 'review', expiresAt: { gt: new Date() } },
    data: { status: 'completed', outputModifiedAt: output.modifiedMs === undefined ? null : new Date(output.modifiedMs), completedAt: new Date(), errorCode: null, previewHash: null, previewSession: null, previewUntil: null, expiresAt: null } })
  if (!changed.count) conflict()
  await discardClips(tx, job)
}
