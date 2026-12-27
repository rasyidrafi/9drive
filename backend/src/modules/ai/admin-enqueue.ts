import { Prisma } from '@prisma/client'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { workerTransaction } from '../workers/runtime.js'
import { lockMediaFiles, manualJob, type MediaFile, wakeQueue } from './admin-job-write.js'
import { lockWorker } from './admin-workers.js'
import { type BackfillScope, decodeBackfillCursor, encodeBackfillCursor } from './backfill-cursor.js'
import { delayAiForFiles } from './compression.js'
import { enrollmentGrantsSchema } from './enrollment.js'
import { isVideo, mediaAllowsTask } from './media-task-policy.js'
import { lockOwnerProfile, profileUnavailable } from './owner-profile.js'
import { findProfile, type ProfileSpec } from './profiles.js'
import { type Grant, matchesGrant, type modelAgnosticTasks } from './tasks.js'
import { loadCurrentTaxonomy } from './taxonomy-repository.js'

const BACKFILL_SIZE = 100

type EnqueueTarget =
  | { workerId: string; grant: Grant & { task: ProfileSpec['task'] }; faceConsent?: boolean; videoFaceConsent?: boolean }
  | { grant: { task: (typeof modelAgnosticTasks)[number] } }

type EnqueueRequest = { userId: string; target: EnqueueTarget }
type EnqueueBatch = EnqueueRequest & ({ fileIds: string[] } | { cursor: string | undefined })

