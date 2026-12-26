import { randomUUID } from 'node:crypto'
import { prisma } from '../../config/prisma.js'
import { derivePoints, findSpace } from './vector/points.js'
import { type CurrentSource, loadSources, pendingWork, type Work } from './vector-source.js'
import type { Point, Space, VectorConfig } from './vector/types.js'

// WHY: Expiring leases serialize writers without reserving a connection during network I/O.
async function acquire(token: string) {
  await prisma.$executeRaw`INSERT IGNORE INTO ai_vector_leases (id, token, expires_at) VALUES (1, ${token}, UTC_TIMESTAMP(3))`
  return (
    (await prisma.$executeRaw`UPDATE ai_vector_leases SET token = ${token}, expires_at = UTC_TIMESTAMP(3) + INTERVAL 60 SECOND
    WHERE id = 1 AND (token = ${token} OR expires_at <= UTC_TIMESTAMP(3))`) === 1
  )
}

async function syncJob({ store, spaces }: VectorConfig, { id, userId }: Work) {
  const previous = await prisma.aiVectorEntry.findUnique({ where: { jobId: id } })
  const source = (await loadSources(userId, [id])).at(0)
  const space = source === undefined ? undefined : findSpace(spaces, source)
  if (previous && previous.collection !== space?.collection) {
    const old = spaces.find((candidate) => candidate.collection === previous.collection)
    if (old) await store.replace({ space: old, jobId: id, points: [] })
    // WHY: Cascades can bypass availability checks. Schedule a sweep before discarding the cleanup intent.
    if (old?.task === 'face.analysis') {
      await prisma.aiPeopleState.updateMany({
        where: { userId: previous.userId, workKey: { not: null } },
        data: { workKey: null, revision: { increment: 1 } },
      })
    }
    await prisma.aiVectorEntry.deleteMany({ where: { jobId: id } })
  }
  if (!source || !space) return
  const { points, state } = indexResult(space, source)
  // WHY: Persist cleanup intent before sending any vectors, even if a cascade follows a crash.
  const intent = {
    userId,
    collection: space.collection,
    sourceUpdatedAt: source.updatedAt,
    state: 'pending',
  }
  await prisma.aiVectorEntry.upsert({
    where: { jobId: id },
    create: { jobId: id, ...intent },
    update: intent,
  })
  await store.replace({ space, jobId: id, points })
  await prisma.aiVectorEntry.update({
    where: { jobId: id },
    data: { state, points: points.length, syncedAt: new Date() },
  })
}

function indexResult(space: Space, source: CurrentSource) {
  let points: Point[] = []
  try {
    points = derivePoints(space, source)
    const isPartial =
      space.task === 'face.analysis' &&
      points.length !== (source.result as { faces: unknown[] }).faces.length
    return { points, state: isPartial ? 'failed' : 'indexed' }
  } catch {
    return { points, state: 'failed' }
  }
}

async function removeRetiredCollections(
  { store, spaces }: VectorConfig,
  { token, existing }: { token: string; existing: Set<string> },
) {
  const retired = await prisma.aiVectorEntry.findMany({
    where: { collection: { notIn: spaces.map((space) => space.collection) } },
    select: { collection: true },
    distinct: ['collection'],
  })
  for (const { collection } of retired) {
    if (!(await acquire(token))) return false
    if (existing.has(collection)) await store.drop(collection)
    await prisma.aiVectorEntry.deleteMany({ where: { collection } })
  }
  return true
}

async function ensureActiveCollections(
  { store, spaces }: VectorConfig,
  { token, existing, verified }: { token: string; existing: Set<string>; verified: Set<string> },
) {
  for (const space of spaces) {
    if (!existing.has(space.collection)) {
      // WHY: After a restart, an empty replacement must not look like an indexed collection.
      await prisma.aiVectorEntry.updateMany({
        where: { collection: space.collection },
        data: { state: 'pending' },
      })
      verified.delete(space.collection)
    }
    if (!verified.has(space.collection)) {
      if (!(await acquire(token))) return false
      await store.ensure(space)
      verified.add(space.collection)
    }
  }
  return true
}

const batch = 32
const BACKLOG_DELAY_MS = 50
export function createSync(config: VectorConfig) {
  const verified = new Set<string>()
  let after = ''
  const { spaces, store } = config
  return async () => {
    const token = randomUUID()
    if (!(await acquire(token))) return false
    try {
      const existing = new Set(await store.collections())
      if (!(await removeRetiredCollections(config, { token, existing }))) return false
      if (!(await ensureActiveCollections(config, { token, existing, verified }))) return false
      const rows = await pendingWork(spaces, { after, size: batch })
      for (const row of rows) {
        if (!(await acquire(token))) return false
        after = row.id
        await syncJob(config, row)
      }
      if (rows.length < batch) after = ''
      return rows.length === batch
    } finally {
      await prisma.$executeRaw`DELETE FROM ai_vector_leases WHERE id = 1 AND token = ${token}`
    }
  }
}

export function startSync(config: VectorConfig) {
  const sync = createSync(config)
  let degraded = false
  async function run() {
    let delay = config.intervalMs
    try {
      if (await sync()) delay = BACKLOG_DELAY_MS
      degraded = false
    } catch {
      if (!degraded) console.warn('{"event":"ai_vector_sync_unavailable"}')
      degraded = true
    } finally {
      setTimeout(() => void run(), delay).unref()
    }
  }
  setImmediate(() => void run()).unref()
}
