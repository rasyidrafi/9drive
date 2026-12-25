import { randomBytes } from 'node:crypto'
import type { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { sourceVersion, thumbnailVersion } from '../media/version.js'
import { maxInputBytes, renditionKind } from '../renditions/queue.js'

// Do not load the potentially large blobs when reading or writing settings.
const settingsInclude = {
  thumbnailOverride: { select: {
    version: true, timestampMs: true, requestId: true, requestSource: true,
    requestStatus: true,
  } },
} satisfies Prisma.FileInclude
type SettingsFile = Prisma.FileGetPayload<{ include: typeof settingsInclude }>
type SettingsInput = { x: number; y: number; timestampMs?: number | null }

function view(file: SettingsFile) {
  const source = sourceVersion(file)
  const row = file.thumbnailOverride
  const active = !!file.thumbnailOverrideVersion && file.thumbnailOverrideSource === source
    && row?.version === file.thumbnailOverrideVersion
  const requested = !!row?.requestId && row.requestSource === source
  return {
    x: file.thumbnailPositionX,
    y: file.thumbnailPositionY,
    timestampMs: active ? row!.timestampMs : null,
    status: requested && row!.requestStatus === 'failed' ? 'failed' as const
      : requested && (row!.requestStatus === 'queued' || row!.requestStatus === 'running') ? 'pending' as const
        : 'ready' as const,
    thumbnailVersion: thumbnailVersion(file),
  }
}

const access = (id: string, userId: string) => ({
  id, userId, status: 'active', deletedAt: null,
  connectedAccount: { status: 'connected' },
})

export async function getThumbnailSettings(id: string, userId: string) {
  // Prisma may fetch relations in separate queries. Read them from one
  // snapshot so a concurrent publication cannot mix old file metadata with
  // a new override row.
  return prisma.$transaction(async tx => {
    const file = await tx.file.findFirst({ where: access(id, userId), include: settingsInclude })
    if (!file) throw new HttpError(404, 'NOT_FOUND', 'File not found.')
    return view(file)
  }, { isolationLevel: 'RepeatableRead' })
}

export async function putThumbnailSettings(id: string, userId: string, input: SettingsInput) {
  return prisma.$transaction(async tx => {
    // Every settings mutation and worker publication takes this lock first.
    // A concurrent source replacement also updates this row and is serialized
    // with the source check and publication.
    await tx.$queryRaw`SELECT id FROM files WHERE id = ${id} AND user_id = ${userId} FOR UPDATE`
    const file = await tx.file.findFirst({ where: access(id, userId), include: settingsInclude })
    if (!file) throw new HttpError(404, 'NOT_FOUND', 'File not found.')

    if (input.timestampMs === undefined) {
      await tx.file.update({ where: { id }, data: { thumbnailPositionX: input.x, thumbnailPositionY: input.y } })
      // A crop change after a frame request is the latest desired position;
      // do not let the eventual publication put the previous crop back.
      if (file.thumbnailOverride?.requestSource === sourceVersion(file)
          && ['queued', 'running'].includes(file.thumbnailOverride.requestStatus ?? '')) {
        await tx.thumbnailOverride.update({ where: { fileId: id }, data: { requestX: input.x, requestY: input.y } })
      }
    } else if (input.timestampMs === null) {
      await tx.file.update({ where: { id }, data: {
        thumbnailPositionX: input.x, thumbnailPositionY: input.y,
        thumbnailOverrideVersion: null, thumbnailOverrideSource: null,
      } })
      // Deleting also invalidates any in-flight claim. No partial restore can
      // expose a manual version without its matching bytes.
      await tx.thumbnailOverride.deleteMany({ where: { fileId: id } })
    } else {
      if (renditionKind(file) !== 'video') throw new HttpError(400, 'INVALID_MEDIA_TYPE', 'Frame selection requires a supported video.')
      if (file.sizeBytes <= 0n || file.sizeBytes > BigInt(maxInputBytes('video'))) {
        throw new HttpError(413, 'VIDEO_TOO_LARGE', 'Video is outside the frame extraction size limit.')
      }
      const request = {
        requestId: randomBytes(32).toString('hex'), requestSource: sourceVersion(file),
        requestTimestampMs: input.timestampMs, requestX: input.x, requestY: input.y,
        requestStatus: 'queued', attempts: 0, availableAt: new Date(), claimToken: null, claimExpiresAt: null,
      }
      await tx.thumbnailOverride.upsert({
        where: { fileId: id }, create: { fileId: id, ...request }, update: request,
      })
    }
    const updated = await tx.file.findFirst({ where: access(id, userId), include: settingsInclude })
    if (!updated) throw new HttpError(404, 'NOT_FOUND', 'File not found.')
    return view(updated)
  })
}
