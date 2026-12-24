import { Prisma, type AiPeopleState } from '@prisma/client'
import { prisma } from '../../../config/prisma.js'
import { derivePoints, findSpace } from '../vector/points.js'
import { searchSimilar } from '../vector/search.js'
import { loadSources, type CurrentSource } from '../vector/source.js'
import type { Point } from '../vector/types.js'
import type { PeopleConfig } from './config.js'
import { access, digest, inventory, save, writer, type Inventory } from './repository.js'
import type { Face } from './types.js'
import { match } from './match.js'

function observation(source: CurrentSource, point: Point, space: string): Face {
  return { id: source.id.replaceAll('-', '') + digest([point.payload.fingerprint, source.updatedAt, point.payload.slot]).slice(0, 32),
    pending: true, fileId: source.fileId, jobId: source.id, slot: point.payload.slot, space,
    personId: null, confirmed: false, rejected: [], suggestion: null, skipped: false }
}

export function work(config: PeopleConfig, data: Inventory, state: AiPeopleState) {
  const ordered = [...data.active].sort()
  const key = digest([ordered, [...config.rules]])
  const cursor = key === state.workKey ? state.cursor : null
  const targets = ordered.filter(id => {
    const face = data.book.faces[id]
    return (face.pending || !cursor || id > cursor) && !face.confirmed && !face.skipped && config.rules.has(face.space)
  })
  return { key, targets, pending: targets.length + data.need.length }
}

async function ingest(config: PeopleConfig, owner: AiPeopleState, data: Inventory) {
  const { userId, revision } = owner
  const rows = await loadSources(userId, data.need.slice(0, 32))
  const sources = rows.flatMap(source => {
    const space = findSpace(config.spaces, source)
    if (!space) return []
    const faces = derivePoints(space, source).map(point => observation(source, point, space.collection))
    return [{ userId, jobId: source.id, version: source.updatedAt, space: space.collection, faces }]
  })
  await prisma.$transaction(async tx => {
    const current = await writer(tx, userId, revision)
    if (!current.enabled || !current.indexing) return
    const fresh = await inventory(tx, userId, config)
    if (fresh.stale.length) await tx.aiPeopleSource.deleteMany({ where: { userId, jobId: { in: fresh.stale } } })
    const needed = new Set(fresh.need)
    const insert = sources.filter(row => needed.has(row.jobId))
    if (insert.length) await tx.aiPeopleSource.createMany({ data: insert })
    // New arrivals have a pending flag even when their ID precedes the
    // cursor. Preserve progress on the old set unless a source disappeared.
    const continuing = work(config, fresh, owner).key === owner.workKey
    const expanded = [...fresh.active, ...insert.flatMap(row => row.faces.map(f => f.id))].sort()
    await tx.aiPeopleState.update({ where: { userId }, data: {
      revision: { increment: 1 }, lastSyncAt: new Date(), failed: false,
      workKey: digest([expanded, [...config.rules]]), cursor: continuing ? owner.cursor : null,
    } })
  })
}

