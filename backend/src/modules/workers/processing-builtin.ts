import { prisma } from '../../config/prisma.js'

export const PROCESSING_HEARTBEAT_MS = 45_000

export async function processingBuiltinStatus(): Promise<{
  online: boolean
  heartbeatAt: string | null
  concurrency: number
  advertisedTasks: string[]
  resources: unknown
  capabilities: unknown
} | null> {
  const row = await prisma.processingBuiltin.findUnique({ where: { id: 1 } })
  if (row === null || row.heartbeatAt === null) return null
  return {
    online: Date.now() - row.heartbeatAt.getTime() < PROCESSING_HEARTBEAT_MS,
    heartbeatAt: row.heartbeatAt.toISOString(),
    concurrency: row.concurrency,
    advertisedTasks: Array.isArray(row.tasks) ? row.tasks.filter((task): task is string => typeof task === 'string') : [],
    resources: row.resources,
    capabilities: row.capabilities,
  }
}
