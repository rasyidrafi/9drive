import { Prisma } from '@prisma/client'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { workerTransaction } from '../workers/runtime.js'
import { lockMediaFiles, manualJob, type MediaFile, wakeQueue } from './admin-job-write.js'
import { lockWorker } from './admin-workers.js'
import { delayAiForFiles } from './compression.js'
import { enrollmentGrantsSchema } from './enrollment.js'
import { isVideo, mediaAllowsTask } from './media-task-policy.js'
import { type Grant, matchesGrant, type modelAgnosticTasks, queueProfile } from './tasks.js'
import { loadCurrentTaxonomy } from './taxonomy-repository.js'

const BACKFILL_SIZE = 100

type EnqueueTarget =
  | { workerId: string; grant: Grant; faceConsent?: boolean; videoFaceConsent?: boolean }
  | { grant: { task: (typeof modelAgnosticTasks)[number] } }

type EnqueueBatch = {
  userId: string
  target: EnqueueTarget
  selectFiles: (tx: Prisma.TransactionClient) => Promise<MediaFile[]>
  batchSize: number
  explicit?: boolean
}
async function checkEnqueueWorker(
  tx: Prisma.TransactionClient,
  { userId, target }: Pick<EnqueueBatch, 'userId' | 'target'>,
) {
  if (!('workerId' in target)) return
  const worker = await lockWorker(tx, { userId, id: target.workerId })
  if (worker.status === 'revoked')
    throw new HttpError(HTTP.CONFLICT, 'AI_WORKER_REVOKED', 'Worker has been revoked.')
  if (
    !enrollmentGrantsSchema.parse(worker.grants).some((grant) => matchesGrant(grant, target.grant))
  ) {
    throw new HttpError(
      HTTP.BAD_REQUEST,
      'AI_GRANT_NOT_ALLOWED',
      'Worker is not approved for this task and model.',
    )
  }
}

async function enqueue({ userId, target, selectFiles, batchSize, explicit = false }: EnqueueBatch) {
  if (target.grant.task === 'face.analysis' && !('faceConsent' in target && target.faceConsent))
    throw new HttpError(HTTP.BAD_REQUEST, 'AI_FACE_CONSENT_REQUIRED', 'Confirm face analysis.')
  const videoConsent = 'videoFaceConsent' in target && target.videoFaceConsent === true
  const profile =
    'workerId' in target
      ? queueProfile(target.grant)
      : { task: target.grant.task, modelId: '', modelRevision: '' }
  // WHY: Pin the taxonomy version at creation; claim never re-pins.
  const taxonomyVersion = (await loadCurrentTaxonomy()).version
  const result = await workerTransaction(async (tx) => {
    await checkEnqueueWorker(tx, { userId, target })
    const rows = await selectFiles(tx)
    const page = rows.slice(0, batchSize)
    const files = page.filter(
      (file) =>
        mediaAllowsTask(file.mimeType, profile.task) && (!isVideo(file.mimeType) || videoConsent),
    )
    const skipped = page.length - files.length
    if (explicit && skipped)
      throw new HttpError(
        HTTP.BAD_REQUEST,
        'AI_VIDEO_NOT_ALLOWED',
        'Video requires enabled face analysis and explicit video consent.',
      )
    const queued = await writeManualJobs(tx, { userId, files, profile, taxonomyVersion })
    return {
      queued,
      ...(skipped ? { skipped } : {}),
      nextCursor: rows.length > batchSize ? page[page.length - 1].id : null,
    }
  })
  wakeQueue(result.queued)
  return result
}

async function writeManualJobs(
  tx: Prisma.TransactionClient,
  {
    userId,
    files,
    profile,
    taxonomyVersion,
  }: {
    userId: string
    files: MediaFile[]
    profile: ReturnType<typeof queueProfile>
    taxonomyVersion: number
  },
) {
  const { count } = files.length
    ? await tx.aiJob.createMany({
        data: files.map(({ id: fileId, mimeType }) => ({
          userId,
          fileId,
          ...profile,
          taxonomyVersion,
          videoFaceConsent: isVideo(mimeType),
        })),
        skipDuplicates: true,
      })
    : { count: 0 }
  if (files.length)
    await tx.aiJob.updateMany({
      where: {
        userId,
        fileId: { in: files.map((file) => file.id) },
        ...profile,
        status: 'queued',
        OR: [{ automatic: true }, { automaticRevoked: true }],
      },
      data: manualJob,
    })
  await delayAiForFiles({
    tx,
    userId,
    fileIds: files.map((file) => file.id),
  })
  return count
}

type EnqueueRequest = Pick<EnqueueBatch, 'userId' | 'target'>

export async function enqueueJobs({
  userId,
  target,
  fileIds,
}: EnqueueRequest & { fileIds: string[] }) {
  const ids = [...new Set(fileIds)]
  const { queued, skipped } = await enqueue({
    userId,
    target,
    selectFiles: (tx) =>
      lockMediaFiles(tx, {
        userId,
        filter: Prisma.sql`AND id IN (${Prisma.join(ids)})`,
        limit: fileIds.length,
      }),
    batchSize: fileIds.length,
    explicit: ids.length === 1,
  })
  return { queued, ...(skipped !== undefined ? { skipped } : {}) }
}

export function backfillJobs({ userId, target, cursor }: EnqueueRequest & { cursor?: string }) {
  return enqueue({
    userId,
    target,
    selectFiles: (tx) =>
      lockMediaFiles(tx, {
        userId,
        filter: cursor === undefined ? Prisma.empty : Prisma.sql`AND id > ${cursor}`,
        limit: BACKFILL_SIZE + 1,
      }),
    batchSize: BACKFILL_SIZE,
  })
}
