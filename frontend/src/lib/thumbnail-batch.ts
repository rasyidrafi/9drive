import { apiFetch } from './api'
import { isPinnedBrowserArtifact } from './browser-artifact'
import { aborted, type ThumbnailLease } from './thumbnail-cache-leases'
import { discardObservedThumbnail, thumbnailBinding, thumbnailIndex, type ThumbnailIndex } from './thumbnail-database'
import { assertThumbnailSession, coverKey, prepareCover, type ThumbnailGrant } from './thumbnail-grant'
import { pendingThumbnail } from './thumbnail-pending'
import { invalidateThumbnailListingGrants, takeThumbnailListingGrant, thumbnailListingSequence } from './thumbnail-listing-grants'
import { canReuseSession, thumbnailReuse } from './thumbnail-policy'
import { scheduleThumbnail } from './thumbnail-queue'
import type { ThumbnailPriority, ThumbnailScheduleRequest } from './thumbnail-scheduler'
import { deviceBudget, isTransientError, observeNetworkChanges } from './thumbnail-scheduler-policy'

const batchSize = 40
const maxCoverBytes = 8_388_608
const maxBatches = 2
const maxHints = 320
const timeoutMs = 10_000
const unavailable = 404
const conflict = 409
const filePath = /^\/files\/([a-zA-Z0-9_-]{1,36})\/thumbnail$/
const versionPattern = /^[a-f0-9]{64}$|^[a-f0-9]{64}\.[a-f0-9]{64}$/
const hex = /^[a-f0-9]{64}$/
type Pending = ReturnType<typeof pendingThumbnail>
type Tile = { path: string; id: string; version?: string; binding: string; pending: Pending }
type Group = { id: string; version?: string; tiles: Tile[]; newerRevision?: string | null }
type Memory = {
  acquireFrom(path: string, options: {
    priority: ThumbnailPriority
    schedule: (request: ThumbnailScheduleRequest) => { ready: Promise<Blob>; promote(): void; cancel(): void }
  }): ThumbnailLease
  hasReady(path: string): boolean
  invalidate(id: string): void
  clear(): void
}

function fileIdentity(path: string) {
  const [pathname, query, ...extra] = path.split('?')
  if (extra.length) return
  const id = filePath.exec(pathname)?.[1]
  if (id === undefined) return
  if (!path.includes('?')) return { id }
  const version = new URLSearchParams(query).get('v')
  if (version === null || !versionPattern.test(version) || query !== `v=${version}`) return
  return { id, version }
}

function visibleFirst(tiles: Set<Tile>) {
  const groups = new Map<string, Group>()
  const prefetch = deviceBudget().prefetch
  for (const priority of ['visible', 'prefetch']) {
    if (priority === 'prefetch' && !prefetch) break
    for (const tile of tiles) {
      if (tile.pending.priority !== priority) continue
      const group = groups.get(tile.path)
      if (group) group.tiles.push(tile)
      else if (groups.size < batchSize) groups.set(tile.path, { id: tile.id, version: tile.version, tiles: [tile] })
    }
  }
  return [...groups.values()]
}

function validGrantReceipt(grant: Record<string, unknown>) {
  return typeof grant.revision === 'string' && hex.test(grant.revision) && typeof grant.digest === 'string' && hex.test(grant.digest) &&
    typeof grant.bytes === 'number' && Number.isSafeInteger(grant.bytes) && grant.bytes > 0 && grant.bytes <= maxCoverBytes
}

function validReadyGrant(grant: Record<string, unknown>) {
  if (!validGrantReceipt(grant)) return false
  if ('url' in grant) return !('local' in grant) && !('cached' in grant) && isPinnedBrowserArtifact(grant)
  if ('ifMatch' in grant) return false
  return 'local' in grant ? grant.local === true && !('cached' in grant) : grant.cached === true
}

function validGrantVersion(item: Group, version: unknown) {
  if (typeof version !== 'string' || !versionPattern.test(version)) return false
  return item.version === undefined || item.version === version || version.startsWith(`${item.version}.`)
}

function validateGrant(item: Group, value: unknown): value is ThumbnailGrant {
  if (value === null || typeof value !== 'object') return false
  const grant = value as Record<string, unknown>
  if (item.id !== grant.id) return false
  if (grant.state === 'denied') return true
  if (!validGrantVersion(item, grant.version)) return false
  return grant.state === 'resolve' || (grant.state === 'ready' && validReadyGrant(grant))
}

