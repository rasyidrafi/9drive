import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { env } from '../../config/env.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'

const MAX_CURSOR_LENGTH = 256
export const backfillCursorSchema = z.string().max(MAX_CURSOR_LENGTH).regex(/^[\w-]+\.[\w-]{43}$/u)
const positionSchema = z.tuple([z.uuid(), z.iso.datetime({ precision: 3 })])
export type BackfillPosition = z.infer<typeof positionSchema>
export type BackfillScope = {
  userId: string; task: string; profileId: string | null; workerId?: string;
  modelId?: string; modelRevision?: string; videoConsent: boolean; scopeEpoch: number;
}

function signature(payload: string, scope: BackfillScope) {
  const { userId, task, profileId, workerId, modelId, modelRevision, videoConsent, scopeEpoch } = scope
  return createHmac('sha256', env.JWT_ACCESS_SECRET).update(JSON.stringify([
    'ai-backfill/missing-only/v1', userId, task, profileId, workerId, modelId, modelRevision, videoConsent, scopeEpoch, payload,
  ])).digest()
}

export function encodeBackfillCursor(position: BackfillPosition, scope: BackfillScope) {
  const payload = Buffer.from(JSON.stringify(position)).toString('base64url')
  return `${payload}.${signature(payload, scope).toString('base64url')}`
}

export function decodeBackfillCursor(cursor: string, scope: BackfillScope): BackfillPosition {
  try {
    const [payload, mac] = backfillCursorSchema.parse(cursor).split('.')
    const digest = Buffer.from(mac, 'base64url')
    if (digest.toString('base64url') === mac && timingSafeEqual(signature(payload, scope), digest)) {
      return positionSchema.parse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')))
    }
  } catch {
    // WHY: Invalid and mismatched cursors share one response.
  }
  throw new HttpError(HTTP.BAD_REQUEST, 'AI_BACKFILL_CURSOR_INVALID', 'Start a new backfill for this target.')
}
