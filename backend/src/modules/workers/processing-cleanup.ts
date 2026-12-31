import { lstat, opendir } from 'node:fs/promises'
import path from 'node:path'
import { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { abandonProcessingArtifacts } from '../s3/private-artifacts.js'
import { discardWorkspace, processingRoot } from './processing-store.js'
import {
  DETACHED_GROUPING_EXECUTION_MODES,
  deleteDetachedGroupingEvidenceForJobs,
  sweepExpiredGroupingEvidence,
} from './grouping-evidence.js'

const CLEANUP_MS = 60_000
const HISTORY_MS = 604_800_000
const ORPHAN_GRACE_MS = 300_000
const BATCH = 100
const DETACHED_GROUPING_MODES: readonly string[] = Object.values(DETACHED_GROUPING_EXECUTION_MODES)

async function removeOrphans(root: string) {
  const dir = await opendir(root).catch(() => null)
  if (!dir) return
  for await (const entry of dir) {
    if (!entry.isDirectory() || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(entry.name)) continue
    const id = entry.name
    const info = await lstat(path.join(root, id)).catch(() => null)
    if (!info || info.mtimeMs > Date.now() - ORPHAN_GRACE_MS) continue
    const live = await prisma.processingJob.findFirst({ where: { id, expiresAt: { gt: new Date() } }, select: { id: true } })
    if (!live) await discardWorkspace(id)
  }
}

async function cleanupExpiredEvidenceAndResults(now: Date, detachedCancelled: readonly string[]) {
  if (detachedCancelled.length) {
    await deleteDetachedGroupingEvidenceForJobs({ db: prisma, jobIds: detachedCancelled })
      .catch(() => console.warn('[workers] Grouping evidence cleanup deferred.'))
  }
  await prisma.processingJob.updateMany({ where: { expiresAt: { lte: now }, result: { not: Prisma.DbNull },
    executionMode: { notIn: [...DETACHED_GROUPING_MODES] } }, data: { result: Prisma.DbNull, params: {} } })
  await prisma.processingJob.updateMany({ where: { expiresAt: { lte: now }, result: { not: Prisma.DbNull },
    executionMode: { in: [...DETACHED_GROUPING_MODES] } }, data: { result: Prisma.DbNull } })
  await sweepExpiredGroupingEvidence({ db: prisma, now, limit: BATCH })
    .catch(() => console.warn('[workers] Grouping evidence sweep deferred.'))
}

export async function cleanupProcessing() {
  const root = processingRoot()
  if (root === null) return
  const now = new Date()
  const expired = await prisma.processingJob.findMany({ where: { expiresAt: { lte: now }, status: { in: ['queued', 'leased'] } },
    select: { id: true, executionMode: true }, take: BATCH })
  const cancelled: string[] = []
  const detachedCancelled: string[] = []
  for (const { id, executionMode } of expired) {
    const changed = await prisma.processingJob.updateMany({ where: { id, expiresAt: { lte: now }, status: { in: ['queued', 'leased'] } },
      data: { status: 'cancelled', completedAt: now, params: {}, result: Prisma.DbNull, leaseHash: null, leaseExpiresAt: null, errorCode: 'PRODUCER_EXPIRED' } })
    if (!changed.count) continue
    cancelled.push(id)
    if (DETACHED_GROUPING_MODES.includes(executionMode)) detachedCancelled.push(id)
    await discardWorkspace(id)
  }
  if (cancelled.length) {
    await abandonProcessingArtifacts(cancelled).catch(() => console.warn('[workers] Artifact abandonment marker deferred.'))
  }
  await cleanupExpiredEvidenceAndResults(now, detachedCancelled)
  await prisma.processingJob.deleteMany({ where: { expiresAt: { lt: new Date(Date.now() - HISTORY_MS) } } })
  await removeOrphans(root)
}

export function startProcessingCleanup() {
  if (processingRoot() === null) return
  const tick = async () => {
    try { await cleanupProcessing() } catch { console.warn('[workers] Workspace cleanup deferred.') }
    setTimeout(() => { void tick() }, CLEANUP_MS).unref()
  }
  void tick()
}
