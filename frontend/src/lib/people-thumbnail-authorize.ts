import { aborted, type ThumbnailLease } from './thumbnail-cache-leases'
import { thumbnailBinding } from './thumbnail-database'
import { pendingThumbnail } from './thumbnail-pending'
import { canReuseSession } from './thumbnail-policy'
import { deviceBudget, observeNetworkChanges } from './thumbnail-scheduler-policy'
import type { ThumbnailPriority, ThumbnailScheduleRequest } from './thumbnail-scheduler'
import { faceKey, facePath, faceReceiptKey, parseFacePath, type FaceGrant, type FaceIdentity, type ReadyFaceGrant } from './people-thumbnail-contract'
import { invalidatePeopleListingGrants, peopleThumbnailSequence } from './people-thumbnail-listing'
import { assertPeopleSession, scheduleReadyFace, scheduleResolvedFace } from './people-thumbnail-read'
import { runPeopleBatch, type Group, type KnownFace, type Tile } from './people-thumbnail-run'

const maxBatch = 40
const maxConcurrent = 2
const maxHints = 400

type Memory = {
  acquireFrom(path: string, options: { priority: ThumbnailPriority; schedule: (request: ThumbnailScheduleRequest) => { ready: Promise<Blob>; promote(): void; cancel(): void } }): ThumbnailLease
  hasReady(path: string): boolean
  invalidate(id: string): void
  invalidateFaceVariant(face: FaceIdentity): void
  clear(): void
}

function current(group: Group, { binding, token }: { binding: string; token: number }) {
  assertPeopleSession(binding)
  if (group.tiles.every(tile => tile.pending.signal.aborted) || peopleThumbnailSequence(group.face) > token) throw aborted()
}

function validateCachedGrant(group: Group, { grant, binding }: { grant: ReadyFaceGrant; binding: string }) {
  if (!('cached' in grant)) return
  const hint = group.known
  if (hint?.binding !== binding || hint.revision !== grant.revision || hint.key !== faceReceiptKey(grant)) {
    throw new Error('Invalid cached People thumbnail authorization')
  }
}