function isAborted(error: unknown) {
  return error instanceof DOMException && error.name === 'AbortError'
}

/* WHY: Stale generations and session changes abort live work and are retryable;
 * authorization failures are terminal for that pending tile. */
function failTiles(tiles: Tile[], error: unknown) {
  for (const tile of tiles) {
    if (isAborted(error)) tile.pending.invalidate(error)
    else tile.pending.fail(error)
  }
}

function groupAbort(tiles: Tile[]) {
  const controller = new AbortController()
  const onAbort = () => {
    if (tiles.every(tile => tile.pending.signal.aborted)) controller.abort()
  }
  for (const tile of tiles) tile.pending.signal.addEventListener('abort', onAbort)
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  return { signal: controller.signal, stop() {
    clearTimeout(timeout)
    for (const tile of tiles) tile.pending.signal.removeEventListener('abort', onAbort)
  } }
}

// WHY: Two viewport batches can overlap. A late response must never evict a
// WHY: newer cover, resurrect a denied one or start a read for an abandoned tile.
function assertCurrent(group: Group, { grant, listingSequence }: { grant: ThumbnailGrant; listingSequence: number }) {
  if (group.tiles.every(tile => tile.pending.signal.aborted)) throw aborted()
  if (thumbnailListingSequence(group.id) > listingSequence) throw aborted()
  if (group.newerRevision !== undefined &&
    (grant.state !== 'ready' || grant.revision !== group.newerRevision)) throw aborted()
}

const authorizationAttempts = 3
const authorizationRetryMs = 300

function waitForAuthorizationRetry(signal: AbortSignal, delay: number) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) { reject(aborted()); return }
    const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve() }, delay)
    function cancel() { clearTimeout(timer); reject(aborted()) }
    signal.addEventListener('abort', cancel, { once: true })
  })
}

async function requestAuthorization(items: { id: string; version?: string; known?: string }[], signal: AbortSignal) {
  for (let attempt = 0; attempt < authorizationAttempts; attempt++) {
    try {
      return await apiFetch<{ items: ThumbnailGrant[] }>('/files/batch/thumbnails', {
        method: 'POST', body: JSON.stringify({ items }), cache: 'no-store', signal,
      })
    } catch (error) {
      if (signal.aborted || !isTransientError(error) || attempt === authorizationAttempts - 1) throw error
      await waitForAuthorizationRetry(signal, authorizationRetryMs * (attempt + 1))
    }
  }
  throw new Error('Thumbnail authorization failed')
}

async function authorizeRemaining(groups: Group[], { binding, signal, memoryRevision, deliver }: {
  binding: string; signal: AbortSignal; memoryRevision: (id: string, version?: string) => string | undefined
  deliver: (group: Group, context: { grant: ThumbnailGrant; snapshot?: ThumbnailIndex; storageAttempted?: boolean; listingSequence: number }) => Promise<void>
}) {
  if (!groups.length) return
  const sequences = groups.map(group => thumbnailListingSequence(group.id))
  const needsStorage = groups.some(group => memoryRevision(group.id, group.version) === undefined)
  const snapshot = thumbnailReuse && needsStorage ? await thumbnailIndex(groups.map(group => group.id), binding) : undefined
  if (binding !== thumbnailBinding() || signal.aborted) throw aborted()
  const items = groups.map(({ id, version }) => ({ id, version, known: memoryRevision(id) ?? snapshot?.revisions.get(id) }))
  const reply = await requestAuthorization(items, signal)
  if (!Array.isArray(reply.items) || reply.items.length !== groups.length) throw new Error('Incomplete thumbnail authorization')
  await Promise.all(groups.map(async (group, index) => {
    const grant = reply.items.at(index)
    if (!grant) {
      for (const tile of group.tiles) tile.pending.fail(new Error('Missing thumbnail authorization'))
      return
    }
    await deliver(group, { grant, snapshot, storageAttempted: thumbnailReuse && needsStorage, listingSequence: sequences.at(index) ?? 0 })
  }))
}

function resolveMissing(memory: Memory, { tiles, id, version }: Group & { version: string }) {
  const path = `/files/${id}/thumbnail?v=${version}`
  for (const { pending } of tiles) {
    if (pending.signal.aborted) continue
    pending.attach(memory.acquireFrom(`/files/${id}/thumbnail`, {
      priority: pending.priority, schedule: options => scheduleThumbnail({ ...options, path }),
    }))
  }
}

