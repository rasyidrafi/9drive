import { thumbnailVersion, type ThumbnailSource } from '../media/version.js'

// WHY: Callers must authorize and select exposed fields; internal source identities stay private.
const DEFAULT_THUMBNAIL_POSITION = 0.5

export function fileDto<T extends ThumbnailSource & { thumbnailPositionX?: number; thumbnailPositionY?: number; localPlacement?: boolean; providerMissing?: boolean }>(file: T) {
  const { thumbnailOverrideVersion: _version, thumbnailOverrideSource: _source,
    localPlacement: _placement, providerMissing: _missing, ...visible } = file
  return {
    ...visible, sizeBytes: file.sizeBytes.toString(),
    thumbnailPositionX: file.thumbnailPositionX ?? DEFAULT_THUMBNAIL_POSITION,
    thumbnailPositionY: file.thumbnailPositionY ?? DEFAULT_THUMBNAIL_POSITION,
    thumbnailVersion: thumbnailVersion(file),
  }
}
