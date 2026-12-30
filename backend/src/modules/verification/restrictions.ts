import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import type { MediaSource } from '../media/version.js'

export function isPreviewPending(file: MediaSource): Promise<boolean> {
  return Promise.resolve('pendingSha256' in file && file.pendingSha256 != null)
}

export async function assertOriginalPreviewAllowed(file: MediaSource): Promise<void> {
  if (await isPreviewPending(file)) {
    throw new HttpError(HTTP.NOT_FOUND, 'PREVIEW_UNAVAILABLE', 'This preview is not available.')
  }
}
