import type { Response } from 'express'
import { type AuthRequest, authenticatedUser } from '../../middleware/auth.middleware.js'
import { HTTP } from '../../utils/http-status.js'
import { HttpError } from '../../utils/http-error.js'
import { resolveCurrentGallery } from '../media/thumbnail-batch.js'
import { readLocal, readsEnabled } from '../thumbnail-replicas/service.js'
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

function ensureRequestedVersion(requested: string | undefined, current: string) {
  if (requested === undefined) return
  const accepted = requested.includes('.') ? current : current.split('.')[0]
  if (requested !== accepted) throw new HttpError(HTTP.CONFLICT, 'THUMBNAIL_VERSION_STALE', 'Thumbnail version is stale.')
}

async function sendLocalThumbnail(req: AuthRequest, { res, id, version }: {
  res: Response; id: string; version: string | undefined
}) {
  if (!readsEnabled('gallery')) return false
  const user = authenticatedUser(req)
  const resolve = () => resolveCurrentGallery({ userId: user.id, sessionId: user.sessionId }, id)
  const current = await resolve()
  if (!current) return false
  ensureRequestedVersion(version, current.version)
  const bytes = await readLocal(current.cover)
  if (!bytes) return false
  const after = await resolve()
  if (isDestroyed(res)) return true
  if (!after) throw new HttpError(HTTP.NOT_FOUND, 'NOT_FOUND', 'Resource not found.')
  if (after.cover.revision !== current.cover.revision || after.version !== current.version) {
    throw new HttpError(HTTP.CONFLICT, 'THUMBNAIL_VERSION_STALE', 'Thumbnail version is stale.')
  }
  res.set('Cache-Control', 'private, no-store').set('Referrer-Policy', 'no-referrer')
    .type(current.cover.artifact.receipt.mime).send(bytes)
  return true
}

function checkedRecoveryVersion(file: Awaited<ReturnType<typeof lookupThumbnail>>['file'], version: string | undefined) {
  if (version === undefined) return null
  const repaired = /^([a-f0-9]{64})\.([a-f0-9]{64})$/.exec(version)
  assertThumbnailVersion(file, repaired?.[1] ?? version)
  return repaired
}

export async function getFileThumbnail(req: AuthRequest, res: Response) {
  const id = String(req.params.id)
  const version = parseThumbnailVersion(req.query.v)
  if (version !== null && await sendLocalThumbnail(req, { res, id, version })) return
  if (isDestroyed(res)) return
  const { file, job } = await lookupThumbnail(authenticatedUser(req).id, id)
  if (isDestroyed(res)) return
  if (version === null) {
    return res.status(HTTP.BAD_REQUEST).json({
      code: 'VALIDATION_ERROR',
      message: 'Invalid thumbnail version.',
    })
  }
  // WHY: A repaired cover has its own cache identity, tied to the exact published recovery.
  const repaired = checkedRecoveryVersion(file, version)
  const thumbnail = await getThumbnail(file, { snapshot: job, recoveryVersion: repaired?.[2] })
  if (isDestroyed(res)) return
  res.set('Cache-Control', 'private, no-store').set('Referrer-Policy', 'no-referrer')
  if (thumbnail === null) return sendPendingThumbnail(res)
  return res.status(REDIRECT_FOUND).set('Location', thumbnail).end()
}