async function checkEnqueueWorker(
  tx: Prisma.TransactionClient,
  { userId, target }: EnqueueRequest,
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

function resolveTarget(target: EnqueueTarget) {
  const { task } = target.grant
  if (!('workerId' in target)) return { spec: undefined, task, videoConsent: false }
  const spec = findProfile(target.grant)
  if (spec === undefined)
    throw new HttpError(HTTP.BAD_REQUEST, 'AI_PROFILE_NOT_ALLOWED', 'Choose a catalog profile for this task.')
  if (task === 'face.analysis' && target.faceConsent !== true)
    throw new HttpError(HTTP.BAD_REQUEST, 'AI_FACE_CONSENT_REQUIRED', 'Confirm face analysis.')
  return { spec, task, videoConsent: target.videoFaceConsent === true }
}

async function requireEnqueueOwner(tx: Prisma.TransactionClient, userId: string) {
  const owners = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM users WHERE id = ${userId} AND status = 'active' AND role = 'admin' FOR SHARE
  `
  if (owners.length === 0) throw new HttpError(HTTP.FORBIDDEN, 'ADMIN_REQUIRED', 'Administrator access required.')
}

function backfillScope({ userId, target }: EnqueueRequest, options: Pick<BackfillScope, 'profileId' | 'videoConsent' | 'scopeEpoch'>): BackfillScope {
  const scope = { userId, task: target.grant.task, ...options }
  if (!('workerId' in target)) return scope
  const { modelId, modelRevision } = target.grant
  return { ...scope, workerId: target.workerId, modelId, modelRevision }
}

async function enqueueScopeEpoch(tx: Prisma.TransactionClient, { userId, profileId }: Pick<BackfillScope, 'userId' | 'profileId'>) {
  if (profileId === null) return 0
  const scope = await lockOwnerProfile(tx, { userId, profileId })
  if (scope.disposition !== 'available') throw profileUnavailable()
  return scope.scopeEpoch
}

async function lockEnqueueScope(tx: Prisma.TransactionClient, request: EnqueueRequest) {
  const { userId, target } = request
  const { spec, task, videoConsent } = resolveTarget(target)
  await checkEnqueueWorker(tx, request)
  await requireEnqueueOwner(tx, userId)
  const profile = spec === undefined
    ? { task, profileId: null, modelId: '', modelRevision: '' }
    : { task, profileId: spec.id, modelId: spec.modelId, modelRevision: spec.modelRevision }
  const { profileId } = profile
  const scopeEpoch = await enqueueScopeEpoch(tx, { userId, profileId })
  return {
    profile,
    cursorScope: backfillScope(request, { profileId, videoConsent, scopeEpoch }),
    allowVideo: videoConsent && spec?.video === true,
  }
}

async function selectBackfillPage(tx: Prisma.TransactionClient, { scope, cursor }: { scope: BackfillScope; cursor?: string }) {
  const [after, cutoff] = cursor === undefined
    ? [null, (await tx.$queryRaw<{ ts: Date }[]>`SELECT UTC_TIMESTAMP(3) AS ts`)[0].ts.toISOString()] as const
    : decodeBackfillCursor(cursor, scope)
  const rows = await lockMediaFiles(tx, {
    userId: scope.userId,
    filter: Prisma.sql`AND created_at < ${new Date(cutoff)} ${after === null ? Prisma.empty : Prisma.sql`AND id > ${after}`}`,
    limit: BACKFILL_SIZE + 1,
  })
  const page = rows.slice(0, BACKFILL_SIZE)
  return {
    page,
    nextCursor: rows.length > BACKFILL_SIZE ? encodeBackfillCursor([page[page.length - 1].id, cutoff], scope) : null,
  }
}

async function selectExplicitFiles(tx: Prisma.TransactionClient, { userId, fileIds }: { userId: string; fileIds: string[] }) {
  const page = await lockMediaFiles(tx, {
    userId,
    filter: Prisma.sql`AND id IN (${Prisma.join(fileIds)})`,
    limit: fileIds.length,
  })
  return { page, nextCursor: null }
}

async function enqueue(request: EnqueueBatch) {
  const { userId } = request
  const fileIds = 'fileIds' in request ? request.fileIds : undefined
  // WHY: Pin the taxonomy version at creation; claim never re-pins.
  const taxonomyVersion = (await loadCurrentTaxonomy()).version
  const result = await workerTransaction(async (tx) => {
    const { profile, cursorScope, allowVideo } = await lockEnqueueScope(tx, request)
    const { page, nextCursor } = 'fileIds' in request
      ? await selectExplicitFiles(tx, { userId, fileIds: request.fileIds })
      : await selectBackfillPage(tx, { scope: cursorScope, cursor: request.cursor })
    const files = page.filter(
      (file) =>
        mediaAllowsTask(file.mimeType, profile.task) && (!isVideo(file.mimeType) || allowVideo),
    )
    if (fileIds?.length === 1 && page.length !== files.length)
      throw new HttpError(
        HTTP.BAD_REQUEST,
        'AI_VIDEO_NOT_ALLOWED',
        'Video requires enabled face analysis and explicit video consent.',
      )
    const queued = await writeManualJobs(tx, { userId, files, profile, taxonomyVersion, adoptQueued: fileIds !== undefined })
    const skipped = (fileIds?.length ?? page.length) - (fileIds ? files.length : queued)
    return {
      queued,
      ...(skipped ? { skipped } : {}),
      nextCursor,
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
    adoptQueued,
  }: {
    userId: string
    files: MediaFile[]
    profile: Awaited<ReturnType<typeof lockEnqueueScope>>['profile']
    taxonomyVersion: number
    adoptQueued: boolean
  },
) {
  if (!files.length) return 0
  const where = { userId, fileId: { in: files.map(file => file.id) }, ...profile }
  const occupied = adoptQueued ? [] : await tx.aiJob.findMany({ where, select: { fileId: true } })
  const occupiedIds = new Set(occupied.map(row => row.fileId))
  const candidates = files.filter(file => !occupiedIds.has(file.id))
  const { count } = candidates.length
    ? await tx.aiJob.createMany({
        data: candidates.map(({ id: fileId, mimeType }) => ({
          userId,
          fileId,
          ...profile,
          taxonomyVersion,
          videoFaceConsent: isVideo(mimeType),
        })),
        skipDuplicates: true,
      })
    : { count: 0 }
  if (adoptQueued)
    await tx.aiJob.updateMany({
      where: {
        ...where,
        status: 'queued',
        published: { is: null },
        OR: [{ automatic: true }, { automaticRevoked: true }],
      },
      data: manualJob,
    })
  if (count > 0 || adoptQueued) await delayAiForFiles({
    tx,
    userId,
    fileIds: candidates.map((file) => file.id),
  })
  return count
}

export async function enqueueJobs({
  userId,
  target,
  fileIds,
}: EnqueueRequest & { fileIds: string[] }) {
  const { queued, skipped } = await enqueue({ userId, target, fileIds: [...new Set(fileIds)] })
  return { queued, ...(skipped !== undefined ? { skipped } : {}) }
}

export function backfillJobs({ userId, target, cursor }: EnqueueRequest & { cursor?: string }) {
  return enqueue({ userId, target, cursor })
}
