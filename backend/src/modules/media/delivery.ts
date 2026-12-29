import { assertLegacyPreviewAllowed } from '../recovery/restrictions.js'
import { HTTP } from '../../utils/http-status.js'
import type { MediaJob } from '@prisma/client'
import { profileVersion } from './profile.js'
import { createHash } from 'node:crypto'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { manualFrameKind } from '../renditions/queue.js'
import { enqueue, taskFor } from './queue.js'
import { readOutput } from './storage.js'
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

// WHY: A repair can change bytes without changing the owner-scoped rendition identity.
export function thumbnailETag(file: ThumbnailSource, data: Buffer): string {
  const digest = createHash('sha256')
    .update('9drive-thumbnail-etag-v1\0')
    .update(thumbnailVersion(file))
    .update('\0')
    .update(data)
    .digest('hex')
  return `"${digest}"`
}

// WHY: If-None-Match is weak, If-Match is strong, and quoted tags can contain commas.
export function matchesThumbnailETag({ header, etag, weak = true }: { header: string | undefined; etag: string; weak?: boolean }): boolean {
  if (header === undefined) return false
  if (header.trim() === '*') return true
  const nextTag = /[ \t,]*((?:W\/)?"[\x21\x23-\x7e\x80-\xff]*")[ \t]*(?:,|(?![\s\S]))/y
  let matches = false
  let end = 0
  for (let match = nextTag.exec(header); match !== null; match = nextTag.exec(header)) {
    const [, tag] = match
    if (tag === etag || weak && tag === `W/${etag}`) matches = true
    end = nextTag.lastIndex
  }
  return matches && !/[^ \t,]/.test(header.slice(end))
}

// WHY: Output reads and queue writes can race trash, transfer, or replacement.
export async function assertThumbnailCurrent(file: ThumbnailSource): Promise<void> {
  const current = await prisma.file.findUnique({
    where: { id: file.id, userId: file.userId, status: 'active', deletedAt: null },
    select: thumbnailSourceSelect,
  })
  if (!current) throw new HttpError(HTTP.NOT_FOUND, 'NOT_FOUND', 'Resource not found.')
  if (thumbnailVersion(current) !== thumbnailVersion(file)) throw staleThumbnail()
}

type JobSnapshot = Pick<MediaJob, 'status' | 'outputKey' | 'priority' | 'updatedAt'>
const INTERACTIVE_THUMBNAIL_PRIORITY = 100
type Lookup = QueueSource & ThumbnailSource & {
  jobStatus: string | null; jobTask: string | null; jobSource: string | null
  outputKey: string | null; priority: number | null; updatedAt: Date | null
}

// DESIGN: The joined job is only a hint; fall back to the exact key on identity mismatch.
export async function lookupThumbnail(userId: string, fileId: string) {
  const files = await prisma.$queryRaw<Lookup[]>`
    SELECT f.id, f.user_id AS userId, f.provider, f.connected_account_id AS connectedAccountId,
           f.provider_file_id AS providerFileId, f.checksum, f.size_bytes AS sizeBytes,
           f.mime_type AS mimeType, f.status, f.deleted_at AS deletedAt,
           f.thumbnailOverrideVersion, f.thumbnailOverrideSource,
           j.task AS jobTask, j.sourceVersion AS jobSource, j.status AS jobStatus,
           j.outputKey, j.priority, j.updatedAt
    FROM files f LEFT JOIN media_jobs j ON j.fileId = f.id AND j.userId = f.user_id
      AND j.profileVersion = ${profileVersion}
    WHERE f.id = ${fileId} AND f.user_id = ${userId} AND f.status = 'active' AND f.deleted_at IS NULL
    ORDER BY j.updatedAt DESC LIMIT 1`
  const file = files.at(0)
  if (file === undefined) throw new HttpError(HTTP.NOT_FOUND, 'NOT_FOUND', 'Resource not found.')
  const job = file.jobStatus === null ? null :
    file.jobTask === taskFor(file.mimeType) && file.jobSource === sourceVersion(file) &&
    file.priority !== null && file.updatedAt !== null
      ? { status: file.jobStatus, outputKey: file.outputKey, priority: file.priority, updatedAt: file.updatedAt }
      : undefined
  return { file, job }
}

