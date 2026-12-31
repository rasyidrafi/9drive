import { compressionTaskFor } from './source-type.js'
import { prepareFrameTransfer } from './frame-transfer.js'
import { requestVerification } from '../uploads/verification-admission.js'
import { validationFingerprint } from './worker-proof.js'
import { HTTP } from '../../utils/http-status.js'
import { type CompressionJob, Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { workerTransaction, retryDelay } from '../workers/runtime.js'
import { sourceVersion } from '../media/version.js'
import { carryThumbnail, overrideSource } from './replacement-thumbnail.js'
import { enqueueRendition } from '../renditions/queue.js'
import { enqueueInTransaction } from '../media/queue.js'
import { conflict, current, includeFile, inspectOutput, inspectSource, type Job, type ObjectInfo } from './provider.js'
import { outputName, acceptsOutputSize } from './policy.js'
import { attemptTiming, resetAttempt } from './attempt.js'
import { hasValue, finishedUpload, leaseWhere } from './transfer.js'
import { discardClips } from './review-clips.js'

import { delayAi, retireAi } from './dependencies.js'

const maxAttempts = 3
const maxFinishingPreservations = 3
const workerCooldownMs = 60_000
const maxNameCandidates = 1000
const replacementMediaPriority = 50

async function detach(tx: Prisma.TransactionClient, job: CompressionJob) {
  if (job.objectId !== null && job.objectId !== '') await tx.compressionObject.updateMany({ where: { jobId: job.id, objectId: job.objectId,
    state: { in: ['uploading', 'staged'] } }, data: { state: 'discard', nextCheck: new Date() } })
}

type EndAttemptOptions = { code: string; outcome: 'skip' | 'retry' | 'fail'; expired?: boolean; preserveOutput?: boolean }

// WHY: A failure after multipart completion (offset == outputBytes) is a
// WHY: finishing failure, not an encode failure. The uploaded object is
// WHY: complete and digest-bound; discarding it forces a full re-encode.
// WHY: Preservation keeps objectId/output pin/bytes/sha256 and the journal
// WHY: row so the next lease resumes verification only (openUpload returns
// WHY: the completed offset). Uncompleted uploads still reset+detach.
// WHY: Finishing retries do not burn the encode budget: attempt is
// WHY: decremented (like deferred capacity failures) because the next
// WHY: lease only re-verifies. The retry still flows through candidate
// WHY: claim and fails closed on any mismatch, so it cannot loop silently.
// WHY: Preservation is also bounded by validationAttempts: each preserved
// WHY: retry increments it, and at the cap the upload resets+detaches normally.
// WHY: This keeps a permanently failing finish from looping forever while the
// WHY: encode budget stays untouched (attempt is decremented as before).
// WHY: The provably-finished path (finishedUpload) extends the same
// WHY: preservation to any code/outcome:'retry' - e.g. WORKER_FAILED from old
// WHY: workers or LEASE_EXPIRED from maintenance - because the journal offset
// WHY: proves the upload finished regardless of who reports the failure.
// WHY: finishedUpload fails closed (any error -> false -> ordinary reset).
function canPreserve(job: CompressionJob) {
  return job.validationAttempts < maxFinishingPreservations
}

function finishingPreservation(job: CompressionJob, code: string) {
  return hasValue(job.objectId) && job.outputBytes !== null && hasValue(job.sha256) && canPreserve(job) &&
    ['DIRECT_STORAGE_UNSUPPORTED', 'OUTPUT_FAILED'].includes(code)
}

// WHY: A preserved job may be reclaimed while its previous lease record is
// WHY: still readable; leaseWhere binds the preserved objectId exactly.
export async function endAttempt(job: CompressionJob, { code, outcome, expired = false, preserveOutput = false }: EndAttemptOptions) {
  const deferred = code === 'WORKER_CAPACITY' || code === 'INSUFFICIENT_DISK_SPACE' || code === 'INSUFFICIENT_STORAGE'
  // WHY: Probe before the transaction (prisma read); finishedUpload
  // WHY: fails closed to false, preserving the old reset behaviour on error.
  const finished = outcome === 'retry' && !preserveOutput && canPreserve(job) ? await finishedUpload(job) : false
  const { preserve, retry, keepAttempt } = preserveDecision({ job, code, outcome, preserveOutput, deferred, finished })
  await workerTransaction(async tx => {
    const changed = await tx.compressionJob.updateMany({ where: { ...leaseWhere(job),
      ...(expired ? { leaseExpiresAt: { lte: new Date() } } : {}) }, data: attemptData({ job, code, outcome, preserve, retry, keepAttempt }) })
    if (!changed.count) conflict()
    if (!preserve) await detach(tx, job)
    if (job.workerId !== null && job.workerId !== '' && outcome === 'retry') {
      const until = new Date(Date.now() + workerCooldownMs)
      await tx.registeredWorker.updateMany({ where: { id: job.workerId, userId: job.userId }, data: { compressionCooldownUntil: until } })
    }
  })
}

function preserveDecision({ job, code, outcome, preserveOutput, deferred, finished }: {
  job: CompressionJob; code: string; outcome: EndAttemptOptions['outcome']; preserveOutput: boolean; deferred: boolean; finished: boolean
}) {
  const preserve = (preserveOutput || finishingPreservation(job, code) || finished) && canPreserve(job)
  const retry = deferred || preserve || (outcome === 'retry' && job.attempt < maxAttempts)
  return { preserve, retry, keepAttempt: deferred || preserve }
}

function attemptData({ job, code, outcome, preserve, retry, keepAttempt }: {
  job: CompressionJob; code: string; outcome: EndAttemptOptions['outcome']; preserve: boolean; retry: boolean; keepAttempt: boolean
}) {
  if (preserve) return { ...attemptTiming(true), workerId: null, leaseHash: null, leaseExpiresAt: null,
    attempt: Math.max(0, job.attempt - 1), validationAttempts: job.validationAttempts + 1, status: 'queued', errorCode: code,
    availableAt: new Date(Date.now() + retryDelay(job.attempt)) }
  return { ...resetAttempt, ...attemptTiming(retry), ...(keepAttempt ? { attempt: Math.max(0, job.attempt - 1) } : {}),
    status: retry ? 'queued' : outcome === 'skip' ? 'skipped' : 'failed', errorCode: code,
    availableAt: new Date(Date.now() + retryDelay(job.attempt)) }
}

export async function review(userId: string, id: string) {
  const job = await prisma.compressionJob.findFirst({ where: { id, userId, status: 'review', OR: [{ mode: 'replace-v2' }, { expiresAt: { gt: new Date() } }],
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

async function prepareReplacement(job: Job) {
  const contentSha256 = job.sha256
  if (!hasValue(job.sourceEtag) || !hasValue(job.outputEtag) || !hasValue(contentSha256)) conflict()
  const original = await inspectSource(job)
  await current(job).requireUnversioned(job.file)
  const originalSha256 = job.file.originalSha256 ?? job.file.contentSha256 ?? original.verifiedSha256
  if (!hasValue(originalSha256)) throw new HttpError(HTTP.CONFLICT, 'COMPRESSION_SOURCE_HASH_REQUIRED', 'A verified source hash is required for replacement.')
  const output = await inspectOutput(job)
  if (!acceptsOutputSize({ task: job.task, input: original.size, output: output.size })) conflict()
  return { original, output, originalSha256, contentSha256 }
}

async function updateAnalysis(tx: Prisma.TransactionClient, { job, next, original, output }: {
  job: Job; next: Omit<Job['file'], 'connectedAccount'>; original: ObjectInfo; output: ObjectInfo
}) {
  const { file } = job
  const kind = job.task === 'video.compress' ? 'video/' : 'image/'
  if (compressionTaskFor(file.mimeType, file.name) !== job.task || !next.mimeType.startsWith(kind)) conflict()
  await retireAi({ tx, userId: job.userId, fileId: file.id, replacement: { before: file, after: next, original, output } })
}

function requireVerifiedCurrent(job: Job) {
  current(job)
  if (job.file.pendingSha256 !== null) conflict()
}

function requireProof(live: Job | null, { job, output, original, contentSha256 }: {
  job: Job; output: ObjectInfo; original: ObjectInfo; contentSha256: string
}): asserts live is Job {
  // WHY: Proof and journal bind the stored pin, not the live HEAD: a HEAD
  // WHY: may flip strong->"" after handoff. inspectOutput already bound the
  // WHY: live generation to the stored pin by size+modified+digest.
  if (!live || live.workerProof !== validationFingerprint(live, live.outputEtag ?? '') || live.sourceVersion !== job.sourceVersion || live.objectId !== output.id || live.sha256 !== contentSha256 ||
    live.sourceEtag !== original.etag || live.outputEtag !== job.outputEtag) conflict()
}

async function replace(job: Job) {
  if (!hasValue(job.outputEtag) || job.workerProof !== validationFingerprint(job, job.outputEtag)) conflict()
  if ((job.mode !== 'review' && job.mode !== 'replace' && job.mode !== 'replace-v2') || job.partialFrames !== null) conflict()
  const { original, output, originalSha256, contentSha256 } = await prepareReplacement(job)
  const published = await workerTransaction(async tx => {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${job.userId} FOR UPDATE`
    await tx.$queryRaw`SELECT id FROM files WHERE id = ${job.fileId} FOR UPDATE`
    const live = await tx.compressionJob.findFirst({ where: { id: job.id, userId: job.userId, file: { user: { status: 'active' } } }, include: includeFile })
    requireProof(live, { job, output, original, contentSha256 })
    requireVerifiedCurrent(live)
    const file = live.file
    const name = await nameFor(tx, live)
    await completeReview(tx, { job, output })
    const accountId = file.connectedAccountId
    const stage = await tx.compressionObject.updateMany({ where: { accountId, jobId: job.id, objectId: output.id,
      state: 'staged', etag: job.outputEtag }, data: { state: 'promote', nextCheck: new Date(), etag: job.outputEtag } })
    if (!stage.count) conflict()
    const replacement = { providerFileId: output.id, storageMimeType: null, mimeType: output.mimeType, sizeBytes: output.size, checksum: output.checksum }
    const version = sourceVersion({ ...file, ...replacement })
    await prepareFrameTransfer(tx, { fileId: file.id, userId: file.userId, previous: live.sourceVersion, version })
    const carried = await carryThumbnail(tx, { file, next: { version, mimeType: output.mimeType } })
    const next = await tx.file.update({ where: { id: file.id }, data: { ...replacement, name, compressedVersion: version,
      thumbnailOverrideSource: overrideSource(file, { version, mimeType: output.mimeType }),
      originalSha256, originalSizeBytes: file.originalSizeBytes ?? original.size,
      contentSha256, pendingSha256: null, verifyAfter: null,
      /* WHY: A carried thumbnail keeps the already-probed dimensions; nulling them would strand the file without resolution because the carried job suppresses a re-thumbnail. */
      mediaIndexedAt: carried ? file.mediaIndexedAt : null, animationDelaysMs: Prisma.DbNull,
      mediaWidth: carried ? file.mediaWidth : null, mediaHeight: carried ? file.mediaHeight : null } })
    await updateAnalysis(tx, { job: live, next, original, output })
    if (!carried) await enqueueInTransaction(tx, { file: next, priority: replacementMediaPriority })
    await tx.compressionObject.create({ data: { accountId, userId: job.userId, jobId: job.id,
      objectId: original.id, bytes: original.size, etag: original.etag, state: 'retire' } })
    return next
  })
  // WHY: The replacement is committed; a full or unavailable preview queue must not fail it.
  if (job.task === 'video.compress') await enqueueRendition(published, true).catch(() => undefined)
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
      await requestVerification(tx, { userId, fileIds: [job.fileId] })
      await delayAi({ tx, userId, fileId: job.fileId })
    } else {
      const changed = await tx.compressionJob.updateMany({ where: { id, userId, status: 'review', objectId: job.objectId },
        data: { status: job.expiresAt && job.expiresAt <= new Date() ? 'expired' : 'discarded', completedAt: new Date(), previewHash: null } })
      if (!changed.count) conflict()
      await detach(tx, job)
      // WHY: Clips belong to the discarded review; they must not be
      // WHY: served after it leaves 'review'. Not discarded in endAttempt:
      // WHY: a leased attempt's next retry re-plans clips with the same
      // WHY: clipId, so discarding there would delete preserved clips.
      await discardClips(tx, job)
    }
  })
}

async function completeReview(tx: Prisma.TransactionClient, { job, output }: { job: Job; output: ObjectInfo }) {
  const changed = await tx.compressionJob.updateMany({ where: { id: job.id, status: 'review', OR: [{ mode: 'replace-v2' }, { expiresAt: { gt: new Date() } }] },
    data: { status: 'completed', outputModifiedAt: output.modifiedMs === undefined ? null : new Date(output.modifiedMs), completedAt: new Date(), errorCode: null, previewHash: null, previewSession: null, previewUntil: null, expiresAt: null } })
  if (!changed.count) conflict()
  // WHY: Same tx as the review->completed transition: clips must not be
  // WHY: served after completion (completed-derivative preview falls back to
  // WHY: the full object). Not in endAttempt - a failure-retry re-plans clips
  // WHY: with the same clipId, so discarding there would delete them mid-retry.
  await discardClips(tx, job)
}
