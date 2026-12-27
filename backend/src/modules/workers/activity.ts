import { env } from '../../config/env.js'
import { prisma } from '../../config/prisma.js'
import { currentProgress } from './progress.js'

const RECENT_PER_QUEUE = 50
const fields = {
  id: true, task: true, status: true, workerId: true, createdAt: true, queuedAt: true, startedAt: true,
  processingFinishedAt: true, completedAt: true, leaseExpiresAt: true, progressPercent: true, etaAt: true, errorCode: true,
} as const

// DESIGN: Select only operational metadata. Neither file identifiers nor worker results belong here.
export async function recentActivity(userId: string) {
  const query = { where: { userId }, select: fields, orderBy: { updatedAt: 'desc' as const }, take: RECENT_PER_QUEUE }
  const [media, compression, ai, processing] = await Promise.all([
    prisma.mediaJob.findMany(query),
    prisma.compressionJob.findMany(query),
    env.AI_ENABLED ? prisma.aiJob.findMany(query) : [],
    prisma.processingJob.findMany(query),
  ])
  const rows = [...media, ...compression, ...ai, ...processing]
  return rows.map(job => ({
    id: job.id, task: job.task, status: job.status, workerId: job.workerId, createdAt: job.createdAt, queuedAt: job.queuedAt,
    startedAt: job.status === 'queued' ? null : job.startedAt,
    completedAt: job.completedAt, errorCode: job.errorCode, ...currentProgress(job),
    processingFinishedAt: job.processingFinishedAt,
  }))
}
