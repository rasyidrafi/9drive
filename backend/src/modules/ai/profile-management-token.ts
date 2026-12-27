import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { env } from '../../config/env.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'

export type OwnerProfileKey = { userId: string; profileId: string }

const ERASE_CONFIRMATION_TTL_MS = 300_000
const confirmation = z.strictObject({
  scopeEpoch: z.number().int().nonnegative(),
  snapshot: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: z.number().int().positive(),
})

function signature({ userId, profileId }: OwnerProfileKey, payload: string) {
  return createHmac('sha256', env.JWT_ACCESS_SECRET)
    .update(JSON.stringify(['ai-profile-erase-v1', userId, profileId, payload]))
    .digest()
}

// WHY: Authenticate the snapshot so hidden physical impact counts cannot be guessed from it.
export function eraseSnapshot(key: OwnerProfileKey, value: unknown) {
  return signature(key, `snapshot:${JSON.stringify(value)}`).toString('hex')
}

function invalidConfirmation() {
  return new HttpError(HTTP.CONFLICT, 'AI_PROFILE_ERASE_PREVIEW_REQUIRED', 'Preview this profile again before erasing it.')
}

export function issueEraseToken(key: OwnerProfileKey, claims: Omit<z.infer<typeof confirmation>, 'expiresAt'>) {
  const payload = Buffer.from(JSON.stringify({ ...claims, expiresAt: Date.now() + ERASE_CONFIRMATION_TTL_MS })).toString('base64url')
  return `${payload}.${signature(key, payload).toString('base64url')}`
}

function verifiedPayload(key: OwnerProfileKey, token: string) {
  const segments = token.split('.')
  if (segments.length !== 2) throw invalidConfirmation()
  const [payload, mac] = segments
  if (payload === '' || mac === '') throw invalidConfirmation()
  const expected = signature(key, payload)
  const actual = Buffer.from(mac, 'base64url')
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw invalidConfirmation()
  return Buffer.from(payload, 'base64url').toString('utf8')
}

export function readEraseToken(key: OwnerProfileKey, token: string) {
  const data = confirmation.safeParse(JSON.parse(verifiedPayload(key, token)))
  if (!data.success || data.data.expiresAt <= Date.now()) throw invalidConfirmation()
  return data.data
}
