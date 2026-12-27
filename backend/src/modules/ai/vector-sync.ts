import { randomUUID } from 'node:crypto'
import { setTimeout as delayTimer } from 'node:timers/promises'
import { prisma } from '../../config/prisma.js'
import { beginCleanup, beginIndex, finishCleanup, finishIndex, preserveIntent, retryEntry } from './vector-checkpoints.js'
import { derivePoints, findSpace } from './vector/points.js'
import { cleanupWork, type CurrentSource, demandedProfiles, loadSources, pendingWork, type Work } from './vector-source.js'
import type { Space, Store, VectorConfig } from './vector/types.js'

function isAborted(signal: AbortSignal | undefined) {
  return signal?.aborted === true
}

// WHY: Expiring leases serialize writers without reserving a connection during network I/O.
async function acquire(token: string) {
  await prisma.$executeRaw`INSERT IGNORE INTO ai_vector_leases (id, token, expires_at) VALUES (1, ${token}, UTC_TIMESTAMP(3))`
  return (
    (await prisma.$executeRaw`UPDATE ai_vector_leases SET token = ${token}, expires_at = UTC_TIMESTAMP(3) + INTERVAL 60 SECOND
    WHERE id = 1 AND (token = ${token} OR expires_at <= UTC_TIMESTAMP(3))`) === 1
  )
}

async function clean(store: Store, { row, token }: { row: Work; token: string }) {
  const entry = await prisma.aiVectorEntry.findUnique({ where: { resultId: row.id } })
  if (!entry) return
  const address = {
    resultId: entry.resultId, ownerId: entry.userId, profileId: entry.profileId, collection: entry.collection,
  }
  if (!(await beginCleanup(address, token))) return
  let committed = false
  try {
    await store.remove(address)
    committed = (await finishCleanup(address, token)) === 1
  } finally {
    if (!committed) await retryEntry(address)
  }
}

async function index(store: Store, { space, row, token }: { space: Space; row: Work; token: string }) {
  const source = (await loadSources(row.userId, [row.id])).at(0)
  if (!source || !findSpace([space], source)) return
  const previous = await prisma.aiVectorEntry.findUnique({ where: { resultId: row.id } })
  if (previous && (previous.collection !== space.collection || previous.profileId !== space.profileId || previous.userId !== row.userId))
    throw new Error('Vector checkpoint configuration mismatch')
  const intent = {
    resultId: source.id, ownerId: source.userId, profileId: source.profileId, collection: space.collection,
    completedAt: source.completedAt, scopeEpoch: source.scopeEpoch,
  }
  if (!(await beginIndex(intent, token))) return
  const points = validPoints(space, source)
  if (!points) {
    await finishIndex({ intent, state: 'failed', points: 0 }, token)
    return
  }
  let committed = false
  try {
    await store.replace({ ...intent, space, points })
    committed = (await finishIndex({ intent, state: 'indexed', points: points.length }, token)) === 1
  } finally {
    if (!committed) await preserveIntent(intent)
  }
}

function validPoints(space: Space, source: CurrentSource) {
  try {
    return derivePoints(space, source)
  } catch {
    return null
  }
}

async function recoverCollection(store: Store, { space, verified }: { space: Space; verified: Set<string> }) {
  const health = await store.inspect(space)
  if (health.state === 'offline') throw new Error('Vector profile unavailable')
  if (health.state === 'missing' || health.points === 0) {
    const reset = await prisma.aiVectorEntry.updateMany({
      where: {
        profileId: space.profileId, collection: space.collection, state: 'indexed',
        ...(health.state === 'missing' ? {} : { points: { gt: 0 } }),
      },
      data: { state: 'pending', syncedAt: null },
    })
    if (health.state === 'missing' || reset.count > 0) verified.delete(space.collection)
  }
  if (verified.has(space.collection)) return
  await store.ensure(space)
  verified.add(space.collection)
}

const BATCH_SIZE = 32
const BACKLOG_DELAY_MS = 50
const PROFILE_RETRY_MS = 30_000

type Lease = { token: string; signal?: AbortSignal }
type Page = { rows: Work[]; advance: (id: string) => void; visit: (row: Work) => Promise<void> }

async function renew({ signal, token }: Lease) {
  return !isAborted(signal) && await acquire(token)
}

