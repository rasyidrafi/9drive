import { thumbnailVersion, type ThumbnailSource } from '../media/version.js'

// Keep the existing selected fields intact; only add an opaque rendition
// identity and make the bigint JSON-safe. Callers must authorize and select
// the fields they intend to expose before serializing.
export function fileDto<T extends ThumbnailSource & { thumbnailPositionX?: number; thumbnailPositionY?: number; localPlacement?: boolean; providerMissing?: boolean }>(file: T) {
  // These internal identities include a source digest; only expose the opaque
  // thumbnailVersion, not the fields used to decide whether it is active.
  const { thumbnailOverrideVersion: _version, thumbnailOverrideSource: _source,
    localPlacement: _placement, providerMissing: _missing, ...visible } = file
  return {
    ...visible, sizeBytes: file.sizeBytes.toString(),
    thumbnailPositionX: file.thumbnailPositionX ?? 0.5,
    thumbnailPositionY: file.thumbnailPositionY ?? 0.5,
    thumbnailVersion: thumbnailVersion(file),
  }
}
