import type { Response } from 'express'
import { mediaConfig } from '../../config/media.js'
import { type AuthRequest, authenticatedUser } from '../../middleware/auth.middleware.js'
import { HTTP } from '../../utils/http-status.js'
import {
  assertThumbnailVersion,
  getThumbnail,
  lookupThumbnail,
  matchesThumbnailETag,
  thumbnailETag,
} from '../media/delivery.js'

type ThumbnailFile = Awaited<ReturnType<typeof lookupThumbnail>>['file']

function parseThumbnailVersion(value: unknown): string | null | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length === 0) return null
  return value
}

function isDestroyed(res: Response): boolean {
  return res.destroyed
}

function sendPendingThumbnail(res: Response) {
  // WHY: res.json()/send() can auto-generate an ETag and turn even a 202 into a 304 (notably for If-None-Match: *). Pending is never a representation.
  const pending = Buffer.from('{"status":"pending"}')
  return res
    .status(HTTP.ACCEPTED)
    .set('Retry-After', '2')
    .type('application/json')
    .set('Content-Length', String(pending.length))
    .end(pending)
}

function sendConditionalThumbnail(input: {
  req: AuthRequest
  res: Response
  file: ThumbnailFile
  thumbnail: Buffer
}): boolean {
  const { req, res, file, thumbnail } = input
  const etag = thumbnailETag(file, thumbnail)
  // WHY: If-Match takes precedence over If-None-Match and uses strong comparison. We do not publish a Last-Modified time.
  if (
    req.headers['if-match'] !== undefined &&
    !matchesThumbnailETag({ header: req.headers['if-match'], etag, weak: false })
  ) {
    res.status(HTTP.PRECONDITION_FAILED).end()
    return true
  }
  res.set('Cache-Control', 'private, no-cache, no-transform').set('ETag', etag)
  if (matchesThumbnailETag({ header: req.headers['if-none-match'], etag })) {
    res.status(HTTP.NOT_MODIFIED).end()
    return true
  }
  return false
}

function writeThumbnail(input: {
  req: AuthRequest
  res: Response
  file: ThumbnailFile
  thumbnail: Buffer | null
  version: string | undefined
}) {
  const { req, res, file, thumbnail, version } = input
  if (isDestroyed(res)) return
  if (thumbnail === null) {
    sendPendingThumbnail(res)
    return
  }
  // WHY: Unversioned requests and the rollback switch are always no-store and unconditional, including for If-None-Match: *.
  if (
    version !== undefined &&
    mediaConfig.thumbnailRevalidation &&
    sendConditionalThumbnail({ req, res, file, thumbnail })
  ) {
    return
  }
  // WHY: Use end() rather than Express send(): Express otherwise performs an implicit freshness check, even on a deliberately no-store response.
  res
    .status(HTTP.OK)
    .type('image/webp')
    .set('Content-Length', String(thumbnail.length))
    .end(thumbnail)
}

export async function getFileThumbnail(req: AuthRequest, res: Response) {
  const { file, job } = await lookupThumbnail(authenticatedUser(req).id, String(req.params.id))
  if (isDestroyed(res)) return
  const version = parseThumbnailVersion(req.query.v)
  if (version === null) {
    return res.status(HTTP.BAD_REQUEST).json({
      code: 'VALIDATION_ERROR',
      message: 'Invalid thumbnail version.',
    })
  }
  if (version !== undefined) assertThumbnailVersion(file, version)
  const thumbnail = await getThumbnail(file, job)
  writeThumbnail({ req, res, file, thumbnail, version })
}