async function processPage(lease: Lease, { rows, advance, visit }: Page) {
  for (const row of rows) {
    if (!(await renew(lease))) return null
    advance(row.id)
    await visit(row)
  }
  if (rows.length < BATCH_SIZE) advance('')
  return rows.length === BATCH_SIZE
}

function isStalled(backoff: Map<string, number>, profileId: string) {
  return (backoff.get(profileId) ?? 0) > Date.now()
}

async function tryProfile(backoff: Map<string, number>, { profileId, task }: { profileId: string; task: () => Promise<void> }) {
  if (isStalled(backoff, profileId)) return false
  try {
    await task()
    backoff.delete(profileId)
    return true
  } catch {
    if (!backoff.has(profileId)) console.warn('{"event":"ai_vector_profile_unavailable"}')
    backoff.set(profileId, Date.now() + PROFILE_RETRY_MS)
    return false
  }
}

export function createSync(config: VectorConfig, { signal }: { signal?: AbortSignal } = {}) {
  const verified = new Set<string>()
  const stalled = new Map<string, number>()
  const stalledCleanup = new Map<string, number>()
  let after = ''
  let afterCleanup = ''
  const { store } = config

  async function cleanup(lease: Lease) {
    const backoff = [...stalledCleanup.keys()].filter(profileId => isStalled(stalledCleanup, profileId))
    const rows = await cleanupWork({ after: afterCleanup, size: BATCH_SIZE, backoff })
    return await processPage(lease, {
      rows,
      advance(id) { afterCleanup = id },
      async visit(row) {
        await tryProfile(stalledCleanup, { profileId: row.profileId, task: () => clean(store, { row, token: lease.token }) })
      },
    })
  }

  async function findReady(lease: Lease, spaces: Map<string, Space>) {
    const ready: string[] = []
    for (const { profileId } of await demandedProfiles()) {
      const space = spaces.get(profileId)
      if (!space || isStalled(stalled, profileId)) continue
      if (!(await renew(lease))) return null
      const ok = await tryProfile(stalled, { profileId, task: () => recoverCollection(store, { space, verified }) })
      if (ok) ready.push(profileId)
      else verified.delete(space.collection)
    }
    return ready
  }

  async function indexing(lease: Lease) {
    const spaces = new Map(config.spaces.map(space => [space.profileId, space]))
    const ready = await findReady(lease, spaces)
    if (ready === null) return null
    const rows = await pendingWork(ready, { after, size: BATCH_SIZE })
    return await processPage(lease, {
      rows,
      advance(id) { after = id },
      async visit(row) {
        const space = spaces.get(row.profileId)
        if (!space) return
        await tryProfile(stalled, { profileId: row.profileId, task: () => index(store, { space, row, token: lease.token }) })
      },
    })
  }

  return async () => {
    if (isAborted(signal)) return false
    const token = randomUUID()
    if (!(await acquire(token))) return false
    const lease = { token, signal }
    try {
      const cleanupBacklog = await cleanup(lease)
      if (cleanupBacklog === null) return false
      const indexBacklog = await indexing(lease)
      return indexBacklog !== null && (indexBacklog || cleanupBacklog)
    } finally {
      await prisma.$executeRaw`DELETE FROM ai_vector_leases WHERE id = 1 AND token = ${token}`
    }
  }
}

export async function runVectorSync(
  config: VectorConfig,
  { standalone, signal }: { standalone: boolean; signal?: AbortSignal },
) {
  const sync = createSync(config, { signal })
  let degraded = false
  while (!isAborted(signal)) {
    let wait = config.intervalMs
    try {
      if (await sync()) wait = BACKLOG_DELAY_MS
      degraded = false
    } catch {
      if (!isAborted(signal) && !degraded) console.warn('{"event":"ai_vector_sync_unavailable"}')
      degraded = true
    }
    if (isAborted(signal)) return
    try {
      await delayTimer(wait, undefined, { signal, ref: standalone })
    } catch {
      return
    }
  }
}

export function startSync(config: VectorConfig) {
  const controller = new AbortController()
  const running = new Promise<void>(resolve => {
    const immediate = setImmediate(() => {
      void runVectorSync(config, { standalone: false, signal: controller.signal })
        .catch(() => undefined)
        .finally(resolve)
    })
    immediate.unref()
  })
  return {
    async stop() {
      controller.abort()
      await running
    },
  }
}
