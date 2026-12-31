import { assertUploadVerified } from '../uploads/integrity.js'
import { GetObjectCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import type { ConnectedAccount, File } from '@prisma/client'
import { contentDisposition } from '../../utils/content-disposition.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { assertOriginalPreviewAllowed } from '../verification/restrictions.js'
import { acquireS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'
import type { Response } from 'express'

type FileWithAccount = File & { connectedAccount: ConnectedAccount }
const ATTACHMENT_SIGNED_URL_TTL_SECONDS = 60
// WHY: Media pipelines pin the redirected URL for later range reads, so an inline URL must outlive the preview capability window (frontend renews at 540s, token lasts 600s). At 60s, ranges start failing about a minute after load and force a renew/remount cycle.
const INLINE_SIGNED_URL_TTL_SECONDS = 600
const REDIRECT_FOUND = 302

export async function signedFileUrl(file: FileWithAccount, disposition: 'inline' | 'attachment') {
  assertUploadVerified(file)
  if (disposition === 'inline') await assertOriginalPreviewAllowed(file)
  if (file.provider !== 's3') throw new HttpError(HTTP.BAD_REQUEST, 'DIRECT_DOWNLOAD_UNSUPPORTED', 'This storage provider does not support direct downloads.')
  try {
    const config = await getS3ConfigForAccount(file.connectedAccountId, file.userId)
    const { client, release } = acquireS3Client(config)
    try {
      const url = await getSignedUrl(client, new GetObjectCommand({
        Bucket: config.bucket,
        Key: file.providerFileId,
        ResponseContentDisposition: contentDisposition(disposition, file.name),
        ResponseCacheControl: 'private, no-store',
        // WHY: S3 response headers cannot enforce the application's CSP; active HTML/SVG must not render inline.
        ResponseContentType: disposition === 'inline' && !/^(image\/(?!svg\+xml)|video\/|audio\/|application\/pdf$)/i.test(file.mimeType) ? 'application/octet-stream' : file.mimeType,
      }), { expiresIn: disposition === 'inline' ? INLINE_SIGNED_URL_TTL_SECONDS : ATTACHMENT_SIGNED_URL_TTL_SECONDS })
      const parsed = new URL(url)
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error('HTTPS required')
      return parsed.href
    } finally {
      release()
    }
  } catch {
    throw new HttpError(HTTP.BAD_GATEWAY, 'DIRECT_DOWNLOAD_UNAVAILABLE', 'A secure direct download is unavailable for this storage provider.')
  }
}

export async function redirectToStorage(file: FileWithAccount, options: { res: Response; disposition: 'inline' | 'attachment' }) {
  const url = await signedFileUrl(file, options.disposition)
  return options.res.set('Cache-Control', 'private, no-store').set('Referrer-Policy', 'no-referrer').status(REDIRECT_FOUND).set('Location', url).end()
}
