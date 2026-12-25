import { canReuseSession, thumbnailReuse } from './thumbnail-policy'
import { scheduleThumbnail } from './thumbnail-queue'

type Priority = 'visible' | 'prefetch'
type ScheduledThumbnail = ReturnType<typeof scheduleThumbnail>

export type ThumbnailLease = {
  readonly ready: Promise<string>
  readonly url: string | null
  // Resolves if reset, invalidation, replacement or failure disposes a live
  // lease. Consumers should clear already-painted pixels as well as the URL.
  readonly invalidated: Promise<void>
  release(): void
  promote(): void
}

// Profile 1 is validated server-side to at most 384x384. Inspect the WebP
// dimensions and reserve RGBA plus blob bytes before decoding.
const PROFILE_EDGE = 384
const MAX_RESIDENT_BYTES = 32 * 1024 * 1024
const MAX_RESIDENT_ENTRIES = 160

type CacheOptions = {
  schedule: (path: string, priority: Priority) => ScheduledThumbnail
  reuse: boolean
  canReuse: () => boolean
  // Medium images use the same lease/invalidation machinery, but never share
  // entries with thumbnails and have their own much smaller resident budget.
  endpoint?: 'thumbnail' | 'medium'
  maxBytes?: number
  maxEntries?: number
  profileEdge?: number
  createImage?: () => HTMLImageElement
  createUrl?: (blob: Blob) => string
  revokeUrl?: (url: string) => void
}

// Process-local aggregate counters only: no paths, IDs, tokens or media data.
// requestsStarted counts scheduled jobs (not the scheduler's HTTP retries),
// and decodesStarted counts cache preloads, not decodes by displayed <img>s.
type Counts = {
  acquisitions: number
  memoryHits: number
  inflightJoins: number
  requestsStarted: number
  fetchesCompleted: number
  fetchedBytes: number
  decodesStarted: number
  decodesCompleted: number
  decodeFailures: number
  failures: number
  cancellations: number
  evictions: number
  admissionBypasses: number
  sessionBypasses: number
  invalidatedEntries: number
  supersededEntries: number
  clears: number
}

export type ThumbnailCacheStats = Counts & {
  // These are estimates, not browser/GPU process memory measurements.
  // Bytes include pinned entries and pending decode reservations.
  residentEntries: number
  residentBytes: number
  activeEntries: number
  activeReferences: number
}

function emptyCounts(): Counts {
  return {
    acquisitions: 0, memoryHits: 0, inflightJoins: 0, requestsStarted: 0,
    fetchesCompleted: 0, fetchedBytes: 0, decodesStarted: 0, decodesCompleted: 0,
    decodeFailures: 0, failures: 0, cancellations: 0, evictions: 0,
    admissionBypasses: 0, sessionBypasses: 0, invalidatedEntries: 0,
    supersededEntries: 0, clears: 0,
  }
}

type Identity = { fileId: string; version: string | null }

// Only this exact, versioned file endpoint can be resident/shared. In
// particular, face paths, unversioned paths and arbitrary URLs never are.
function identity(path: string, endpoint: 'thumbnail' | 'medium'): Identity | null {
  const match = new RegExp(`^/files/([^/?#]+)/${endpoint}(?:\\?([^#]*))?$`).exec(path)
  if (!match) return null
  try {
    const fileId = decodeURIComponent(match[1])
    if (!fileId) return null
    const params = new URLSearchParams(match[2] ?? '')
    const versions = params.getAll('v')
    const version = versions.length === 1 && versions[0] && [...params.keys()].length === 1
      ? versions[0] : null
    return { fileId, version }
  } catch {
    return null
  }
}

function aborted(): DOMException {
  return new DOMException('Thumbnail acquisition cancelled', 'AbortError')
}

type Subscriber = {
  pending: boolean
  resolve: (url: string) => void
  reject: (error: unknown) => void
  invalidate: () => void
}

