import { z } from 'zod'
import { workerTransaction } from './runtime.js'

type Merge<T> = (stored: Record<string, unknown>) => { record: Record<string, unknown>; routing: T }

// WHY: Both task families share one policy document. Serialize creation and edits, including the first concurrent PATCH.
export async function mergeOwnerPolicy<T>(userId: string, merge: Merge<T>): Promise<T> {
  return await workerTransaction(async tx => {
    await tx.$executeRaw`
      INSERT INTO worker_policies (userId, routing) VALUES (${userId}, '{}')
      ON DUPLICATE KEY UPDATE userId = userId
    `
    const rows = await tx.$queryRaw<{ routing: string }[]>`
      SELECT routing FROM worker_policies WHERE userId = ${userId} FOR UPDATE
    `
    const stored = z.record(z.string(), z.unknown()).parse(JSON.parse(rows[0].routing))
    const merged = merge(stored)
    const routing = JSON.stringify(merged.record)
    await tx.workerPolicy.upsert({ where: { userId }, create: { userId, routing }, update: { routing } })
    return merged.routing
  })
}
