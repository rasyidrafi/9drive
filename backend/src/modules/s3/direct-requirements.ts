import { z } from 'zod'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'

const maxEtagLength = 1024
export const verifiedEtagSchema = z.string().max(maxEtagLength).regex(/^"[^"\x00-\x1f\x7f]+"$/).optional()

export class DirectStorageUnsupported extends HttpError {
  constructor() {
    super(HTTP.BAD_GATEWAY, 'DIRECT_STORAGE_UNSUPPORTED', 'Storage must support signed HTTPS S3 transfers, conditional reads and strong ETags for outputs.')
  }
}

export function requireStorageEtag(value: string | undefined): string {
  if (value === undefined || value.length > maxEtagLength || !/^"[^"\x00-\x1f\x7f]+"$/.test(value)) throw new DirectStorageUnsupported()
  return value
}

export function signedStorageUrl(value: string): URL {
  if (!URL.canParse(value)) throw new DirectStorageUnsupported()
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || (url.searchParams.get('X-Amz-Signature') ?? '') === '') {
    throw new DirectStorageUnsupported()
  }
  return url
}