type Entry = {
  path: string
  identity: Identity | null
  state: 'fetching' | 'decoding' | 'ready' | 'disposed'
  priority: Priority
  job: ScheduledThumbnail | null
  subscribers: Set<Subscriber>
  url: string | null
  image: HTMLImageElement | null
  charge: number
}

function isDisposed(entry: Entry): boolean {
  return entry.state === 'disposed'
}

// Check the WebP dimensions *before* asking the browser to decode. The server
// validates these containers; unknown/unsupported headers are still usable as
// transient URLs, but must not bypass our decoded-memory reservation.
async function webpDimensions(blob: Blob): Promise<{ width: number; height: number } | null> {
  const bytes = new Uint8Array(await blob.slice(0, 30).arrayBuffer())
  if (bytes.length < 20) return null
  const text = (at: number, value: string) => [...value].every((char, i) => bytes[at + i] === char.charCodeAt(0))
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (!text(0, 'RIFF') || !text(8, 'WEBP') || view.getUint32(4, true) + 8 !== blob.size) return null
  const size = view.getUint32(16, true)
  if (size + 20 > blob.size) return null
  if (text(12, 'VP8X') && size === 10 && bytes.length >= 30) {
    return {
      width: 1 + bytes[24] + (bytes[25] << 8) + (bytes[26] << 16),
      height: 1 + bytes[27] + (bytes[28] << 8) + (bytes[29] << 16),
    }
  }
  if (text(12, 'VP8 ') && size >= 10 && bytes.length >= 30 &&
      bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
    return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff }
  }
  if (text(12, 'VP8L') && size >= 5 && bytes.length >= 25 && bytes[20] === 0x2f) {
    const bits = view.getUint32(21, true)
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  return null
}

