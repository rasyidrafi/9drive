import { hasDigestMismatch, uploadDigestMismatch } from '../uploads/integrity.js'
import type { File } from '@prisma/client'
import { isCurrentSourceCompressed, thumbnailVersion, type ThumbnailSource } from '../media/version.js'

// WHY: Callers must authorize and select exposed fields; internal source identities stay private.
const DEFAULT_THUMBNAIL_POSITION = 0.5

type PrivateIdentity = Pick<File, 'originalSha256' | 'contentSha256' | 'pendingSha256' | 'originalSizeBytes' | 'verifyAfter'>

export function fileDto<T extends ThumbnailSource & Partial<PrivateIdentity> & { status?: string; thumbnailPositionX?: number; thumbnailPositionY?: number; localPlacement?: boolean; providerMissing?: boolean; compressedVersion?: string | null }>(file: T) {
  const { thumbnailOverrideVersion: _version, thumbnailOverrideSource: _source,
    originalSha256: _original, contentSha256: _current, pendingSha256: _pending,
    originalSizeBytes: _bytes, verifyAfter: _due,
    localPlacement: _placement, providerMissing: _missing, ...visible } = file
  return {
    ...visible,
    ...(hasDigestMismatch(file) && { integrityError: uploadDigestMismatch }),
    ...(file.status === 'active' && file.pendingSha256 != null && { verificationPending: true }),
    sizeBytes: file.sizeBytes.toString(),
    compressed: isCurrentSourceCompressed(file),
    thumbnailPositionX: file.thumbnailPositionX ?? DEFAULT_THUMBNAIL_POSITION,
    thumbnailPositionY: file.thumbnailPositionY ?? DEFAULT_THUMBNAIL_POSITION,
    thumbnailVersion: thumbnailVersion(file),
  }
}
