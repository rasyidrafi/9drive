import { z } from 'zod'
import { processingObjectKey } from '../workers/processing-object.js'
import { recoveredPin, thumbnailPresentationPin } from './recovered-input.js'
import { assertOriginalPreviewAllowed } from '../recovery/restrictions.js'
import { HTTP } from '../../utils/http-status.js'
import type { MediaJob } from '@prisma/client'
import { profileVersion } from './profile.js'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { manualFrameKind } from '../renditions/queue.js'
import { enqueue, taskFor } from './queue.js'
import { randomBytes } from 'node:crypto'
import { thumbnailArtifact } from './artifact.js'
import { artifactNeedsRepair, signArtifactGet } from '../s3/direct-artifact.js'
import {
  activeThumbnailOverride, sourceVersion, thumbnailSourceSelect, thumbnailVersion,
  type QueueSource, type ThumbnailSource,
} from './version.js'

function staleThumbnail(): HttpError {
  return new HttpError(HTTP.CONFLICT, 'THUMBNAIL_VERSION_STALE', 'Thumbnail version is stale.')
}

export function assertThumbnailVersion(file: ThumbnailSource, version: string): void {
  if (thumbnailVersion(file) !== version) throw staleThumbnail()
}

// WHY: Output reads and queue writes can race trash, transfer, or replacement.
export async function assertThumbnailCurrent(file: ThumbnailSource): Promise<void> {
  const current = await prisma.file.findUnique({
    where: { id: file.id, userId: file.userId, status: 'active', deletedAt: null, pendingSha256: null },
    select: thumbnailSourceSelect,
  })
  if (!current) throw new HttpError(HTTP.NOT_FOUND, 'NOT_FOUND', 'Resource not found.')
  if (thumbnailVersion(current) !== thumbnailVersion(file)) throw staleThumbnail()
}

type JobSnapshot = Pick<MediaJob, 'id' | 'status' | 'outputKey' | 'outputBytes' | 'priority' | 'updatedAt'> & { sourceEtag?: string | null }
const INTERACTIVE_THUMBNAIL_PRIORITY = 100
type Lookup = QueueSource & ThumbnailSource & {
  jobStatus: string | null; jobTask: string | null; jobSource: string | null
  jobId: string | null; sourceEtag: string | null; outputKey: string | null; outputBytes: number | null; priority: number | null; updatedAt: Date | null
}

// DESIGN: The joined job is only a hint; fall back to the exact key on identity mismatch.
export async function lookupThumbnail(userId: string, fileId: string) {
  const files = await prisma.$queryRaw<Lookup[]>`
    SELECT f.id, f.user_id AS userId, f.provider, f.connected_account_id AS connectedAccountId,
           f.provider_file_id AS providerFileId, f.checksum, f.size_bytes AS sizeBytes,
           f.mime_type AS mimeType, f.status, f.deleted_at AS deletedAt,
           f.thumbnailOverrideVersion, f.thumbnailOverrideSource,
           j.task AS jobTask, j.sourceVersion AS jobSource, j.status AS jobStatus,
           j.id AS jobId, j.sourceEtag, j.outputKey, j.outputBytes, j.priority, j.updatedAt
    FROM files f LEFT JOIN media_jobs j ON j.fileId = f.id AND j.userId = f.user_id
      AND j.profileVersion = ${profileVersion}
    WHERE f.id = ${fileId} AND f.user_id = ${userId} AND f.status = 'active' AND f.deleted_at IS NULL AND f.pending_sha256 IS NULL
    ORDER BY j.updatedAt DESC LIMIT 1`
  const file = files.at(0)
  if (file === undefined) throw new HttpError(HTTP.NOT_FOUND, 'NOT_FOUND', 'Resource not found.')
  const job = file.jobStatus === null ? null :
    file.jobTask === taskFor(file.mimeType) && file.jobSource === sourceVersion(file) &&
    file.jobId !== null && file.priority !== null && file.updatedAt !== null
      ? { id: file.jobId, status: file.jobStatus, sourceEtag: file.sourceEtag, outputKey: file.outputKey, outputBytes: file.outputBytes, priority: file.priority, updatedAt: file.updatedAt }
      : undefined
  return { file, job }
}

