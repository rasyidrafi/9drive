import type { Prisma } from '@prisma/client'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'

type OwnerProfileKey = { userId: string; profileId: string }

export async function lockOwnerProfile(tx: Prisma.TransactionClient, key: OwnerProfileKey) {
  const { userId, profileId } = key
  await tx.aiOwnerProfile.createMany({ data: [key], skipDuplicates: true })
  const rows = await tx.$queryRaw<{ disposition: string; scopeEpoch: number }[]>`
    SELECT disposition, scope_epoch AS scopeEpoch FROM ai_owner_profiles
    WHERE user_id = ${userId} AND profile_id = ${profileId} FOR UPDATE
  `
  const scope = rows.at(0)
  if (scope === undefined) throw new Error('Owner profile missing after creation')
  return scope
}

export function profileUnavailable() {
  return new HttpError(HTTP.CONFLICT, 'AI_PROFILE_UNAVAILABLE', 'This profile does not accept new work.')
}
