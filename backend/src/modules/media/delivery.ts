import type { MediaJob } from '@prisma/client'
import { profileVersion } from './profile.js'
import { createHash } from 'node:crypto'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { enqueue, taskFor } from './queue.js'
import { readOutput } from './storage.js'
import {
  activeThumbnailOverride, sourceVersion, thumbnailSourceSelect, thumbnailVersion,
  type QueueSource, type ThumbnailSource,
} from './version.js'

function staleThumbnail(): HttpError {
  return new HttpError(409, 'THUMBNAIL_VERSION_STALE', 'Thumbnail version is stale.')
}

export function assertThumbnailVersion(file: ThumbnailSource, version: string): void {
  if (thumbnailVersion(file) !== version) throw staleThumbnail()
}

// The rendition identity alone is not a strong validator: a repaired output
// can have different bytes for the same source and profile. Include both the
// owner-scoped version and the actual bytes that will be sent.
export function thumbnailETag(file: ThumbnailSource, data: Buffer): string {
  const digest = createHash('sha256')
    .update('9drive-thumbnail-etag-v1\0')
    .update(thumbnailVersion(file))
    .update('\0')
    .update(data)
    .digest('hex')
  return `"${digest}"`
}

// GET/HEAD use weak comparison for If-None-Match; If-Match uses strong
// comparison. Parse quoted tags rather than splitting on opaque-tag commas.
export function matchesThumbnailETag(header: string | undefined, etag: string, weak = true): boolean {
  if (!header) return false
  if (header.trim() === '*') return true
  let at = 0
  let matches = false
  while (at < header.length) {
    while (at < header.length && (header[at] === ' ' || header[at] === '\t' || header[at] === ',')) at++
    if (at === header.length) break
    const tag = /^(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"/.exec(header.slice(at))?.[0]
    if (!tag) return false
    if (tag === etag || weak && tag === `W/${etag}`) matches = true
    at += tag.length
    while (at < header.length && (header[at] === ' ' || header[at] === '\t')) at++
    if (at < header.length && header[at++] !== ',') return false
  }
  return matches
}

// Reading the durable output or enqueuing a job can take long enough for the
// file to be trashed, transferred or replaced. Fence both ready and pending
// responses against a fresh owner/active-state and rendition-identity read.
export async function assertThumbnailCurrent(file: ThumbnailSource): Promise<void> {
  const current = await prisma.file.findUnique({
    where: { id: file.id, userId: file.userId, status: 'active', deletedAt: null },
    select: thumbnailSourceSelect,
  })
  if (!current) throw new HttpError(404, 'NOT_FOUND', 'Resource not found.')
  if (thumbnailVersion(current) !== thumbnailVersion(file)) throw staleThumbnail()
}

type JobSnapshot = Pick<MediaJob, 'status' | 'outputKey' | 'priority' | 'updatedAt'>
type Lookup = QueueSource & ThumbnailSource & {
  jobStatus: string | null; jobTask: string | null; jobSource: string | null
  outputKey: string | null; priority: number | null; updatedAt: Date | null
}

// Collapse the authorized file and most recent job lookup into one round trip.
// The joined job is just a hint: never read its bytes unless all identity fields
// match. Older revisions can coexist, so fall back to the exact key on mismatch.
export async function lookupThumbnail(userId: string, fileId: string) {
  const [file] = await prisma.$queryRaw<Lookup[]>`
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
  if (!file) throw new HttpError(404, 'NOT_FOUND', 'Resource not found.')
  const job = file.jobStatus === null ? null :
    file.jobTask === taskFor(file.mimeType) && file.jobSource === sourceVersion(file)
      ? { status: file.jobStatus, outputKey: file.outputKey, priority: file.priority!, updatedAt: file.updatedAt! }
      : undefined
  return { file, job }
}

// Only call this with an owner-authorized, active file. Never render on the API thread.
async function readOverride(file: ThumbnailSource, kind: 'thumbnail' | 'poster'): Promise<Buffer> {
  const version = activeThumbnailOverride(file)
  if (!version) throw new HttpError(404, 'MEDIA_UNAVAILABLE', 'Thumbnail unavailable.')
  // Query the exact immutable identity; do not read a newer/older row merely
  // because it has the same fileId. Position-only changes do not touch it.
  const where = { fileId: file.id, version }
  const bytes = kind === 'thumbnail'
    ? (await prisma.thumbnailOverride.findUnique({ where, select: { thumbnail: true } }))?.thumbnail
    : (await prisma.thumbnailOverride.findUnique({ where, select: { poster: true } }))?.poster
  await assertThumbnailCurrent(file)
  // A partially published/corrupt override must not silently fall back to an
  // automatic output under the manual version's cache identity.
  if (!bytes?.length) throw new HttpError(404, 'MEDIA_UNAVAILABLE', 'Thumbnail unavailable.')
  return Buffer.from(bytes)
}

/** Only call after authorizing the active file and its preview capability. */
export async function getOverridePoster(file: QueueSource & ThumbnailSource, version: string): Promise<Buffer> {
  assertThumbnailVersion(file, version)
  if (!file.mimeType.toLowerCase().startsWith('video/') || !activeThumbnailOverride(file)) {
    throw new HttpError(404, 'MEDIA_UNAVAILABLE', 'Poster unavailable.')
  }
  return readOverride(file, 'poster')
}

export async function getThumbnail(file: QueueSource & ThumbnailSource, snapshot?: JobSnapshot | null): Promise<Buffer | null> {
  // The manual-frame worker accepts more video containers than the automatic
  // thumbnail worker, so an active manual image comes before task dispatch.
  if (activeThumbnailOverride(file)) return readOverride(file, 'thumbnail')
  const task = taskFor(file.mimeType)
  if (!task) throw new HttpError(415, 'MEDIA_UNSUPPORTED', 'Unsupported thumbnail format.')
  const key = { fileId: file.id, task, sourceVersion: sourceVersion(file), profileVersion }
  const job = snapshot !== undefined ? snapshot : await prisma.mediaJob.findUnique({
    where: { fileId_task_sourceVersion_profileVersion: key, userId: file.userId },
    select: { status: true, outputKey: true, priority: true, updatedAt: true },
  })
  if (job?.status === 'completed' && job.outputKey) {
    const data = await readOutput(job.outputKey)
    if (data) {
      await assertThumbnailCurrent(file)
      return data
    }
  }
  if (job?.status === 'failed') {
    await assertThumbnailCurrent(file)
    throw new HttpError(422, 'MEDIA_FAILED', 'Thumbnail generation failed.')
  }
  if (job?.status === 'queued' && job.priority >= 100) {
    const policy = await prisma.mediaPolicy.findUnique({ where: { userId: file.userId } })
    if (policy && !(task === 'image.thumbnail' ? policy.imageEnabled : policy.videoEnabled)) {
      await assertThumbnailCurrent(file)
      throw new HttpError(404, 'MEDIA_UNAVAILABLE', 'Thumbnail unavailable.')
    }
  } else if (job?.status !== 'leased') {
    const queued = await enqueue(file, 100, job?.status === 'completed' ? job : undefined)
    if (!queued) {
      await assertThumbnailCurrent(file)
      throw new HttpError(404, 'MEDIA_UNAVAILABLE', 'Thumbnail unavailable.')
    }
  }
  await assertThumbnailCurrent(file)
  return null
}
