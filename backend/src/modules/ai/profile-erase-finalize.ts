import type { Prisma } from '@prisma/client'
import type { OwnerProfileKey } from './profile-management-token.js'

export function finishErases(tx: Prisma.TransactionClient, { userId, profileId }: OwnerProfileKey) {
  return tx.$executeRaw`
    UPDATE ai_owner_profiles p SET p.disposition = 'archived', p.updated_at = UTC_TIMESTAMP(3)
    WHERE p.user_id = ${userId} AND p.profile_id = ${profileId} AND p.disposition = 'erasing'
      AND NOT EXISTS (SELECT 1 FROM ai_vector_entries e WHERE e.user_id = p.user_id AND e.profile_id = p.profile_id)
  `
}
