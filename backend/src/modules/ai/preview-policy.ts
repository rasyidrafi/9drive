import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'

export const COMPACT_EDGE = 384
export const DETAILED_EDGE = 1536
export type PreviewEdge = typeof COMPACT_EDGE | typeof DETAILED_EDGE
export const MAX_STILL_BYTES = 16_777_216
export const sharpMimeTypes = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/avif',
])
export const heicMimeTypes = new Set(['image/heic', 'image/heif'])
export const videoMimeType = (mimeType: string): boolean => mimeType.toLowerCase().startsWith('video/')

export function tooLarge() {
  return new HttpError(
    HTTP.CONTENT_TOO_LARGE,
    'THUMBNAIL_TOO_LARGE',
    'Image exceeds the thumbnail size limit.',
  )
}

export function unavailable() {
  return new HttpError(HTTP.BAD_GATEWAY, 'THUMBNAIL_UNAVAILABLE', 'Could not retrieve image.')
}

export function unsupported() {
  return new HttpError(
    HTTP.UNSUPPORTED_MEDIA_TYPE,
    'THUMBNAIL_UNSUPPORTED',
    'Cannot generate a thumbnail for this media.',
  )
}
