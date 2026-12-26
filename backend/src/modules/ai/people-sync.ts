import { Prisma, type AiPeopleState } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { findSpace } from './vector/points.js'
import { loadSources } from './vector-source.js'
import type { PeopleConfig } from './people/config.js'
import { access, digest, inventory, save, writer, type Inventory, type Tx } from './people-repository.js'
import { activeFace, matchFace } from './people/sync-matching.js'
import { observe } from './people/sync-observations.js'
import type { Book, Face } from './people/types.js'

const INGEST_SOURCE_BATCH_SIZE = 32
const MATCH_FACE_BATCH_SIZE = 8
const OWNER_PAGE_SIZE = 16

type Snapshot = { state: AiPeopleState; data: Inventory }

function getWorkKey(config: PeopleConfig, ordered: string[]) {
  return digest([ordered, [...config.rules]])
}

export function work(config: PeopleConfig, { data, state }: { data: Inventory; state: AiPeopleState }) {
  const ordered = [...data.active].sort()
  const key = getWorkKey(config, ordered)
  const cursor = key === state.workKey ? state.cursor : null
  const faces = new Map(Object.entries(data.book.faces))
  const targets = ordered.filter(id => {
    const face = activeFace(faces, id)
    return (Boolean(face.pending) || cursor === null || cursor === '' || id > cursor)
      && !face.confirmed && !face.skipped && config.rules.has(face.space)
  })
  return { key, targets, pending: targets.length + data.need.length }
}

async function ingest(config: PeopleConfig, { state: owner, data }: Snapshot) {
  const { userId, revision } = owner
  const rows = await loadSources(userId, data.need.slice(0, INGEST_SOURCE_BATCH_SIZE))
  const sources = rows.flatMap(source => {
    const space = findSpace(config.spaces, source)
    if (space === undefined) return []
    const faces = observe(space, source).map(({ face }) => face)
    return [{ userId, jobId: source.id, version: source.updatedAt, space: space.collection, faces }]
  })
  await prisma.$transaction(async tx => {
    const current = await writer(tx, { userId, revision })
    if (!current.enabled || !current.indexing) return
    const fresh = await inventory(tx, { userId, config })
    if (fresh.stale.length > 0) await tx.aiPeopleSource.deleteMany({ where: { userId, jobId: { in: fresh.stale } } })
    const needed = new Set(fresh.need)
    const insert = sources.filter(row => needed.has(row.jobId))
    if (insert.length > 0) await tx.aiPeopleSource.createMany({ data: insert })
    // WHY: Pending arrivals may precede the cursor; preserve old progress unless the active work set changed.
    const continuing = work(config, { data: fresh, state: owner }).key === owner.workKey
    const expanded = [...fresh.active, ...insert.flatMap(row => row.faces.map(face => face.id))].sort()
    await tx.aiPeopleState.update({ where: { userId }, data: {
      revision: { increment: 1 }, lastSyncAt: new Date(), failed: false,
      workKey: getWorkKey(config, expanded), cursor: continuing ? owner.cursor : null,
    } })
  })
}

function hasUnindexedFaces(config: PeopleConfig, data: Inventory) {
  const faces = new Map(Object.entries(data.book.faces))
  return [...data.active].some(id => config.rules.has(activeFace(faces, id).space) && !data.indexed.has(id))
}

function hasDecisionChanges(before: Book, { next, active }: { next: Book; active: ReadonlySet<string> }) {
  if (next.people !== before.people) return true
  const previousFaces = new Map(Object.entries(before.faces))
  const nextFaces = new Map(Object.entries(next.faces))
  return [...active].some(id => nextFaces.get(id) !== previousFaces.get(id))
}

function clearPending(book: Book, batch: string[]): Book {
  const faces = new Map(Object.entries(book.faces))
  for (const id of batch) faces.set(id, { ...activeFace(faces, id), pending: false })
  return { ...book, faces: Object.fromEntries(faces) }
}

function nextCursor(state: AiPeopleState, { key, batch }: { key: string; batch: string[] }) {
  const cursor = key === state.workKey ? state.cursor : null
  const last = batch.at(-1)
  if (last === undefined || last === '') return cursor
  return cursor === null || cursor === '' || last > cursor ? last : cursor
}

