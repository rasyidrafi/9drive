import { Router } from 'express'
import type { NextFunction, Request, Response } from 'express'
import { prisma } from '../../config/prisma.js'
import { requireAdmin, requireAuth } from '../../middleware/auth.middleware.js'
import { getOperationsSnapshot, summarizeStorageHealth, type StorageHealthSummary } from './operations.tracker.js'

// Re-exported so the parent app can wire observation and routing from one import.
export { observeRequests } from './operations.tracker.js'

export const operationsRouter = Router()

const READINESS_TIMEOUT_MS = 1000
// Read only the first page of the (status, updatedAt) index.
const STORAGE_SCAN_LIMIT = 500
const STORAGE_CACHE_TTL_MS = 15_000

// --- Readiness --------------------------------------------------------------
// Cheap, public, and time-bounded: a single `SELECT 1` that must answer
// within READINESS_TIMEOUT_MS or the dependency is reported unavailable.
// The response is deliberately generic — it never leaks which check failed,
// a connection string, or a stack trace.
async function bounded<T>(operation: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([operation, new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), READINESS_TIMEOUT_MS)
    })])
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// A deadline does not cancel Prisma's query. Share the outstanding query
// until it actually settles rather than filling the pool during an outage.
let probeInFlight: Promise<boolean> | null = null
function probeDatabase() {
  probeInFlight ??= Promise.resolve().then(async () => {
    await prisma.$queryRaw`SELECT 1`
    return true
  }).finally(() => { probeInFlight = null })
  return bounded(probeInFlight)
}

operationsRouter.get('/ready', async (_req, res) => {
  const ready = await probeDatabase()
  return ready ? res.json({ status: 'ok' }) : res.status(503).json({ status: 'error' })
})

// --- System health ----------------------------------------------------------
// Admin-only, like everything under /system. Storage health comes from a
// short-lived in-memory cache of aggregate counts computed from already
// persisted fields (`lastError`, `lastSyncedAt`); no provider is contacted
// and no account identity is ever returned.

let storageCache: { at: number; summary: StorageHealthSummary } | null = null
let storageCacheInFlight: Promise<StorageHealthSummary> | null = null

async function loadStorageSummary(): Promise<StorageHealthSummary> {
  const rows = await prisma.connectedAccount.findMany({
    where: { status: 'connected' },
    select: {
      status: true,
      lastError: true,
      storageAccount: { select: { lastSyncedAt: true } },
    },
    orderBy: { updatedAt: 'desc' },
    take: STORAGE_SCAN_LIMIT,
  })
  return summarizeStorageHealth(rows)
}

async function getStorageSummary(): Promise<StorageHealthSummary> {
  const now = Date.now()
  if (storageCache && now - storageCache.at < STORAGE_CACHE_TTL_MS) return storageCache.summary
  if (!storageCacheInFlight) {
    storageCacheInFlight = loadStorageSummary()
      .then((summary) => {
        storageCache = { at: Date.now(), summary }
        return summary
      })
      .finally(() => {
        storageCacheInFlight = null
      })
  }
  return storageCacheInFlight
}

// Test-only seam: lets isolated suites reset the cache between cases.
export function resetStorageHealthCacheForTests() {
  probeInFlight = null
  storageCache = null
  storageCacheInFlight = null
}

operationsRouter.get('/system/health', requireAuth, requireAdmin, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const [databaseOk, storage] = await Promise.all([
      probeDatabase(),
      bounded(getStorageSummary()),
    ])
    const snapshot = getOperationsSnapshot()
    const database = databaseOk ? 'ok' : 'error'
    // A failed storage summary degrades the report instead of failing it,
    // and a database outage degrades it too. The endpoint itself stays 200:
    // it is a report, not a gate.
    const degraded = !databaseOk || storage === null || storage.unhealthy > 0
    return res.json({
      status: degraded ? 'degraded' : 'ok',
      uptimeSeconds: snapshot.uptimeSeconds,
      requests: snapshot.requests,
      errors: snapshot.errors,
      ...(!storage && { storageUnavailable: true }),
      storage: storage ?? { connected: 0, unhealthy: 0, stale: 0 },
      database,
      recentErrors: snapshot.recentErrors,
    })
  } catch (error) {
    return next(error)
  }
})