export function authorizedPeopleThumbnails(memory: Memory) {
  const queue = new Set<Tile>()
  const active = new Set<Tile>()
  const latest = new Map<string, number>()
  const inflight = new Map<string, Group>()
  const revisions = new Map<string, KnownFace>()
  let serial = 0
  let running = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let observing = false

  function selectGroups() {
    const groups = new Map<string, Group>()
    for (const priority of ['visible', 'prefetch'] as const) {
      if (priority === 'prefetch' && !deviceBudget().prefetch) break
      for (const tile of queue) {
        if (tile.pending.priority !== priority) continue
        const key = faceKey(tile.face)
        const group = groups.get(key)
        if (group) group.tiles.push(tile)
        else if (groups.size < maxBatch) groups.set(key, { face: tile.face, tiles: [tile], sequence: ++serial, token: peopleThumbnailSequence(tile.face), accepting: true })
      }
    }
    return [...groups.values()]
  }

  function known(face: FaceIdentity, binding: string) {
    if (thumbnailBinding() !== binding) throw aborted()
    if (!canReuseSession()) return
    const hint = revisions.get(faceKey(face))
    return hint?.binding === binding && memory.hasReady(hint.key) ? hint : undefined
  }

  function remember(group: Group, { grant, binding }: { grant: ReadyFaceGrant; binding: string }) {
    const key = faceKey(group.face)
    const previous = revisions.get(key)
    if (previous !== undefined && previous.revision !== grant.revision) memory.invalidateFaceVariant(group.face)
    revisions.delete(key)
    if (revisions.size >= maxHints) revisions.delete(revisions.keys().next().value ?? '')
    revisions.set(key, { revision: grant.revision, key: faceReceiptKey(grant), binding })
  }

  function deliver(group: Group, { grant, binding, token }: { grant: FaceGrant; binding: string; token: number }) {
    current(group, { binding, token })
    if (latest.get(faceKey(group.face)) !== group.sequence) throw aborted()
    if (grant.state === 'denied') {
      memory.invalidate(group.face.id)
      throw Object.assign(new Error('People thumbnail unavailable'), { status: 403 })
    }
    if (grant.state === 'resolve') {
      memory.invalidateFaceVariant(group.face)
      for (const tile of group.tiles) if (!tile.pending.signal.aborted) tile.pending.attach(memory.acquireFrom(facePath(group.face), {
        priority: tile.pending.priority, schedule: options => scheduleResolvedFace(group.face, { binding, options }),
      }))
      return
    }
    const key = faceReceiptKey(grant)
    validateCachedGrant(group, { grant, binding })
    remember(group, { grant, binding })
    for (const tile of group.tiles) if (!tile.pending.signal.aborted) tile.pending.attach(memory.acquireFrom(key, {
      priority: tile.pending.priority, schedule: options => scheduleReadyFace(grant, { binding, options }),
    }))
  }

  function dispatch(groups: Group[]) {
    const tiles = groups.flatMap(group => group.tiles)
    for (const tile of tiles) queue.delete(tile)
    for (const group of groups) { latest.set(faceKey(group.face), group.sequence); inflight.set(faceKey(group.face), group) }
    running++
    void runPeopleBatch(groups, { tiles, deliver, known }).finally(() => {
      for (const group of groups) {
        const key = faceKey(group.face)
        if (latest.get(key) === group.sequence) latest.delete(key)
        if (inflight.get(key) === group) inflight.delete(key)
        for (const tile of group.tiles) active.delete(tile)
      }
      running--
      pump()
    })
  }

  function pump() {
    while (queue.size && running < maxConcurrent) {
      const binding = thumbnailBinding()
      for (const tile of queue) if (tile.binding !== binding) tile.pending.invalidate(aborted())
      const groups = selectGroups()
      if (!groups.length) break
      dispatch(groups)
    }
  }

  function schedule() {
    if (timer !== undefined) return
    timer = setTimeout(() => { timer = undefined; pump() }, 0)
  }

  function tryJoin(tile: Tile) {
    const group = inflight.get(faceKey(tile.face))
    if (!group?.accepting || group.tiles[0]?.binding !== tile.binding) return false
    if (group.token !== peopleThumbnailSequence(tile.face)) return false
    return group.onJoin?.(tile) ?? false
  }

  function acquire(path: string, priority: ThumbnailPriority): ThumbnailLease {
    const pending = pendingThumbnail(priority)
    const face = parseFacePath(path)
    const binding = thumbnailBinding()
    if (!face || binding === undefined) { queueMicrotask(() => pending.fail(aborted())); return pending.lease }
    const tile = { face, binding, pending }
    active.add(tile)
    pending.signal.addEventListener('abort', () => { queue.delete(tile); active.delete(tile) }, { once: true })
    if (!tryJoin(tile)) queue.add(tile)
    if (!observing) { observeNetworkChanges(schedule); observing = true }
    schedule()
    return { ...pending.lease, get url() { return pending.lease.url }, promote() { pending.lease.promote(); schedule() } }
  }

  function invalidate(id?: string) {
    invalidatePeopleListingGrants(id)
    for (const tile of active) if (id === undefined || tile.face.id === id) tile.pending.invalidate(aborted())
    if (id === undefined) { revisions.clear(); latest.clear(); inflight.clear(); memory.clear(); return }
    for (const key of revisions.keys()) if ((JSON.parse(key) as unknown[]).at(0) === id) revisions.delete(key)
    memory.invalidate(id)
  }

  return { acquire, hasReady(path: string) {
    const face = parseFacePath(path)
    const binding = thumbnailBinding()
    return face !== undefined && binding !== undefined && known(face, binding) !== undefined
  }, invalidate, clear: () => invalidate() }
}
