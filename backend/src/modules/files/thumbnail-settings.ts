import { restoreFrame } from '../renditions/saved-frame.js'
import { HTTP } from '../../utils/http-status.js'
import { randomBytes } from 'node:crypto'
import type { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { sourceVersion, thumbnailVersion } from '../media/version.js'
import { maxImageBytes } from '../media-frames/limits.js'
import { manualFrameKind, maxInputBytes } from '../renditions/queue.js'
import { assertOriginalPreviewAllowed } from '../verification/restrictions.js'

// WHY: Settings reads and writes need metadata, not potentially large thumbnail blobs.
const settingsInclude = {
  thumbnailOverride: { select: {
    version: true, timestampMs: true, requestId: true, requestSource: true,
    requestStatus: true, requestTimestampMs: true,
  } },
} satisfies Prisma.FileInclude
type SettingsFile = Prisma.FileGetPayload<{ include: typeof settingsInclude }>
type SettingsInput = { x: number; y: number; timestampMs?: number | null }
type PutThumbnailSettingsOptions = { id: string; userId: string; input: SettingsInput }
const EMPTY_FILE_SIZE_BYTES = 0n
const FRAME_REQUEST_ID_BYTES = 32

function isPending(status: string | null) {
  return status === 'queued' || status === 'running'
}

function currentTimestamp(file: SettingsFile, source: string) {
  const version = file.thumbnailOverrideVersion
  const row = file.thumbnailOverride
  if (version === null || version === '' || file.thumbnailOverrideSource !== source || row?.version !== version) return null
  return row.timestampMs
}

function view(file: SettingsFile) {
  const source = sourceVersion(file)
  const row = file.thumbnailOverride
  const requestStatus = row !== null && row.requestId !== null && row.requestId !== '' && row.requestSource === source
    ? row.requestStatus : null
  return {
    ['x']: file.thumbnailPositionX,
    ['y']: file.thumbnailPositionY,
    timestampMs: currentTimestamp(file, source),
    status: requestStatus === 'failed' ? 'failed' as const
      : isPending(requestStatus) ? 'pending' as const
        : 'ready' as const,
    thumbnailVersion: thumbnailVersion(file),
  }
}

const access = (id: string, userId: string) => ({
  id, userId, status: 'active', deletedAt: null,
  connectedAccount: { status: 'connected' },
})

export async function getThumbnailSettings(id: string, userId: string) {
  // WHY: Prisma may fetch relations separately; one snapshot prevents mixing publication versions.
  return await prisma.$transaction(async tx => {
    const file = await tx.file.findFirst({ where: access(id, userId), include: settingsInclude })
    if (!file) throw new HttpError(HTTP.NOT_FOUND, 'NOT_FOUND', 'File not found.')
    return view(file)
  }, { isolationLevel: 'RepeatableRead' })
}

async function applyPositionSettings(tx: Prisma.TransactionClient, { id, file, input }: {
  id: string; file: SettingsFile; input: SettingsInput
}) {
  await tx.file.update({ where: { id }, data: { thumbnailPositionX: input.x, thumbnailPositionY: input.y } })
  // WHY: A pending frame must publish with the latest crop, not the original request crop.
  if (file.thumbnailOverride?.requestSource === sourceVersion(file)
      && isPending(file.thumbnailOverride.requestStatus)) {
    await tx.thumbnailOverride.update({ where: { fileId: id }, data: { requestX: input.x, requestY: input.y } })
  }
}

async function applyFrameSettings(tx: Prisma.TransactionClient, { id, file, input, timestampMs }: {
  id: string; file: SettingsFile; input: SettingsInput; timestampMs: number
}) {
  await assertOriginalPreviewAllowed(file)
  assertFrameSelectionSupported(file)
  const source = sourceVersion(file)
  const row = file.thumbnailOverride
  const identity = { fileId: id, sourceVersion: source, timestampMs }
  if (row?.requestSource === source && row.requestTimestampMs === timestampMs && isPending(row.requestStatus)) {
    await tx.thumbnailOverride.update({ where: { fileId: id }, data: { requestX: input.x, requestY: input.y } })
    return
  }
  if (await restoreFrame(tx, { identity, position: input })) return
  const request = {
    requestId: randomBytes(FRAME_REQUEST_ID_BYTES).toString('hex'), requestSource: source,
    requestTimestampMs: timestampMs, requestX: input.x, requestY: input.y,
    requestStatus: 'queued', attempts: 0, availableAt: new Date(), claimToken: null, claimExpiresAt: null,
  }
  await tx.thumbnailOverride.upsert({
    where: { fileId: id }, create: { fileId: id, ...request }, update: request,
  })
}

export async function putThumbnailSettings({ id, userId, input }: PutThumbnailSettingsOptions) {
  return await prisma.$transaction(async tx => {
    // WHY: Settings, worker publication and source replacement serialize on the same file row.
    await tx.$queryRaw`SELECT id FROM files WHERE id = ${id} AND user_id = ${userId} FOR UPDATE`
    const file = await tx.file.findFirst({ where: access(id, userId), include: settingsInclude })
    if (!file) throw new HttpError(HTTP.NOT_FOUND, 'NOT_FOUND', 'File not found.')

    if (input.timestampMs === undefined) {
      await applyPositionSettings(tx, { id, file, input })
    } else if (input.timestampMs === null) {
      await tx.file.update({ where: { id }, data: {
        thumbnailPositionX: input.x, thumbnailPositionY: input.y,
        thumbnailOverrideVersion: null, thumbnailOverrideSource: null,
      } })
      // WHY: Deleting the override also invalidates any in-flight worker claim.
      await tx.thumbnailOverride.deleteMany({ where: { fileId: id } })
    } else {
      await applyFrameSettings(tx, { id, file, input, timestampMs: input.timestampMs })
    }
    const updated = await tx.file.findFirst({ where: access(id, userId), include: settingsInclude })
    if (!updated) throw new HttpError(HTTP.NOT_FOUND, 'NOT_FOUND', 'File not found.')
    return view(updated)
  })
}

function assertFrameSelectionSupported(file: SettingsFile) {
  const kind = manualFrameKind(file)
  if (kind === undefined) {
    throw new HttpError(HTTP.BAD_REQUEST, 'INVALID_MEDIA_TYPE', 'Frame selection requires a supported video or animated image.')
  }
  const limit = kind === 'animated-image' ? maxImageBytes : maxInputBytes('video')
  if (file.sizeBytes <= EMPTY_FILE_SIZE_BYTES || file.sizeBytes > BigInt(limit)) {
    const suffix = kind === 'video' ? 'Video' : 'Animated image'
    throw new HttpError(HTTP.CONTENT_TOO_LARGE, kind === 'video' ? 'VIDEO_TOO_LARGE' : 'IMAGE_TOO_LARGE',
      `${suffix} is outside the frame extraction size limit.`)
  }
}
