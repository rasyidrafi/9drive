import { createHash } from 'node:crypto'
import type { File } from '@prisma/client'
import { profileVersion } from './profile.js'

// These are exactly the source fields used by durable media jobs. Taking a
// Pick lets listings select only the fields needed to compute the digest.
export type MediaSource = Pick<File,
  'userId' | 'id' | 'provider' | 'connectedAccountId' | 'providerFileId' | 'checksum' | 'sizeBytes' | 'mimeType'>

export const mediaSourceSelect = {
  id: true, userId: true, provider: true, connectedAccountId: true,
  providerFileId: true, checksum: true, sizeBytes: true, mimeType: true,
} satisfies Record<keyof MediaSource, true>

export type QueueSource = MediaSource & Pick<File, 'status' | 'deletedAt'>

// Rename, move, star, upload time and capture-date enrichment are metadata,
// not new content. Google sync records md5Checksum; S3 objects are written to
// new app-generated keys and not replaced by 9Drive. An out-of-band same-key
// S3 overwrite cannot be detected without a provider refresh/version check.
export function sourceVersion(file: MediaSource): string {
  return createHash('sha256').update(JSON.stringify([
    file.userId, file.id, file.provider, file.connectedAccountId,
    file.providerFileId, file.checksum, file.sizeBytes.toString(), file.mimeType.toLowerCase(),
  ])).digest('hex')
}

// An opaque, owner-scoped rendition identity shared by the DTO and HTTP
// delivery path. Never expose provider identifiers or checksums as versions.
export function thumbnailVersion(file: MediaSource): string {
  return createHash('sha256').update(JSON.stringify([
    'thumbnail', sourceVersion(file), profileVersion,
  ])).digest('hex')
}
