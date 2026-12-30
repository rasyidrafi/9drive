import { prisma } from '../../config/prisma.js'
import type { ReplicaSettings } from './config.js'
import { maxBatch, type Cover, type ReplicaClass, type Target } from './contract.js'
import type { ReplicaDisk } from './disk.js'
import { createSweep } from './maintenance-sweep.js'

export type MaintenanceOptions = {
  settings: ReplicaSettings
  hint: (target: Target) => void
  resolve: (targets: Target[]) => Promise<(Cover | undefined)[]>
  disk: (kind: ReplicaClass) => ReplicaDisk | undefined
}

const intervalMs = 30_000
const hydrationCooldownMs = 3_600_000
const hintCooldownMs = 3_600_000
const publicationOverlapMs = 5_000
const maxRecentHints = 4096
const replicaHeaderBytes = 256

export function createMaintenance(options: MaintenanceOptions, dependencies: { db?: typeof prisma; now?: () => number } = {}) {
  const { db = prisma, now = Date.now } = dependencies
  let stopped = false
  const startedAt = new Date(now())
  let manualCursor: { at: Date; id: string } | undefined
  const nextHydration = new Map<ReplicaClass | 'faces' | 'overrides', number>(), recentHints = new Map<string, number>()
  let peopleCursor: string | undefined, faceCursor: string | undefined, overrideCursor: string | undefined
  let galleryCursor: { completedAt: Date; id: string } | undefined
  const isStopped = () => stopped
  const sweep = createSweep({ ...options, stopped: isStopped, now })
  const enabled = (kind: ReplicaClass) => (kind === 'gallery' ? options.settings.gallery.write : options.settings.people.write) && !!options.disk(kind)

  function hintCover(target: Target, cover: Cover) {
    const disk = options.disk(target.kind)
    if (!disk || disk.has(cover)) return true
    const stats = disk.stats()
    if (stats.allocated + cover.artifact.receipt.bytes + replicaHeaderBytes > stats.budget) return false
    const key = JSON.stringify([target, cover.revision])
    if ((recentHints.get(key) ?? 0) > now()) return true
    if (recentHints.size >= maxRecentHints) {
      const oldest = recentHints.keys().next().value
      if (oldest !== undefined) recentHints.delete(oldest)
    }
    recentHints.set(key, now() + hintCooldownMs)
    options.hint(target)
    return true
  }

  async function submitGroup(targets: Target[]) {
    const first = targets.at(0)
    if (!first) return true
    const disk = options.disk(first.kind)
    if (!disk || disk.stats().allocated >= disk.stats().budget) return false
    try {
      const covers = await options.resolve(targets)
      if (covers.length !== targets.length) return false
      let complete = true
      for (const [index, target] of targets.entries()) {
        if (stopped) return false
        const cover = covers.at(index)
        if (cover && !hintCover(target, cover)) complete = false
      }
      return complete
    } catch { return false }
  }

  async function submit(targets: Target[]) {
    let complete = true
    const groups = new Map<string, Target[]>()
    for (const target of targets) {
      if (!enabled(target.kind)) continue
      const key = JSON.stringify([target.kind, target.userId])
      const group = groups.get(key) ?? []
      group.push(target)
      groups.set(key, group)
    }
    for (const targets of groups.values()) {
      if (stopped) return false
      if (!await submitGroup(targets)) complete = false
    }
    return complete
  }

  async function hydrateRemainingPeople() {
    if (!enabled('people') || (nextHydration.get('faces') ?? 0) > now()) return
    const rows = await db.aiPeopleFace.findMany({
      where: { thumbnail: { isNot: null }, ...(faceCursor !== undefined ? { id: { gt: faceCursor } } : {}) },
      orderBy: { id: 'asc' }, take: maxBatch, select: { id: true, userId: true, ignored: true },
    })
    if (!await submit(rows.map(row => ({ kind: 'people', id: row.id, userId: row.userId,
      ...(row.ignored ? { ignored: true } : {}) })))) return
    faceCursor = rows.length === maxBatch ? rows.at(-1)?.id : undefined
    if (faceCursor === undefined) nextHydration.set('faces', now() + hydrationCooldownMs)
  }

  async function discoverManual() {
    if (!enabled('gallery')) return
    const rows = await db.thumbnailOverride.findMany({
      where: { version: { not: null }, updatedAt: { gte: startedAt }, ...(manualCursor ? { OR: [
        { updatedAt: { gt: manualCursor.at } },
        { updatedAt: manualCursor.at, fileId: { gt: manualCursor.id } },
      ] } : {}) },
      orderBy: [{ updatedAt: 'asc' }, { fileId: 'asc' }], take: maxBatch,
      select: { fileId: true, updatedAt: true, file: { select: { userId: true } } },
    })
    if (stopped) return
    if (!await submit(rows.map(row => ({ kind: 'gallery', id: row.fileId, userId: row.file.userId })))) return
    const last = rows.at(-1)
    if (last) manualCursor = { at: last.updatedAt, id: last.fileId }
    else if (manualCursor) {
      const overlap = Math.max(startedAt.getTime(), now() - publicationOverlapMs)
      if (overlap < manualCursor.at.getTime()) manualCursor = { at: new Date(overlap), id: '' }
    }
  }

  async function hydrateOverrides() {
    if (!enabled('gallery') || (nextHydration.get('overrides') ?? 0) > now()) return
    const rows = await db.thumbnailOverride.findMany({
      where: { version: { not: null }, ...(overrideCursor !== undefined ? { fileId: { gt: overrideCursor } } : {}) },
      orderBy: { fileId: 'asc' }, take: maxBatch,
      select: { fileId: true, file: { select: { userId: true } } },
    })
    if (!await submit(rows.map(row => ({ kind: 'gallery', id: row.fileId, userId: row.file.userId })))) return
    overrideCursor = rows.length === maxBatch ? rows.at(-1)?.fileId : undefined
    if (overrideCursor === undefined) nextHydration.set('overrides', now() + hydrationCooldownMs)
  }

  async function hydratePeople() {
    if (!enabled('people') || (nextHydration.get('people') ?? 0) > now()) return
    const rows = await db.peopleIdentity.findMany({
      where: { hidden: false, coverId: { not: null }, ...(peopleCursor !== undefined ? { id: { gt: peopleCursor } } : {}) },
      orderBy: { id: 'asc' }, take: maxBatch, select: { id: true, userId: true, coverId: true },
    })
    if (!await submit(rows.flatMap(row => row.coverId !== null ? [{ kind: 'people' as const, id: row.coverId, userId: row.userId }] : []))) return
    peopleCursor = rows.length === maxBatch ? rows.at(-1)?.id : undefined
    if (peopleCursor === undefined) nextHydration.set('people', now() + hydrationCooldownMs)
  }

  async function hydrateGallery() {
    if (!enabled('gallery') || (nextHydration.get('gallery') ?? 0) > now()) return
    const rows = await db.mediaJob.findMany({
      where: { status: 'completed', task: { in: ['image.thumbnail', 'video.thumbnail'] }, outputKey: { not: null },
        completedAt: { not: null }, ...(galleryCursor ? { OR: [
          { completedAt: { lt: galleryCursor.completedAt } },
          { completedAt: galleryCursor.completedAt, id: { lt: galleryCursor.id } },
        ] } : {}) },
      orderBy: [{ completedAt: 'desc' }, { id: 'desc' }], take: maxBatch,
      select: { id: true, fileId: true, userId: true, completedAt: true },
    })
    if (!await submit(rows.map(row => ({ kind: 'gallery', id: row.fileId, userId: row.userId })))) return
    const last = rows.at(-1)
    galleryCursor = rows.length === maxBatch && last?.completedAt ? { id: last.id, completedAt: last.completedAt } : undefined
    if (!galleryCursor) nextHydration.set('gallery', now() + hydrationCooldownMs)
  }

  async function tick() {
    if (stopped) return
    // WHY: Independent failures must not prevent other bounded tasks from progressing.
    await sweep().catch(() => undefined)
    if (!isStopped()) await discoverManual().catch(() => undefined)
    if (!isStopped() && options.settings.hydrate === true) {
      await hydratePeople().catch(() => undefined)
      if (!isStopped()) await hydrateGallery().catch(() => undefined)
      if (!isStopped()) await hydrateRemainingPeople().catch(() => undefined)
      if (!isStopped()) await hydrateOverrides().catch(() => undefined)
    }
  }
  return { tick, stop: () => { stopped = true } }
}

export function startReplicaMaintenance(options: MaintenanceOptions): () => void {
  const maintenance = createMaintenance(options)
  let stopped = false
  let timer: ReturnType<typeof setTimeout>
  async function run() {
    await maintenance.tick()
    if (!stopped) { timer = setTimeout(() => { void run() }, intervalMs); timer.unref() }
  }
  timer = setTimeout(() => { void run() }, intervalMs)
  timer.unref()
  return () => { stopped = true; clearTimeout(timer); maintenance.stop() }
}
