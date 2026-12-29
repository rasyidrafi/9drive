import { createHash } from 'node:crypto'
import type { File } from '@prisma/client'


export type MediaSource = Pick<File,
  'userId' | 'id' | 'provider' | 'connectedAccountId' | 'providerFileId' | 'checksum' | 'sizeBytes' | 'mimeType'>

export const mediaSourceSelect = {
  id: true, userId: true, provider: true, connectedAccountId: true,
  providerFileId: true, checksum: true, sizeBytes: true, mimeType: true,
} satisfies Record<keyof MediaSource, true>

export type QueueSource = MediaSource & Pick<File, 'status' | 'deletedAt'>

// DESIGN: Overrides must not alter durable job identities or invalidate playback sessions.
export type ThumbnailSource = MediaSource & {
  thumbnailOverrideVersion?: string | null
  thumbnailOverrideSource?: string | null
}

export const thumbnailSourceSelect = {
  ...mediaSourceSelect, thumbnailOverrideVersion: true, thumbnailOverrideSource: true,
} as const

// DESIGN: Placement metadata is not content. S3 identity assumes app-generated keys aren't overwritten out of band.
export function sourceVersion(file: MediaSource): string {
  return createHash('sha256').update(JSON.stringify([
    file.userId, file.id, file.provider, file.connectedAccountId,
    file.providerFileId, file.checksum, file.sizeBytes.toString(), file.mimeType.toLowerCase(),
  ])).digest('hex')
}

export function isCurrentSourceCompressed(file: MediaSource & { compressedVersion?: string | null }): boolean {
  return file.compressedVersion != null && file.compressedVersion === sourceVersion(file)
}

export function activeThumbnailOverride(file: ThumbnailSource): string | undefined {
  const version = file.thumbnailOverrideVersion
  return version != null && version !== '' && file.thumbnailOverrideSource === sourceVersion(file)
    ? version : undefined
}

// DESIGN: The stable WebP publication key is independent of the worker's encoding profile.
const THUMBNAIL_OUTPUT_IDENTITY = 1

export function thumbnailVersion(file: ThumbnailSource): string {
  const override = activeThumbnailOverride(file)
  if (override !== undefined) return createHash('sha256').update(JSON.stringify([
    'thumbnail-override', sourceVersion(file), override,
  ])).digest('hex')
  return createHash('sha256').update(JSON.stringify([
    'thumbnail', sourceVersion(file), THUMBNAIL_OUTPUT_IDENTITY,
  ])).digest('hex')
}