// DESIGN: Only read stored output for an already-authorized active file.
async function readOverride(file: ThumbnailSource, kind: 'thumbnail' | 'poster'): Promise<Buffer> {
  const version = activeThumbnailOverride(file)
  if (version === undefined) throw new HttpError(HTTP.NOT_FOUND, 'MEDIA_UNAVAILABLE', 'Thumbnail unavailable.')
  const where = { fileId: file.id, version }
  const bytes = kind === 'thumbnail'
    ? (await prisma.thumbnailOverride.findUnique({ where, select: { thumbnail: true } }))?.thumbnail
    : (await prisma.thumbnailOverride.findUnique({ where, select: { poster: true } }))?.poster
  await assertThumbnailCurrent(file)
  // WHY: Automatic output must not be cached under a missing manual override's identity.
  if (bytes === undefined || bytes === null || bytes.length === 0) {
    throw new HttpError(HTTP.NOT_FOUND, 'MEDIA_UNAVAILABLE', 'Thumbnail unavailable.')
  }
  return Buffer.from(bytes)
}

// DESIGN: The caller must authorize both the active file and its preview capability.
export async function getOverridePoster(file: QueueSource & ThumbnailSource, version: string): Promise<Buffer> {
  assertThumbnailVersion(file, version)
  if (manualFrameKind(file) === undefined || activeThumbnailOverride(file) === undefined) {
    throw new HttpError(HTTP.NOT_FOUND, 'MEDIA_UNAVAILABLE', 'Poster unavailable.')
  }
  return await readOverride(file, 'poster')
}

export async function getThumbnail(file: QueueSource & ThumbnailSource, snapshot?: JobSnapshot | null): Promise<Buffer | null> {
  await assertLegacyPreviewAllowed(file)
  // WHY: Manual frames support more containers than automatic thumbnails.
  if (activeThumbnailOverride(file) !== undefined) return await readOverride(file, 'thumbnail')
  const task = taskFor(file.mimeType)
  if (!task) throw new HttpError(HTTP.UNSUPPORTED_MEDIA_TYPE, 'MEDIA_UNSUPPORTED', 'Unsupported thumbnail format.')
  const identity = { fileId: file.id, task, sourceVersion: sourceVersion(file) }
  const { data, job } = await thumbnailPublication({ identity, userId: file.userId, snapshot })
  if (data) {
    await assertThumbnailCurrent(file)
    return data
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

const thumbnailJobSelect = { status: true, outputKey: true, priority: true, updatedAt: true } as const

async function thumbnailPublication(lookup: ThumbnailPublication): Promise<{ data: Buffer | null; job: JobSnapshot | null }> {
  const tried = new Set<string>()
  const data = await findThumbnailBytes(lookup, tried)
  if (data) return { data, job: null }
  const job = await currentThumbnailJob(lookup)
  // WHY: Publication may commit after the scan. Repair only a pointer we actually checked.
  return { data: await readCompletedThumbnail(job, tried), job }
}

async function findThumbnailBytes({ identity, userId, snapshot }: ThumbnailPublication, tried: Set<string>): Promise<Buffer | null> {
  const current = await readCompletedThumbnail(snapshot ?? null, tried)
  if (current) return current
  // WHY: The stable role may have several execution records. A pointer is not proof of bytes.
  const completed = await prisma.mediaJob.findMany({
    where: { ...identity, userId, status: 'completed', outputKey: { not: null } },
    select: thumbnailJobSelect, orderBy: [{ completedAt: 'desc' }, { id: 'desc' }],
  })
  for (const job of completed) {
    const bytes = await readCompletedThumbnail(job, tried)
    if (bytes) return bytes
  }
  return null
}

async function currentThumbnailJob({ identity, userId, snapshot }: ThumbnailPublication): Promise<JobSnapshot | null> {
  if (snapshot !== undefined) return snapshot
  return await prisma.mediaJob.findUnique({
    where: { fileId_task_sourceVersion_profileVersion: { ...identity, profileVersion }, userId }, select: thumbnailJobSelect,
  })
}

async function readCompletedThumbnail(job: JobSnapshot | null, tried: Set<string>): Promise<Buffer | null> {
  if (job?.status !== 'completed' || job.outputKey === null || job.outputKey === '' || tried.has(job.outputKey)) return null
  tried.add(job.outputKey)
  return await readOutput(job.outputKey)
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
