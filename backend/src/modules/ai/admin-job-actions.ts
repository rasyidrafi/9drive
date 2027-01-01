import { Prisma } from '@prisma/client'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { workerTransaction } from '../workers/runtime.js'
import { clearedAttempt, lockMediaFiles, manualJob, wakeQueue } from './admin-job-write.js'
import { jobNotFound, ownedJobs } from './admin-jobs.js'
import { delayAi } from './compression.js'
import { isVideo, mediaAllowsTask } from './media-task-policy.js'
import { findProfile } from './profiles.js'
import { lockPeopleRevision, removePublishedResult, replacementConflict } from './result-publication.js'
import { resultSourceVersion } from './result-source.js'
import { isModelAgnostic } from './tasks.js'

const FACE_ANALYSIS = 'face.analysis'
const terminalStatuses = ['completed', 'failed', 'cancelled', 'deleted']

type RequeueRequest = {
  userId: string
  id: string
  faceConsent: boolean
  videoFaceConsent: boolean
  reprocess: boolean
  expectedResultId?: string
  confirmReplace?: boolean
}
function requeueConflict(reprocess: boolean) {
  return reprocess
    ? new HttpError(HTTP.CONFLICT, 'AI_JOB_NOT_TERMINAL', 'Only terminal jobs can be reprocessed.')
    : new HttpError(HTTP.CONFLICT, 'AI_JOB_NOT_FAILED', 'Only failed jobs can be retried.')
}

