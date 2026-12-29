import { authorizedThumbnails } from './thumbnail-batch'
import { canReuseSession, thumbnailReuse } from './thumbnail-policy'
import { getSessionId } from './auth'
import { scheduleThumbnail } from './thumbnail-queue'
import type { ThumbnailScheduleRequest } from './thumbnail-scheduler'
import { aborted, promoteLeaseTarget, subscribeLease, type ThumbnailLease } from './thumbnail-cache-leases'
import { ThumbnailCacheLifecycle, type Counts, type Entry, type EntryIdentity } from './thumbnail-cache-lifecycle'

export type { ThumbnailLease }

type Priority = 'visible' | 'prefetch'
type ScheduledThumbnail = ReturnType<typeof scheduleThumbnail>

/* WHY: Profile 1 is validated server-side to at most 384x384. Inspect the WebP
 * dimensions and reserve RGBA plus blob bytes before decoding. */
const PROFILE_EDGE = 384
const BYTES_PER_MIB = 1_048_576
const MAX_RESIDENT_MIB = 64
const COMPACT_RESIDENT_MIB = 24
const LOW_MEMORY_GB = 4
const MAX_RESIDENT_BYTES = MAX_RESIDENT_MIB * BYTES_PER_MIB
const MAX_RESIDENT_ENTRIES = 320

function residentBudget() {
  const memory = typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { deviceMemory?: number }).deviceMemory
  return memory !== undefined && memory < LOW_MEMORY_GB ? COMPACT_RESIDENT_MIB * BYTES_PER_MIB : MAX_RESIDENT_BYTES
}

type CacheOptions = {
  schedule: (request: ThumbnailScheduleRequest) => ScheduledThumbnail
  reuse: boolean
  canReuse: () => boolean
  /* DESIGN: Medium images use the same lease/invalidation machinery, but never
   * share entries with thumbnails and have their own much smaller resident budget. */
  endpoint?: 'thumbnail' | 'medium' | 'face'
  maxBytes?: number
  maxEntries?: number
  profileEdge?: number
  joinInflight?: (path: string) => boolean
  sessionId?: () => string | null
  createImage?: () => HTMLImageElement
  createUrl?: (blob: Blob) => string
  revokeUrl?: (url: string) => void
}

export type ThumbnailCacheStats = Counts & {
  /* WHY: These are estimates, not browser/GPU process memory measurements.
   * Bytes include pinned entries and pending decode reservations. */
  residentEntries: number
  residentBytes: number
  activeEntries: number
  activeReferences: number
}

function currentSessionId(): string | null {
  try {
    const id = getSessionId()
    return id === '' ? null : id
  } catch {
    return null
  }
}

function faceIdentity(path: string): EntryIdentity | null {
  // WHY: Observation IDs include the result fingerprint, source revision and detection slot.
  const face = faceThumbnailVariant(path)
  if (face === null || !/^[a-f0-9]{64}$/.test(face.id)) return null
  return { fileId: face.id, version: face.ignored ? `${face.id}:ignored` : face.id }
}

function isCanonicalFaceThumbnailPath(path: string): boolean {
  const face = faceThumbnailVariant(path)
  return face !== null && !face.ignored && /^[a-f0-9]{64}$/.test(face.id)
}

function identity(path: string, endpoint: 'thumbnail' | 'medium'): EntryIdentity | null {
  const prefix = '/files/'
  if (!path.startsWith(prefix) || path.includes('#')) return null
  const queryStart = path.indexOf('?')
  const pathname = queryStart === -1 ? path : path.slice(0, queryStart)
  const idEnd = pathname.indexOf('/', prefix.length)
  if (idEnd <= prefix.length || pathname.slice(idEnd + 1) !== endpoint) return null
  try {
    const fileId = decodeURIComponent(pathname.slice(prefix.length, idEnd))
    const params = new URLSearchParams(queryStart === -1 ? undefined : path.slice(queryStart + 1))
    const version = params.size === 1 ? params.get('v') : null
    return { fileId, version: version === '' ? null : version }
  } catch {
    return null
  }
}

class ThumbnailCache {
  private readonly options: CacheOptions
  private readonly lifecycle: ThumbnailCacheLifecycle
  private readonly leaseHooks: { releaseLast: (entry: Entry) => void }

  constructor(options: CacheOptions) {
    this.options = options
    this.lifecycle = new ThumbnailCacheLifecycle({
      maxBytes: Math.max(0, options.maxBytes ?? MAX_RESIDENT_BYTES),
      maxEntries: Math.max(0, options.maxEntries ?? MAX_RESIDENT_ENTRIES),
      profileEdge: Math.max(0, options.profileEdge ?? PROFILE_EDGE),
      reuse: options.reuse,
      createImage: options.createImage ?? (() => new Image()),
      createUrl: options.createUrl,
      revokeUrl: options.revokeUrl,
    })
    this.leaseHooks = { releaseLast: entry => this.releaseEmpty(entry) }
  }

