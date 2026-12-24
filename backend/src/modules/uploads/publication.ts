import type { Prisma } from '@prisma/client'
import { env } from '../../config/env.js'

// Persist the event with the file, never via an after-response callback.
// Core-only uploads and provider syncs must not be picked up on a later opt-in.
export async function uploadPublication(tx: Prisma.TransactionClient): Promise<{ uploadedAt?: Date }> {
  if (!env.AI_ENABLED) return {}
  // Use the same clock as the consent windows, even with multiple API hosts.
  const [publication] = await tx.$queryRaw<{ uploadedAt: Date }[]>`SELECT UTC_TIMESTAMP(3) AS uploadedAt`
  return publication
}
