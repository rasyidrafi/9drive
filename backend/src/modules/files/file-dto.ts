import { thumbnailVersion, type MediaSource } from '../media/version.js'

// Keep the existing selected fields intact; only add an opaque rendition
// identity and make the bigint JSON-safe. Callers must authorize and select
// the fields they intend to expose before serializing.
export function fileDto<T extends MediaSource>(file: T) {
  return { ...file, sizeBytes: file.sizeBytes.toString(), thumbnailVersion: thumbnailVersion(file) }
}