async function requireActiveOwner(tx: Prisma.TransactionClient, userId: string) {
  const owners = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM users WHERE id = ${userId} AND status = 'active' AND role = 'admin' FOR SHARE`
  if (owners.length === 0) throw new HttpError(HTTP.FORBIDDEN, 'ADMIN_REQUIRED', 'Administrator access required.')
}

async function lockRequeueFile(
  tx: Prisma.TransactionClient,
  {
    userId,
    fileId,
    task,
    videoFaceConsent,
  }: { userId: string; fileId: string; task: string; videoFaceConsent: boolean },
) {
  const file = (
    await lockMediaFiles(tx, { userId, filter: Prisma.sql`AND id = ${fileId}`, limit: 1 })
  ).at(0)
  if (!file) throw jobNotFound()
  if (!mediaAllowsTask(file.mimeType, task) || (isVideo(file.mimeType) && !videoFaceConsent))
    throw new HttpError(
      HTTP.BAD_REQUEST,
      'AI_VIDEO_NOT_ALLOWED',
      'Video requires enabled face analysis and explicit video consent.',
    )
  return file
}

function retryCanvas({ job, request, sourceVersion }: { job: LockedJob; request: RequeueRequest; sourceVersion: string }) {
  // WHY: Retry keeps the saved coordinate basis; reprocess explicitly samples again.
  if (request.reprocess || job.task !== FACE_ANALYSIS || job.automaticRevoked ||
    job.sourceVersion !== sourceVersion || job.frameDigests === null) return {}
  return { frameDigests: job.frameDigests }
}

async function queueAgain(request: RequeueRequest) {
  const { userId, id, faceConsent, videoFaceConsent, reprocess } = request
  const where = { ...ownedJobs(userId), id }
  await workerTransaction(async (tx) => {
    await requireActiveOwner(tx, userId)
    const candidate = await tx.aiJob.findFirst({ where, select: { fileId: true, task: true } })
    if (!candidate) throw jobNotFound()
    if (candidate.task === FACE_ANALYSIS && !faceConsent)
      throw new HttpError(HTTP.BAD_REQUEST, 'AI_FACE_CONSENT_REQUIRED', 'Confirm face analysis.')
    const file = await lockRequeueFile(tx, {
      userId,
      fileId: candidate.fileId,
      task: candidate.task,
      videoFaceConsent,
    })
    const job = await lockedJob(tx, { userId, id })
    if (reprocess ? !terminalStatuses.includes(job.status) : job.status !== 'failed') throw requeueConflict(reprocess)
    const video = isVideo(file.mimeType)
    await requireRequeueProfile(tx, { job, video })
    const sourceVersion = resultSourceVersion(file)
    const intent = await replacementIntent(tx, { job, request, sourceVersion })
    const inputPreparationId = await retryInputPreparation(tx, { job, request, sourceVersion })

    await tx.aiJob.update({
      where: { id },
      data: {
        ...clearedAttempt,
        ...intent,
        ...retryCanvas({ job, request, sourceVersion }),
        videoFaceConsent: video,
        executionModelId: null,
        executionModelRevision: null,
        ...manualJob,
        ...(typeof job.inputPreparationId === 'string' ? { inputPreparationId } : {}),
        status: 'queued',
        attempt: 0,
        availableAt: new Date(),
      },
    })
    await delayAi({ tx, userId, fileId: job.fileId })
  })
  wakeQueue(1)
  return { queued: 1 }
}

async function lockedJob(tx: Prisma.TransactionClient, { userId, id }: { userId: string; id: string }) {
  await tx.$queryRaw`SELECT id FROM ai_jobs WHERE id = ${id} AND user_id = ${userId} FOR UPDATE`
  const job = await tx.aiJob.findFirst({ where: { ...ownedJobs(userId), id }, include: { published: {
    select: { id: true, sourceVersion: true },
  } } })
  if (!job) throw jobNotFound()
  return job
}

type LockedJob = Awaited<ReturnType<typeof lockedJob>>

async function retryInputPreparation(tx: Prisma.TransactionClient, { job, request, sourceVersion }: {
  job: LockedJob; request: RequeueRequest; sourceVersion: string
}) {
  if (request.reprocess || typeof job.inputPreparationId !== 'string' || job.sourceVersion !== sourceVersion) return null
  const id = job.inputPreparationId
  await tx.aiInputPreparation.updateMany({ where: { id, userId: job.userId, fileId: job.fileId, sourceVersion, status: 'failed' },
    data: { status: 'pending', attempt: 0, availableAt: new Date() } })
  return id
}

async function requireRequeueProfile(tx: Prisma.TransactionClient, { job, video }: { job: LockedJob; video: boolean }) {
  if (job.profileId === null && isModelAgnostic(job.task)) return
  const profile = findProfile(job)
  if (!profile || profile.id !== job.profileId || (video && !profile.video)) {
    throw new HttpError(HTTP.BAD_REQUEST, 'AI_GRANT_NOT_ALLOWED', 'Unsupported execution profile.')
  }
  const scopes = await tx.$queryRaw<{ scopeEpoch: number }[]>`
    SELECT scope_epoch AS scopeEpoch FROM ai_owner_profiles WHERE user_id = ${job.userId}
      AND profile_id = ${profile.id} AND disposition = 'available' FOR SHARE`
  if (scopes.length === 0) throw new HttpError(HTTP.CONFLICT, 'AI_PROFILE_UNAVAILABLE', 'Execution profile is unavailable.')
}

async function replacementIntent(tx: Prisma.TransactionClient, { job, request, sourceVersion }: {
  job: LockedJob; request: RequeueRequest; sourceVersion: string
}) {
  if (job.published === null) return unpublishedIntent({ job, request, sourceVersion })
  if (job.published.sourceVersion !== sourceVersion) throw replacementConflict()
  const revision = job.task === FACE_ANALYSIS ? await lockPeopleRevision(tx, job.userId) : null
  if (!request.reprocess) {
    if (job.baseResultId !== job.published.id || job.baseRevision !== revision) throw replacementConflict()
    return { sourceVersion, baseResultId: job.baseResultId, baseRevision: job.baseRevision }
  }
  if (request.expectedResultId !== job.published.id) throw replacementConflict()
  if (job.task === FACE_ANALYSIS && request.confirmReplace !== true) {
    await requireNoPeopleObservations(tx, { userId: job.userId, resultId: job.published.id })
  }
  return { sourceVersion, baseResultId: job.published.id, baseRevision: revision }
}

function unpublishedIntent({ job, request, sourceVersion }: { job: LockedJob; request: RequeueRequest; sourceVersion: string }) {
  if (request.expectedResultId !== undefined || job.baseResultId !== null) throw replacementConflict()
  return { sourceVersion: request.reprocess ? sourceVersion : job.sourceVersion, baseResultId: null, baseRevision: null }
}

async function requireNoPeopleObservations(tx: Prisma.TransactionClient, where: { userId: string; resultId: string }) {
  const face = await tx.aiPeopleFace.findFirst({ where, select: { id: true } })
  if (face !== null) throw new HttpError(HTTP.CONFLICT, 'AI_REPLACE_CONFIRMATION_REQUIRED', 'Confirm replacement of People observations.')
}

type JobActionOptions = {
  userId: string
  id: string
  faceConsent?: boolean
  videoFaceConsent?: boolean
  expectedResultId?: string
  confirmReplace?: boolean
}

export function retryJob({
  userId,
  id,
  faceConsent = false,
  videoFaceConsent = false,
}: JobActionOptions) {
  return queueAgain({ userId, id, faceConsent, videoFaceConsent, reprocess: false })
}

export function reprocessJob({
  userId,
  id,
  faceConsent = false,
  videoFaceConsent = false,
  expectedResultId,
  confirmReplace,
}: JobActionOptions) {
  return queueAgain({ userId, id, faceConsent, videoFaceConsent, expectedResultId, confirmReplace, reprocess: true })
}

async function tombstoneJob({
  userId,
  id,
  status,
}: {
  userId: string
  id: string
  status: 'cancelled' | 'deleted'
}) {
  const where = { ...ownedJobs(userId), id }
  const conflict = () =>
    status === 'cancelled'
      ? new HttpError(HTTP.CONFLICT, 'AI_JOB_NOT_QUEUED', 'Only queued jobs can be cancelled.')
      : new HttpError(
          HTTP.CONFLICT,
          'AI_JOB_NOT_COMPLETED',
          'Only published results can be deleted.',
        )
  await workerTransaction(async (tx) => {
    await requireActiveOwner(tx, userId)
    const candidate = await tx.aiJob.findFirst({ where, select: { fileId: true } })
    if (!candidate) throw jobNotFound()
    await tx.$queryRaw`SELECT id FROM files WHERE id = ${candidate.fileId} AND user_id = ${userId} FOR SHARE`
    const job = await lockedJob(tx, { userId, id })
    if (status === 'cancelled' && job.status !== 'queued') throw conflict()
    if (status === 'deleted') {
      if (!job.published) throw conflict()
      if (job.task === FACE_ANALYSIS) await lockPeopleRevision(tx, userId)
      await removePublishedResult(tx, { id: job.published.id, task: job.task, profileId: job.profileId, userId })
    }
    // WHY: Keep a tombstone so the upload reconciler cannot resurrect this job.
    await tx.aiJob.update({ where: { id }, data: { ...clearedAttempt, status, baseResultId: null, baseRevision: null } })
  })
  return { status }
}

export function cancelJob(userId: string, id: string) {
  return tombstoneJob({ userId, id, status: 'cancelled' })
}

export function deleteJobResult(userId: string, id: string) {
  return tombstoneJob({ userId, id, status: 'deleted' })
}