// DESIGN: Only read stored output for an already-authorized active file.
const MAX_FRAME_KEY_LENGTH = 512
const MAX_FRAME_BYTES = 8_388_608
const frameReceipt = z.strictObject({ key: z.string().max(MAX_FRAME_KEY_LENGTH), mime: z.literal('image/webp'),
  bytes: z.number().int().positive().max(MAX_FRAME_BYTES), digest: z.string().regex(/^[a-f0-9]{64}$/) })

const frameRequestBytes = 32

async function repairOverride(file: ThumbnailSource, version: string) {
  const row = await prisma.thumbnailOverride.findUnique({ where: { fileId: file.id, version },
    select: { timestampMs: true, file: { select: { thumbnailPositionX: true, thumbnailPositionY: true } } } })
  if (row?.timestampMs == null) return
  const requestSource = sourceVersion(file)
  const { thumbnailPositionX, thumbnailPositionY } = row.file
  await prisma.thumbnailOverride.updateMany({ where: {
    fileId: file.id, version, requestId: null, requestStatus: null, timestampMs: row.timestampMs,
    file: { userId: file.userId, status: 'active', deletedAt: null, pendingSha256: null, thumbnailOverrideSource: requestSource,
      thumbnailOverrideVersion: version, thumbnailPositionX, thumbnailPositionY },
  }, data: {
    requestId: randomBytes(frameRequestBytes).toString('hex'), requestSource,
    requestTimestampMs: row.timestampMs, requestX: thumbnailPositionX, requestY: thumbnailPositionY,
    requestStatus: 'queued', attempts: 0, availableAt: new Date(), claimToken: null, claimExpiresAt: null,
  } })
}

async function readOverride(file: QueueSource & ThumbnailSource, kind: 'thumbnail' | 'poster'): Promise<string> {
  const version = activeThumbnailOverride(file)
  if (version === undefined) throw staleThumbnail()
  const row = await prisma.thumbnailOverride.findUnique({ where: { fileId: file.id, version },
    select: { thumbnailReceipt: true, posterReceipt: true } })
  const receipt = frameReceipt.safeParse(kind === 'thumbnail' ? row?.thumbnailReceipt : row?.posterReceipt)
  if (!receipt.success) throw staleThumbnail()
  const { key, digest } = receipt.data
  const id = key.split('/')[2]
  if (!id || key !== processingObjectKey({ jobId: id, name: `${kind}.webp`, digest })) throw staleThumbnail()
  const url = await signArtifactGet(file, receipt.data).catch(async (error: unknown) => {
    if (!artifactNeedsRepair(error)) throw error
    await repairOverride(file, version)
    throw staleThumbnail()
  })
  await assertThumbnailCurrent(file)
  await assertOriginalPreviewAllowed(file)
  return url
}

function matchesPresentation(job: JobSnapshot | null, pin: string | null) {
  const source = job?.sourceEtag
  return recoveredPin(source) ? source === pin : pin === null
}

// DESIGN: The caller must authorize both the active file and its preview capability.
export async function getOverridePoster(file: QueueSource & ThumbnailSource, version: string): Promise<string> {
  assertThumbnailVersion(file, version)
  if (manualFrameKind(file) === undefined || activeThumbnailOverride(file) === undefined) {
    throw new HttpError(HTTP.NOT_FOUND, 'MEDIA_UNAVAILABLE', 'Poster unavailable.')
  }
  return await readOverride(file, 'poster')
}

export async function getThumbnail(file: QueueSource & ThumbnailSource, { snapshot, recoveryVersion }: {
  snapshot?: JobSnapshot | null; recoveryVersion?: string
} = {}): Promise<string | null> {
  try {
    const pin = await thumbnailPresentationPin(file)
    if (recoveryVersion !== undefined && !pin?.startsWith(`recovery:${recoveryVersion}:`)) throw staleThumbnail()
    return await resolveThumbnail(file, { snapshot, pin })
  } catch (error) {
    if (!(error instanceof HttpError) || error.code !== 'ARTIFACT_VERIFYING') throw error
    await assertThumbnailCurrent(file)
    return null
  }
}