  private releaseEmpty(entry: Entry): void {
    if (entry.state !== 'ready' || !this.lifecycle.isResident(entry)) this.lifecycle.dispose(entry)
    else this.lifecycle.touch(entry)
  }

  private sessionReusable(): boolean {
    try { return this.options.canReuse() } catch { return false }
  }

  private reusableEntry(path: string): Entry | undefined {
    const entry = this.lifecycle.shared.get(path)
    if (!entry || !this.sameSession(entry)) return undefined
    if (entry.state === 'ready' && (!this.options.reuse || !this.sessionReusable())) {
      /* WHY: Never hand a warm URL to a newly mounted tile with an expired or
       * uncertain session. Preserve existing leases but force a fresh request. */
      if (this.options.reuse) this.lifecycle.counts.sessionBypasses++
      if (this.lifecycle.shared.get(path) === entry) this.lifecycle.shared.delete(path)
      this.lifecycle.dropResident(entry)
      if (entry.subscribers.size === 0) this.lifecycle.dispose(entry)
      return undefined
    }
    return this.lifecycle.shared.get(path) === entry ? entry : undefined
  }

  private currentSessionId(): string | null {
    try {
      const id = this.options.sessionId ? this.options.sessionId() : currentSessionId()
      return typeof id === 'string' && id !== '' ? id : null
    } catch {
      return null
    }
  }

  private joinableInflight(path: string, versioned: boolean): boolean {
    if (versioned) return false
    return this.options.joinInflight?.(path) ?? false
  }

  private inflightEntry(path: string): Entry | undefined {
    const sessionId = this.currentSessionId()
    if (sessionId === null) return undefined
    const entry = this.lifecycle.shared.get(path)
    if (entry?.state !== 'fetching' || entry.sessionId !== sessionId) return undefined
    return entry
  }

  private joinEntry(entry: Entry, priority: Priority): ThumbnailLease {
    if (entry.state === 'ready') this.lifecycle.counts.memoryHits++
    else this.lifecycle.counts.inflightJoins++
    this.lifecycle.touch(entry)
    if (priority === 'visible') promoteLeaseTarget(entry)
    return subscribeLease(entry, this.leaseHooks)
  }

  private createEntry(path: string, { id, priority, inflight, schedule }: {
    id: EntryIdentity | null; priority: Priority; inflight: boolean; schedule?: CacheOptions['schedule']
  }): ThumbnailLease {
    const sessionId = inflight ? this.currentSessionId() : undefined
    const target: Entry = {
      path, identity: id, state: 'fetching', priority, job: null,
      subscribers: new Set(), resource: null, image: null,
      sessionId,
    }
    this.lifecycle.entries.add(target)
    const shareInflight = inflight && typeof sessionId === 'string'
    if (id !== null && id.version !== null || shareInflight) {
      this.lifecycle.shared.set(path, target)
    }
    const lease = subscribeLease(target, this.leaseHooks)
    this.startRequest(target, schedule)
    return lease
  }

  private sameSession(entry: Entry): boolean {
    return entry.sessionId === undefined || (entry.sessionId !== null && entry.sessionId === this.currentSessionId())
  }

  private pathIdentity(path: string): EntryIdentity | null {
    if (this.options.endpoint === 'face') return this.currentSessionId() !== null && this.sessionReusable() ? faceIdentity(path) : null
    return identity(path, this.options.endpoint ?? 'thumbnail')
  }

  acquire(path: string, { priority, schedule }: { priority: Priority; schedule?: CacheOptions['schedule'] }): ThumbnailLease {
    this.lifecycle.counts.acquisitions++
    const face = this.options.endpoint === 'face'
    const id = this.pathIdentity(path)
    const versioned = id !== null && id.version !== null
    /* WHY: Face observation IDs include the revision, so no older revision
     * can exist under the same identity. */
    if (versioned && !face) this.lifecycle.discardOlderRevisions(id)
    const inflight = this.joinableInflight(path, versioned)
    const entry = versioned ? this.reusableEntry(path) : inflight ? this.inflightEntry(path) : undefined
    if (entry) return this.joinEntry(entry, priority)
    return this.createEntry(path, { id, priority, schedule, inflight: inflight || (face && versioned) || schedule !== undefined })
  }

  private receiveIfCurrentSession(target: Entry, blob: Blob): void {
    if (!this.sameSession(target)) {
      /* WHY: Session changed while fetching (e.g. cross-tab write before its storage
       * event). Never publish old-session crop bytes; new-session shared entries stay. */
      this.lifecycle.dispose(target, aborted())
      return
    }
    void this.lifecycle.receive(target, blob)
  }

