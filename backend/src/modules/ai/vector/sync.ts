import { randomUUID } from 'node:crypto'
import { prisma } from '../../../config/prisma.js'
import { derivePoints, findSpace } from './points.js'
import { loadSources, pendingWork, type Work } from './source.js'
import type { Point, VectorConfig } from './types.js'

// Serialize writers across API replicas without keeping an open transaction or
// a database connection reserved during network IO. Crashed leases expire.
async function acquire(token: string) {
  await prisma.$executeRaw`INSERT IGNORE INTO ai_vector_leases (id, token, expires_at) VALUES (1, ${token}, UTC_TIMESTAMP(3))`
  return await prisma.$executeRaw`UPDATE ai_vector_leases SET token = ${token}, expires_at = UTC_TIMESTAMP(3) + INTERVAL 60 SECOND
    WHERE id = 1 AND (token = ${token} OR expires_at <= UTC_TIMESTAMP(3))` === 1
}

async function syncJob({ store, spaces }: VectorConfig, { id, userId }: Work) {
  const previous = await prisma.aiVectorEntry.findUnique({ where: { jobId: id } })
  const [source] = await loadSources(userId, [id])
  const space = source && findSpace(spaces, source)
  if (previous && previous.collection !== space?.collection) {
    const old = spaces.find(s => s.collection === previous.collection)
    if (old) await store.replace(old, id, [])
    // Retired collections are removed before this batch starts.
    await prisma.aiVectorEntry.deleteMany({ where: { jobId: id } })
  }
  if (!source || !space) return
  let points: Point[] = []
  let state = 'indexed'
  try {
    points = derivePoints(space, source)
    if (space.task === 'face.analysis' && points.length !== (source.result as { faces: unknown[] }).faces.length) {
      state = 'failed' // still retain independently valid slots
    }
  } catch { state = 'failed' }
  // Commit intent BEFORE sending vectors. Even a crash between Qdrant's ACK
  // and MySQL bookkeeping followed by a file cascade leaves a cleanup record.
  const intent = { userId, collection: space.collection, sourceUpdatedAt: source.updatedAt, state: 'pending' }
  await prisma.aiVectorEntry.upsert({ where: { jobId: id }, create: { jobId: id, ...intent }, update: intent })
  await store.replace(space, id, points)
  await prisma.aiVectorEntry.update({ where: { jobId: id }, data: { state, points: points.length, syncedAt: new Date() } })
}

const batch = 32
export function createSync(config: VectorConfig) {
  const verified = new Set<string>()
  let after = ''
  const { spaces, store } = config
  return async () => {
    const token = randomUUID()
    if (!await acquire(token)) return false
    try {
      const existing = new Set(await store.collections())
      const retired = await prisma.aiVectorEntry.findMany({
        where: { collection: { notIn: spaces.map(s => s.collection) } }, select: { collection: true }, distinct: ['collection'],
      })
      for (const { collection } of retired) {
        if (!await acquire(token)) return false
        if (existing.has(collection)) await store.drop(collection)
        await prisma.aiVectorEntry.deleteMany({ where: { collection } })
      }
      for (const space of spaces) {
        if (!existing.has(space.collection)) {
          // Invalidate first, so a restart right after creation cannot mistake
          // an empty replacement for an already populated collection.
          await prisma.aiVectorEntry.updateMany({ where: { collection: space.collection }, data: { state: 'pending' } })
          verified.delete(space.collection)
        }
        if (!verified.has(space.collection)) {
          if (!await acquire(token)) return false
          await store.ensure(space)
          verified.add(space.collection)
        }
      }
      const rows = await pendingWork(spaces, after, batch)
      for (const row of rows) {
        if (!await acquire(token)) return false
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
      if (await sync()) delay = 50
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