async function resolveThumbnail(file: QueueSource & ThumbnailSource, { snapshot, pin }: {
  snapshot?: JobSnapshot | null; pin: string | null
}): Promise<string | null> {
  // WHY: Manual frames are generated from the original and must never bypass a repair.
  if (pin === null && activeThumbnailOverride(file) !== undefined) return await readOverride(file, 'thumbnail')
  const task = taskFor(file.mimeType)
  if (!task) throw new HttpError(HTTP.UNSUPPORTED_MEDIA_TYPE, 'MEDIA_UNSUPPORTED', 'Unsupported thumbnail format.')
  const identity = { fileId: file.id, task, sourceVersion: sourceVersion(file) }
  const { artifact, job } = await thumbnailPublication({ identity, userId: file.userId, snapshot })
  if (artifact && matchesPresentation(job, pin)) {
    const url = await signArtifactGet(file, artifact).catch((error: unknown) => {
      if (!artifactNeedsRepair(error)) throw error
      return null
    })
    await assertThumbnailCurrent(file)
    if (await thumbnailPresentationPin(file) !== pin) throw staleThumbnail()
    if (url !== null) return url
  }
  if (job?.status === 'failed') {
    await assertThumbnailCurrent(file)
    throw new HttpError(HTTP.UNPROCESSABLE_CONTENT, 'MEDIA_FAILED', 'Thumbnail generation failed.')
  }
  await ensureThumbnailQueued(file, { task, job })
  await assertThumbnailCurrent(file)
  return null
}

type ThumbnailPublication = {
  identity: { fileId: string; task: string; sourceVersion: string }
  userId: string; snapshot?: JobSnapshot | null
}

const thumbnailJobSelect = { id: true, status: true, sourceEtag: true, outputKey: true, outputBytes: true, priority: true, updatedAt: true } as const

async function thumbnailPublication(lookup: ThumbnailPublication): Promise<{ artifact: Artifact | null; job: JobSnapshot | null }> {
  const publication = await findThumbnailArtifact(lookup)
  if (publication) return publication
  const job = await currentThumbnailJob(lookup)
  return { artifact: completedArtifact(job), job }
}

async function findThumbnailArtifact({ identity, userId, snapshot }: ThumbnailPublication) {
  const current = completedArtifact(snapshot ?? null)
  if (current && snapshot) return { artifact: current, job: snapshot }
  // WHY: The stable role may have several execution records. A pointer is not proof of bytes.
  const completed = await prisma.mediaJob.findMany({
    where: { ...identity, userId, status: 'completed', outputKey: { not: null } },
    select: thumbnailJobSelect, orderBy: [{ completedAt: 'desc' }, { id: 'desc' }],
  })
  for (const job of completed) {
    const artifact = completedArtifact(job)
    if (artifact) return { artifact, job }
  }
  return null
}

async function currentThumbnailJob({ identity, userId, snapshot }: ThumbnailPublication): Promise<JobSnapshot | null> {
  if (snapshot !== undefined) return snapshot
  return await prisma.mediaJob.findUnique({
    where: { fileId_task_sourceVersion_profileVersion: { ...identity, profileVersion }, userId }, select: thumbnailJobSelect,
  })
}

type Artifact = { key: string; bytes: number; digest: string; mime: string }

function completedArtifact(job: JobSnapshot | null): Artifact | null {
  return job?.status === 'completed' ? thumbnailArtifact(job) : null
}

type ThumbnailTask = NonNullable<ReturnType<typeof taskFor>>

async function assertThumbnailAvailable(file: ThumbnailSource, available: boolean): Promise<void> {
  if (available) return
  await assertThumbnailCurrent(file)
  throw new HttpError(HTTP.NOT_FOUND, 'MEDIA_UNAVAILABLE', 'Thumbnail unavailable.')
}

async function isThumbnailTaskEnabled(userId: string, task: ThumbnailTask): Promise<boolean> {
  const policy = await prisma.mediaPolicy.findUnique({ where: { userId } })
  if (!policy) return true
  return task === 'image.thumbnail' ? policy.imageEnabled : policy.videoEnabled
}

async function ensureThumbnailQueued(
  file: QueueSource & ThumbnailSource,
  { task, job }: { task: ThumbnailTask; job: JobSnapshot | null },
): Promise<void> {
  if (job?.status === 'leased') return
  if (job?.status === 'queued' && job.priority >= INTERACTIVE_THUMBNAIL_PRIORITY) {
    await assertThumbnailAvailable(file, await isThumbnailTaskEnabled(file.userId, task))
    return
  }
  const queued = await enqueue({ file, priority: INTERACTIVE_THUMBNAIL_PRIORITY, repair: job?.status === 'completed' ? job : undefined })
  await assertThumbnailAvailable(file, queued !== null)
}
