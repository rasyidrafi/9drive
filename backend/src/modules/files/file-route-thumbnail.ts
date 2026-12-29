import type { Response } from 'express'
import { type AuthRequest, authenticatedUser } from '../../middleware/auth.middleware.js'
import { HTTP } from '../../utils/http-status.js'
import {
  assertThumbnailVersion,
  getThumbnail,
  lookupThumbnail,
} from '../media/delivery.js'

const REDIRECT_FOUND = 302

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
  // WHY: A repaired cover has its own cache identity, tied to the exact published recovery.
  const repaired = version === undefined ? null : /^([a-f0-9]{64})\.([a-f0-9]{64})$/.exec(version)
  if (version !== undefined) assertThumbnailVersion(file, repaired?.[1] ?? version)
  const thumbnail = await getThumbnail(file, { snapshot: job, recoveryVersion: repaired?.[2] })
  if (isDestroyed(res)) return
  res.set('Cache-Control', 'private, no-store').set('Referrer-Policy', 'no-referrer')
  if (thumbnail === null) return sendPendingThumbnail(res)
  return res.status(REDIRECT_FOUND).set('Location', thumbnail).end()
}