/** A separate instance is useful for deterministic measurements and tests. */
export function createThumbnailCache(options: CacheOptions) {
  const maxBytes = Math.max(0, options.maxBytes ?? MAX_RESIDENT_BYTES)
  const maxEntries = Math.max(0, options.maxEntries ?? MAX_RESIDENT_ENTRIES)
  const profileEdge = Math.max(0, options.profileEdge ?? PROFILE_EDGE)
  const createImage = options.createImage ?? (() => new Image())
  const createUrl = options.createUrl ?? ((blob: Blob) => URL.createObjectURL(blob))
  const revokeUrl = options.revokeUrl ?? ((url: string) => URL.revokeObjectURL(url))
  const entries = new Set<Entry>()
  // Only versioned files share work. Entries can remain here while active
  // even if they could not be admitted to the resident LRU.
  const shared = new Map<string, Entry>()
  // In insertion order, oldest first. Includes pinned and decoding entries.
  const resident = new Map<Entry, true>()
  let residentBytes = 0
  let counts = emptyCounts()

  function touch(entry: Entry) {
    if (!resident.has(entry)) return
    resident.delete(entry)
    resident.set(entry, true)
  }

  function settle(subscriber: Subscriber, url: string | null, error?: unknown) {
    if (!subscriber.pending) return
    subscriber.pending = false
    if (url !== null) subscriber.resolve(url)
    else subscriber.reject(error ?? aborted())
  }

  function dropResident(entry: Entry) {
    if (resident.delete(entry)) {
      residentBytes -= entry.charge
      entry.charge = 0
    }
    if (entry.image) {
      // Drop our decoded-image handle as well as the object URL on eviction.
      entry.image.removeAttribute('src')
      entry.image = null
    }
  }

  function dispose(entry: Entry, error: unknown = aborted()) {
    if (entry.state === 'disposed') return
    const fetching = entry.state === 'fetching'
    entry.state = 'disposed'
    entries.delete(entry)
    if (shared.get(entry.path) === entry) shared.delete(entry.path)
    if (fetching && entry.job) {
      counts.cancellations++
      // A scheduler must not be able to prevent privacy cleanup.
      try { entry.job.cancel() } catch { /* still dispose the URL and waiters */ }
    }
    dropResident(entry)
    if (entry.url !== null) {
      revokeUrl(entry.url)
      entry.url = null
    }
    for (const subscriber of entry.subscribers) {
      settle(subscriber, null, error)
      subscriber.invalidate()
    }
    entry.subscribers.clear()
  }

  function evictFor(bytes: number): boolean {
    if (!Number.isSafeInteger(bytes) || bytes > maxBytes || maxEntries < 1) return false
    while (resident.size >= maxEntries || residentBytes + bytes > maxBytes) {
      const victim = [...resident.keys()].find(entry => entry.subscribers.size === 0)
      if (!victim) return false
      counts.evictions++
      dispose(victim)
    }
    return true
  }

  function fail(entry: Entry, error: unknown) {
    if (entry.state === 'disposed') return
    counts.failures++
    // The scheduler is already settled; don't count failure as cancellation.
    if (entry.state === 'fetching') entry.job = null
    dispose(entry, error)
  }

  function finish(entry: Entry) {
    if (entry.state === 'disposed') return
    entry.state = 'ready'
    touch(entry)
    for (const subscriber of entry.subscribers) settle(subscriber, entry.url!)
  }

  async function receive(entry: Entry, blob: Blob) {
    if (entry.state === 'disposed') return
    counts.fetchesCompleted++
    counts.fetchedBytes += blob.size
    entry.job = null
    try {
      entry.url = createUrl(blob)
      // Non-file/face and unversioned requests are one-shot. When every slot
      // is pinned, return a transient URL instead of exceeding the budget.
      const cacheable = options.reuse && entry.identity?.version != null
      if (!cacheable) {
        finish(entry)
        return
      }
      const dimensions = await webpDimensions(blob).catch(() => null)
      if (isDisposed(entry)) return
      if (!dimensions || !dimensions.width || !dimensions.height ||
          dimensions.width > profileEdge || dimensions.height > profileEdge) {
        counts.admissionBypasses++
        finish(entry)
        return
      }
      const estimate = blob.size + dimensions.width * dimensions.height * 4
      if (!evictFor(estimate)) {
        counts.admissionBypasses++
        finish(entry)
        return
      }
      resident.set(entry, true)
      entry.charge = estimate
      residentBytes += estimate
      entry.state = 'decoding'
      const image = createImage()
      entry.image = image
      image.src = entry.url
      counts.decodesStarted++
      try {
        await image.decode()
      } catch (error) {
        if (!isDisposed(entry)) counts.decodeFailures++
        throw error
      }
      if (isDisposed(entry)) return
      const { naturalWidth: width, naturalHeight: height } = image
      if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 ||
          width !== dimensions.width || height !== dimensions.height) {
        counts.decodeFailures++
        throw new Error('Invalid thumbnail dimensions')
      }
      counts.decodesCompleted++
      const actual = blob.size + width * height * 4
      residentBytes -= entry.charge - actual
      entry.charge = actual
      finish(entry)
    } catch (error) {
      fail(entry, error)
    }
  }

  function promote(entry: Entry) {
    if (entry.state !== 'fetching' || entry.priority === 'visible') return
    entry.priority = 'visible'
    entry.job?.promote()
  }

  function sessionReusable(): boolean {
    try { return options.canReuse() } catch { return false }
  }

  function acquire(path: string, priority: Priority): ThumbnailLease {
    counts.acquisitions++
    const id = identity(path, options.endpoint ?? 'thumbnail')
    if (id?.version) {
      // A newly observed revision invalidates older resident and in-flight
      // work for this file; late completions cannot repopulate the cache.
      for (const other of entries) {
        if (other.identity?.fileId === id.fileId && other.identity.version !== id.version) {
          counts.supersededEntries++
          dispose(other)
        }
      }
    }
    let entry = id?.version ? shared.get(path) : undefined
    if (entry?.state === 'ready' && (!options.reuse || !sessionReusable())) {
      // Never hand a warm URL to a newly mounted tile with an expired or
      // uncertain session. Preserve existing leases but force a fresh request.
      if (options.reuse) counts.sessionBypasses++
      shared.delete(path)
      dropResident(entry)
      if (!entry.subscribers.size) dispose(entry)
      entry = undefined
    }
    let start = false
    if (entry) {
      if (entry.state === 'ready') counts.memoryHits++
      else counts.inflightJoins++
      touch(entry)
      if (priority === 'visible') promote(entry)
    } else {
      entry = {
        path, identity: id, state: 'fetching', priority, job: null,
        subscribers: new Set(), url: null, image: null, charge: 0,
      }
      entries.add(entry)
      if (id?.version) shared.set(path, entry)
      start = true
    }
    const target = entry
    let subscriber!: Subscriber
    let invalidate!: () => void
    const invalidated = new Promise<void>(resolve => { invalidate = resolve })
    const ready = new Promise<string>((resolve, reject) => {
      subscriber = { pending: true, resolve, reject, invalidate }
    })
    // A lease may be released without observing ready; do not emit an unhandled
    // rejection. Callers still receive the original rejecting promise.
    void ready.catch(() => {})
    target.subscribers.add(subscriber)
    if (target.state === 'ready') {
      // Keep release/clear effective until the result is actually delivered.
      queueMicrotask(() => {
        if (target.state === 'ready' && target.subscribers.has(subscriber)) settle(subscriber, target.url!)
      })
    }
    if (start) {
      try {
        counts.requestsStarted++
        const job = options.schedule(path, priority)
        target.job = job
        void job.ready.then(blob => receive(target, blob), error => fail(target, error))
        if (isDisposed(target)) {
          // A synchronous scheduler/session hook may have reset us before it
          // returned its cancellation handle.
          counts.cancellations++
          try { job.cancel() } catch { /* already invalidated */ }
        } else if (priority === 'prefetch' && target.priority === 'visible') {
          job.promote()
        }
      } catch (error) {
        queueMicrotask(() => fail(target, error))
      }
    }
    let released = false
    return {
      ready,
      invalidated,
      get url() { return !released && target.state === 'ready' ? target.url : null },
      release() {
        if (released) return
        released = true
        target.subscribers.delete(subscriber)
        settle(subscriber, null)
        if (!target.subscribers.size && target.state !== 'disposed') {
          if (target.state !== 'ready' || !resident.has(target)) dispose(target)
          else touch(target)
        }
      },
      promote() { if (!released) promote(target) },
    }
  }

  function clear() {
    counts.clears++
    for (const entry of entries) dispose(entry)
  }

  function invalidate(fileId: string) {
    for (const entry of entries) {
      if (entry.identity?.fileId === fileId) {
        counts.invalidatedEntries++
        dispose(entry)
      }
    }
  }

  function stats(): ThumbnailCacheStats {
    let activeEntries = 0
    let activeReferences = 0
    for (const entry of entries) {
      if (entry.subscribers.size) activeEntries++
      activeReferences += entry.subscribers.size
    }
    return { ...counts, residentEntries: resident.size, residentBytes, activeEntries, activeReferences }
  }

  // A viewport probe must not allocate a lease or start a speculative request.
  function hasReady(path: string) {
    return options.reuse && shared.get(path)?.state === 'ready' && sessionReusable()
  }

  return { acquire, hasReady, clear, invalidate, stats, resetStats: () => { counts = emptyCounts() } }
}

const cache = createThumbnailCache({ schedule: scheduleThumbnail, reuse: thumbnailReuse, canReuse: canReuseSession })

export const acquireThumbnail = cache.acquire
export const hasReadyThumbnail = cache.hasReady
export const clearThumbnails = cache.clear
export const invalidateThumbnail = cache.invalidate
export const getThumbnailCacheStats = cache.stats
export const resetThumbnailCacheStats = cache.resetStats