type Decision = Snapshot & { config: PeopleConfig; next: Book; key: string; batch: string[] }

async function saveDecision(tx: Tx, { config, state, data, next, key, batch }: Decision) {
  const { userId, revision } = state
  const current = await writer(tx, { userId, revision })
  if (!current.enabled || !current.indexing || current.state === null || current.state.cursor !== state.cursor) return
  const fresh = await inventory(tx, { userId, config })
  if (fresh.need.length > 0 || work(config, { data: fresh, state }).key !== key) return
  const changed = hasDecisionChanges(data.book, { next, active: data.active })
  await save(tx, { userId, before: data.book, after: clearPending(next, batch) })
  await tx.aiPeopleState.update({ where: { userId }, data: { workKey: key,
    cursor: nextCursor(state, { key, batch }), failed: false,
    lastSyncAt: new Date(), revision: changed ? { increment: 1 } : undefined } })
}

async function decide(config: PeopleConfig, { state, data }: Snapshot) {
  const { targets, key } = work(config, { data, state })
  if (targets.length === 0 && state.workKey === key && !state.failed) return
  const batch = targets.slice(0, MATCH_FACE_BATCH_SIZE)
  // WHY: Wait for Qdrant catch-up before matching, without blocking ingestion or manual edits.
  if (batch.length > 0 && hasUnindexedFaces(config, data)) return
  const context = { config, userId: state.userId, ids: [...data.active], active: data.active }
  let next = data.book
  for (const id of batch) {
    const decision = await matchFace(context, { book: next, id })
    if (decision === undefined) return
    next = decision
  }
  await prisma.$transaction(tx => saveDecision(tx, { config, state, data, next, key, batch }))
}

// WHY: Clean invalidated versions even when grouping is paused. Retain Trash; permanent deletion cascades via the job.
async function cleanup(userId: string) {
  await prisma.$transaction(async tx => {
    const removed = await tx.$executeRaw`DELETE s FROM ai_people_sources s JOIN ai_jobs j ON j.id=s.job_id
      WHERE s.user_id=${userId} AND (j.status <> 'completed' OR j.updated_at <> s.version OR j.user_id <> s.user_id)`
    const state = await tx.aiPeopleState.findUnique({ where: { userId } })
    if (state === null) return
    const undo = state.undo as {faces: Record<string, Face>} | null
    const ids = [...new Set(Object.values(undo?.faces ?? {}).map(face => face.jobId))]
    const invalid = ids.length > 0 && await tx.aiPeopleSource.count({ where: { userId, jobId: { in: ids } } }) !== ids.length
    if (removed !== 0 || invalid) await tx.aiPeopleState.updateMany({ where: { userId, revision: state.revision },
      data: { revision: { increment: 1 }, undo: invalid ? Prisma.DbNull : undefined } })
  })
}

export async function syncOwner(config: PeopleConfig, userId: string) {
  await cleanup(userId)
  const snapshot = await prisma.$transaction(async tx => {
    const current = await access(tx, userId)
    if (current.enabled && current.indexing && current.state !== null) return { state: current.state, data: await inventory(tx, { userId, config }) }
  })
  if (snapshot === undefined) return
  if (snapshot.data.need.length > 0 || snapshot.data.stale.length > 0) await ingest(config, snapshot)
  else await decide(config, snapshot)
}

export function startPeople(config: PeopleConfig) {
  let after = ''
  async function tick() {
    try {
      const owners = await prisma.aiPeopleState.findMany({ where: { userId: { gt: after }, user: { role: 'admin', status: 'active' } },
        orderBy: { userId: 'asc' }, take: OWNER_PAGE_SIZE, select: { userId: true, revision: true } })
      for (const { userId, revision } of owners) {
        after = userId
        try { await syncOwner(config, userId) } catch {
          await prisma.aiPeopleState.updateMany({ where: { userId, revision, enabled: true, failed: false }, data: { failed: true } })
        }
      }
      if (owners.length < OWNER_PAGE_SIZE) after = ''
    } catch { console.warn('{"event":"ai_people_sync_unavailable"}') }
    finally { setTimeout(() => { void tick() }, config.intervalMs).unref() }
  }
  void tick()
}