export function authorizedThumbnails(memory: Memory) {
  const queue = new Set<Tile>()
  const active = new Set<Tile>()
  const authorizing = new Set<Group>()
  const hints = new Map<string, { version: string; revision: string; snapshot?: ThumbnailIndex }>()
  let running = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let observing = false

  function memoryRevision(id: string, version?: string) {
    const hint = hints.get(id)
    if (version !== undefined && hint?.version !== version) return
    const revision = hint?.revision
    return revision !== undefined && memory.hasReady(coverKey({ id, revision })) ? revision : undefined
  }

  function remember(grant: { id: string; version: string; revision: string }, snapshot?: ThumbnailIndex) {
    const previous = hints.get(grant.id)
    if (previous !== undefined && previous.revision !== grant.revision) memory.invalidate(grant.id)
    const stored = snapshot ?? (previous?.revision === grant.revision ? previous.snapshot : undefined)
    hints.delete(grant.id)
    if (hints.size >= maxHints) hints.delete(hints.keys().next().value ?? '')
    hints.set(grant.id, { version: grant.version, revision: grant.revision, snapshot: stored })
  }

  async function drop(id: string, snapshot?: ThumbnailIndex) {
    const hint = hints.get(id)
    memory.invalidate(id)
    hints.delete(id)
    const observed = snapshot?.revisions.get(id)
    if (snapshot && observed !== undefined) await discardObservedThumbnail(snapshot, { id, revision: observed })
    else if (hint?.snapshot) await discardObservedThumbnail(hint.snapshot, { id, revision: hint.revision })
  }

  function supersedeOlder(group: Group, grant: ThumbnailGrant) {
    for (const previous of authorizing) {
      if (previous === group) break
      if (previous.id === group.id) previous.newerRevision = grant.state === 'ready' ? grant.revision : null
    }
  }

  async function rejectStale(group: Group, snapshot?: ThumbnailIndex): Promise<never> {
    if (group.version !== undefined && hints.get(group.id)?.version === group.version) await drop(group.id, snapshot)
    throw Object.assign(new Error('Thumbnail changed'), { status: conflict, code: 'THUMBNAIL_VERSION_STALE' })
  }

  async function deliver(group: Group, { grant, snapshot, storageAttempted, binding, listingSequence }: {
    grant: ThumbnailGrant; snapshot?: ThumbnailIndex; storageAttempted?: boolean; binding: string; listingSequence: number
  }) {
    if (!validateGrant(group, grant)) throw new Error('Invalid thumbnail authorization')
    assertThumbnailSession(binding)
    assertCurrent(group, { grant, listingSequence })
    if (grant.state === 'denied' && grant.stale) return await rejectStale(group, snapshot)
    supersedeOlder(group, grant)
    if (grant.state === 'denied') {
      await drop(group.id, snapshot)
      throw Object.assign(new Error('Thumbnail unavailable'), { status: unavailable, code: 'THUMBNAIL_UNAVAILABLE' })
    }
    if (grant.state === 'resolve') {
      await drop(group.id, snapshot)
      assertThumbnailSession(binding)
      assertCurrent(group, { grant, listingSequence })
      resolveMissing(memory, { ...group, version: grant.version })
      return
    }
    await deliverReady(group, { grant, snapshot, storageAttempted, binding, listingSequence })
  }

  async function deliverReady(group: Group, { grant, snapshot, storageAttempted, binding, listingSequence }: {
    grant: Extract<ThumbnailGrant, { state: 'ready' }>; snapshot?: ThumbnailIndex; storageAttempted?: boolean; binding: string; listingSequence: number
  }) {
    const key = coverKey(grant)
    const memoryHit = memory.hasReady(key)
    const storage = snapshot ?? (!storageAttempted && !memoryHit && thumbnailReuse ? await thumbnailIndex([group.id], binding) : undefined)
    const schedule = await prepareCover(grant, { binding, snapshot: storage, memoryHit })
    assertCurrent(group, { grant, listingSequence })
    remember(grant, storage)
    for (const { pending } of group.tiles) {
      if (!pending.signal.aborted) pending.attach(memory.acquireFrom(key, { priority: pending.priority, schedule }))
    }
  }

  async function authorize(groups: Group[], tiles: Tile[]) {
    const binding = tiles[0].binding
    const batch = groupAbort(tiles)
    try {
      if (binding !== thumbnailBinding() || batch.signal.aborted) throw aborted()
      const fresh = canReuseSession()
      const listing = groups.map(group => {
        const grant = takeThumbnailListingGrant(group.id, group.version)
        return { group, grant: fresh ? grant : undefined, listingSequence: thumbnailListingSequence(group.id) }
      })
      const remaining = listing.filter(item => item.grant === undefined).map(item => item.group)
      const deliverOne = async (group: Group, { grant, snapshot, storageAttempted, listingSequence }: {
        grant: ThumbnailGrant; snapshot?: ThumbnailIndex; storageAttempted?: boolean; listingSequence: number
      }) => {
        await deliver(group, { grant, snapshot, storageAttempted, binding, listingSequence }).catch((error: unknown) => {
          failTiles(group.tiles, error)
        })
      }
      const network = authorizeRemaining(remaining, { binding, signal: batch.signal, memoryRevision, deliver: deliverOne })
        .catch((error: unknown) => {
          for (const group of remaining) failTiles(group.tiles, error)
        })
      const coldListed = listing.filter(({ grant }) => grant?.state === 'ready' && !memory.hasReady(coverKey(grant)))
      const listedStorage = thumbnailReuse && coldListed.length
        ? thumbnailIndex(coldListed.map(({ group }) => group.id), binding) : undefined
      await Promise.all([
        ...listing.flatMap(({ group, grant, listingSequence }) => {
          if (!grant) return []
          if (grant.state !== 'ready' || memory.hasReady(coverKey(grant)) || !listedStorage) {
            return [deliverOne(group, { grant, listingSequence })]
          }
          return [listedStorage.then(snapshot => deliverOne(group, { grant, snapshot, storageAttempted: true, listingSequence }))]
        }),
        network,
      ])
    } catch (error) {
      if (batch.signal.aborted && tiles.some(tile => !tile.pending.signal.aborted)) {
        throw Object.assign(new Error('Thumbnail authorization timed out'), { status: 408 })
      }
      throw error
    } finally { batch.stop() }
  }

  function dispatch(groups: Group[]) {
    const tiles = groups.flatMap(group => group.tiles)
    for (const tile of tiles) queue.delete(tile)
    for (const group of groups) authorizing.add(group)
    running++
    void authorize(groups, tiles).catch((error: unknown) => {
      failTiles(tiles, error)
    }).finally(() => {
      for (const group of groups) authorizing.delete(group)
      for (const tile of tiles) active.delete(tile)
      running--
      pump()
    })
  }

  function pump() {
    while (queue.size && running < maxBatches) {
      const binding = thumbnailBinding()
      for (const tile of queue) if (tile.binding !== binding) tile.pending.invalidate(aborted())
      const groups = visibleFirst(queue)
      if (!groups.length) break
      // WHY: Resident covers should not wait for slow IndexedDB reads for cold tiles.
      const resident = groups.filter(group => memoryRevision(group.id, group.version) !== undefined)
      dispatch(resident.length ? resident : groups)
    }
  }

  function schedule() {
    if (timer !== undefined) return
    timer = setTimeout(() => { timer = undefined; pump() }, 0)
  }

  function acquire(path: string, priority: ThumbnailPriority): ThumbnailLease {
    const item = fileIdentity(path)
    const binding = thumbnailBinding()
    const pending = pendingThumbnail(priority)
    if (!item || binding === undefined) {
      queueMicrotask(() => pending.fail(aborted()))
      return pending.lease
    }
    const tile = { ...item, path, binding, pending }
    queue.add(tile)
    active.add(tile)
    pending.signal.addEventListener('abort', () => { queue.delete(tile); active.delete(tile) }, { once: true })
    if (!observing) { observeNetworkChanges(schedule); observing = true }
    schedule()
    return { ...pending.lease, get url() { return pending.lease.url }, promote() { pending.lease.promote(); schedule() } }
  }

  return {
    acquire,
    hasReady(path: string) {
      const item = fileIdentity(path)
      return !!item && thumbnailBinding() !== undefined && memoryRevision(item.id, item.version) !== undefined
    },
    invalidate(id: string) {
      invalidateThumbnailListingGrants(id)
      for (const tile of active) if (tile.id === id) tile.pending.invalidate(aborted())
      hints.delete(id)
      memory.invalidate(id)
    },
    clear() {
      invalidateThumbnailListingGrants()
      for (const tile of active) tile.pending.invalidate(aborted())
      hints.clear()
      memory.clear()
    },
  }
}
