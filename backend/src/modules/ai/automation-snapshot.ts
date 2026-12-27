import type { Prisma } from '@prisma/client'
import { tasks } from './tasks.js'

const MAX_BACKLOG_STATUS_GROUPS = 128
const outstandingStatuses = ['queued', 'leased']

type Target = { task: string; profileId: string | null }
type Backlog = Target & { queued: number; leased: number }

function targetKey({ task, profileId }: Target) {
  return JSON.stringify([task, profileId])
}

async function readBacklog(tx: Prisma.TransactionClient, userId: string) {
  const groups = await tx.aiJob.groupBy({
    by: ['task', 'profileId', 'status'],
    where: { userId, automatic: true, automaticRevoked: false, status: { in: outstandingStatuses } },
    orderBy: [{ task: 'asc' }, { profileId: 'asc' }, { status: 'asc' }],
    _count: { _all: true },
    take: MAX_BACKLOG_STATUS_GROUPS + 1,
  })
  const backlog = new Map<string, Backlog>()
  for (const { task, profileId, status, _count } of groups.slice(0, MAX_BACKLOG_STATUS_GROUPS)) {
    if (status !== 'queued' && status !== 'leased') continue
    const key = targetKey({ task, profileId })
    const entry = backlog.get(key) ?? { task, profileId, queued: 0, leased: 0 }
    if (status === 'queued') entry.queued = _count._all
    else entry.leased = _count._all
    backlog.set(key, entry)
  }
  const overflow = groups.at(MAX_BACKLOG_STATUS_GROUPS)
  // WHY: A target spanning the limit must never report a partial pair of counts.
  if (overflow !== undefined) backlog.delete(targetKey(overflow))
  return { backlog: [...backlog.values()], backlogTruncated: overflow !== undefined }
}

export async function automationSnapshot(tx: Prisma.TransactionClient, userId: string) {
  const backlog = await readBacklog(tx, userId)
  const activeGrants = await tx.aiAutomationGrant.findMany({
    where: { userId, effectiveUntil: null, task: { in: tasks } },
    select: { task: true, profileId: true, effectiveAfter: true },
    orderBy: [{ task: 'asc' }, { profileId: 'asc' }],
    take: tasks.length,
  })
  return { ...backlog, activeGrants }
}