  private startRequest(target: Entry, schedule = this.options.schedule): void {
    const priority = target.priority
    try {
      this.lifecycle.counts.requestsStarted++
      const readyOnly = this.options.endpoint === 'face' && isCanonicalFaceThumbnailPath(target.path)
      const job = schedule({ path: target.path, priority, readyOnly })
      void job.ready.then(
        blob => this.receiveIfCurrentSession(target, blob),
        error => this.lifecycle.fail(target, error),
      )
      if (target.state === 'disposed') {
        this.lifecycle.counts.cancellations++
        try {
          job.cancel()
        } catch {
          /* WHY: Already invalidated by a reentrant reset during startup. */
        }
      } else {
        target.job = job
        if (priority === 'prefetch' && target.priority === 'visible') job.promote()
      }
    } catch (error) {
      queueMicrotask(() => this.lifecycle.fail(target, error))
    }
  }

  clear(): void {
    this.lifecycle.clear()
  }

  invalidate(fileId: string): void {
    this.lifecycle.invalidate(fileId)
  }

  stats(): ThumbnailCacheStats {
    return this.lifecycle.stats()
  }

  /* WHY: A viewport probe must not allocate a lease or start a speculative request. */
  hasReady(path: string): boolean {
    const entry = this.lifecycle.shared.get(path)
    return this.options.reuse && entry?.state === 'ready' && this.sameSession(entry) && this.sessionReusable() &&
      this.lifecycle.shared.get(path) === entry
  }

  resetStats(): void {
    this.lifecycle.resetStats()
  }
}

/* DESIGN: A separate instance is useful for deterministic measurements and tests. */
export function createThumbnailCache(options: CacheOptions) {
  const cache = new ThumbnailCache(options)
  return {
    acquire: (path: string, priority: Priority) => cache.acquire(path, { priority }),
    acquireFrom: (path: string, options: { priority: Priority; schedule: CacheOptions['schedule'] }) => cache.acquire(path, options),
    hasReady: (path: string) => cache.hasReady(path),
    clear: () => cache.clear(),
    invalidate: (fileId: string) => cache.invalidate(fileId),
    stats: () => cache.stats(),
    resetStats: () => cache.resetStats(),
  }
}

const cache = createThumbnailCache({ schedule: scheduleThumbnail, reuse: thumbnailReuse, canReuse: canReuseSession, maxBytes: residentBudget() })

const authorized = authorizedThumbnails(cache)
export const acquireThumbnail = authorized.acquire
export function hasReadyThumbnail(path: string) {
  return isFaceThumbnailPath(path) ? peopleCache.hasReady(path) : authorized.hasReady(path)
}
export const clearThumbnails = () => authorized.clear()
export const invalidateThumbnail = (id: string) => authorized.invalidate(id)
export const getThumbnailCacheStats = cache.stats
export const resetThumbnailCacheStats = cache.resetStats

const FACE_PREFIX = import.meta.env.MODE === 'ai' ? '/system/ai/people/faces/' : ''
const THUMBNAIL_SUFFIX = '/thumbnail'

export function isFaceThumbnailPath(path: string): boolean {
  return faceThumbnailVariant(path) !== null
}

function faceThumbnailVariant(path: string): { id: string; ignored: boolean } | null {
  if (!FACE_PREFIX || path.includes('#')) return null
  const queryStart = path.indexOf('?')
  const pathname = queryStart === -1 ? path : path.slice(0, queryStart)
  const id = faceThumbnailId(pathname)
  if (id === null) return null
  const query = queryStart === -1 ? null : path.slice(queryStart + 1)
  if (!isSupportedFaceThumbnailQuery(query)) return null
  return { id, ignored: query === 'ignored=1' }
}

function faceThumbnailId(pathname: string): string | null {
  if (!pathname.startsWith(FACE_PREFIX) || !pathname.endsWith(THUMBNAIL_SUFFIX)) return null
  const id = pathname.slice(FACE_PREFIX.length, -THUMBNAIL_SUFFIX.length)
  return id !== '' && !id.includes('/') ? id : null
}

function isSupportedFaceThumbnailQuery(query: string | null): boolean {
  return query === null || query === 'ignored=1'
}

const FACE_CACHE_MIB = 16
const peopleCache = createThumbnailCache({
  schedule: scheduleThumbnail,
  endpoint: 'face',
  reuse: thumbnailReuse,
  canReuse: canReuseSession,
  joinInflight: isFaceThumbnailPath,
  profileEdge: 192,
  maxBytes: FACE_CACHE_MIB * BYTES_PER_MIB,
  maxEntries: 100,
})

export const acquirePeopleThumbnail = peopleCache.acquire
export const clearPeopleThumbnails = peopleCache.clear