async function decide(config: PeopleConfig, state: AiPeopleState, data: Inventory) {
  const { userId, revision } = state
  const { targets, key } = work(config, data, state)
  if (!targets.length && state.workKey === key && !state.failed) return
  const batch = targets.slice(0, 8)
  let next = data.book
  const ids = [...data.active]
  // Wait for catch-up, but never block ingestion or manual edits on Qdrant.
  if (batch.length && ids.some(id => config.rules.has(next.faces[id].space) && !data.indexed.has(id))) return
  for (const id of batch) {
    const face = next.faces[id]
    const { matches } = await searchSimilar(config, userId, { jobId: face.jobId, slot: face.slot, limit: 100 })
    const keys = new Set(matches.map(m => `${m.jobId}:${m.slot}`))
    const candidates = new Set(ids.filter(other => keys.has(`${next.faces[other].jobId}:${next.faces[other].slot}`)))
    const persons = new Set([...candidates, id].map(other => next.faces[other].personId).filter(Boolean))
    // Only load bounded direct references. A partial automatic group must
    // not look stronger merely because a distant member fell outside top K.
    const jobs = new Set<string>([face.jobId])
    for (const other of candidates) jobs.add(next.faces[other].jobId)
    let extra = 64
    for (const other of ids) {
      const ref = next.faces[other]
      if (face.space !== ref.space || candidates.has(other) || other === id) continue
      if ((ref.confirmed && persons.has(ref.personId)) || ref.rejected.some(p => persons.has(p))) {
        if (extra-- <= 0) break
        jobs.add(ref.jobId)
        candidates.add(other)
      }
    }
    const vectors = new Map<string, number[]>()
    const list = [...jobs]
    for (let offset = 0; offset < list.length; offset += 64) {
      for (const row of await loadSources(userId, list.slice(offset, offset + 64))) {
        const space = findSpace(config.spaces, row)
        if (space?.collection !== face.space) continue
        for (const point of derivePoints(space, row)) {
          const ref = observation(row, point, face.space)
          if (data.active.has(ref.id)) vectors.set(ref.id, point.vector)
        }
      }
    }
    if (!vectors.has(id)) return
    const eligible = Object.fromEntries(ids.map(key => [key, next.faces[key]]))
    const decision = match({ people: next.people, faces: eligible }, id, vectors, candidates, config.rules.get(face.space)!)
    next = { people: decision.people, faces: { ...next.faces, ...decision.faces } }
  }
  await prisma.$transaction(async tx => {
    const current = await writer(tx, userId, revision)
    if (!current.enabled || !current.indexing || !current.state || current.state.cursor !== state.cursor) return
    const fresh = await inventory(tx, userId, config)
    if (fresh.need.length || work(config, fresh, state).key !== key) return
    const changed = next.people !== data.book.people || ids.some(id => next.faces[id] !== data.book.faces[id])
    next = { ...next, faces: { ...next.faces } }
    for (const id of batch) next.faces[id] = { ...next.faces[id], pending: false }
    await save(tx, userId, data.book, next)
    const cursor = key === state.workKey ? state.cursor : null
    const last = batch.at(-1)
    await tx.aiPeopleState.update({ where: { userId }, data: { workKey: key,
      cursor: last && (!cursor || last > cursor) ? last : cursor, failed: false,
      lastSyncAt: new Date(), revision: changed ? { increment: 1 } : undefined } })
  })
}

// Clean invalidated versions even when a user has paused grouping. Trash is
// intentionally retained; permanent file deletion also cascades via the job.
async function cleanup(userId: string) {
  await prisma.$transaction(async tx => {
    const removed = await tx.$executeRaw`DELETE s FROM ai_people_sources s JOIN ai_jobs j ON j.id=s.job_id
      WHERE s.user_id=${userId} AND (j.status <> 'completed' OR j.updated_at <> s.version OR j.user_id <> s.user_id)`
    const state = await tx.aiPeopleState.findUnique({ where: { userId } })
    if (!state) return
    const undo = state.undo as {faces: Record<string, Face>} | null
    const ids = [...new Set(Object.values(undo?.faces ?? {}).map(f => f.jobId))]
    const invalid = ids.length && await tx.aiPeopleSource.count({ where: { userId, jobId: { in: ids } } }) !== ids.length
    if (removed || invalid) await tx.aiPeopleState.updateMany({ where: { userId, revision: state.revision },
      data: { revision: { increment: 1 }, undo: invalid ? Prisma.DbNull : undefined } })
  })
}

export async function syncOwner(config: PeopleConfig, userId: string) {
  await cleanup(userId)
  const snapshot = await prisma.$transaction(async tx => {
    const current = await access(tx, userId)
    if (current.enabled && current.indexing && current.state) return { state: current.state, data: await inventory(tx, userId, config) }
  })
  if (!snapshot) return
  const { state, data } = snapshot
  if (data.need.length || data.stale.length) await ingest(config, state, data)
  else await decide(config, state, data)
}

export function startPeople(config: PeopleConfig) {
  let after = ''
  async function tick() {
    try {
      const owners = await prisma.aiPeopleState.findMany({ where: { userId: { gt: after }, user: { role: 'admin', status: 'active' } },
        orderBy: { userId: 'asc' }, take: 16, select: { userId: true, revision: true } })
      for (const { userId, revision } of owners) {
        after = userId
        try { await syncOwner(config, userId) } catch {
          await prisma.aiPeopleState.updateMany({ where: { userId, revision, enabled: true, failed: false }, data: { failed: true } })
        }
      }
      if (owners.length < 16) after = ''
    } catch { console.warn('{"event":"ai_people_sync_unavailable"}') }
    finally { setTimeout(tick, config.intervalMs).unref() }
  }
  void tick()
}
