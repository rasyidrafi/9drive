import { aborted, settleSubscriber, type Subscriber } from './thumbnail-cache-leases'
import { createObjectResource, decodedReservationBytes, fitsProfile, isReservableBytes, type CacheResource } from './thumbnail-cache-resource.ts'
import { type Dimensions, webpDimensions } from './thumbnail-webp'

export type { CacheResource }

export type Counts = {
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

function emptyCounts(): Counts {
  return {
    acquisitions: 0, memoryHits: 0, inflightJoins: 0, requestsStarted: 0,
    fetchesCompleted: 0, fetchedBytes: 0, decodesStarted: 0, decodesCompleted: 0,
    decodeFailures: 0, failures: 0, cancellations: 0, evictions: 0,
    admissionBypasses: 0, sessionBypasses: 0, invalidatedEntries: 0,
    supersededEntries: 0, clears: 0,
  }
}

export type EntryIdentity = { fileId: string; version: string | null }

export type ScheduledJob = { ready: Promise<Blob>; cancel(): void; promote(): void }

export type Entry = {
  path: string; identity: EntryIdentity | null
  state: 'fetching' | 'decoding' | 'ready' | 'disposed'; priority: 'visible' | 'prefetch'
  job: ScheduledJob | null; subscribers: Set<Subscriber>
  resource: CacheResource | null; image: HTMLImageElement | null
  sessionId?: string | null
}

type StoreOptions = {
  maxBytes: number
  maxEntries: number
  profileEdge: number
  reuse: boolean
  createImage: () => HTMLImageElement
  createUrl?: (blob: Blob) => string; revokeUrl?: (url: string) => void
}

function isDisposed(entry: Entry): boolean { return entry.state === 'disposed' }

export class ThumbnailCacheLifecycle {
  readonly entries = new Set<Entry>()
  /* WHY: Only versioned files share work; active entries stay even if they cannot be admitted to the resident LRU. */
  readonly shared = new Map<string, Entry>()
  /* WHY: Process-local aggregate counters only: no paths, IDs, tokens or media data. requestsStarted counts scheduled jobs (not scheduler HTTP retries), and decodesStarted counts cache preloads, not decodes by displayed images. */
  counts: Counts = emptyCounts()
  /* WHY: Insertion order keeps the LRU oldest-first, including pinned and decoding entries. */
  private readonly resident = new Map<Entry, number>()
  private residentBytes = 0
  private readonly options: StoreOptions

  constructor(options: StoreOptions) {
    this.options = options
  }

  touch(entry: Entry): void {
    const charge = this.resident.get(entry)
    if (charge === undefined) return
    this.resident.delete(entry)
    this.resident.set(entry, charge)
  }

  isResident(entry: Entry): boolean { return this.resident.has(entry) }

  dropResident(entry: Entry): void {
    const charge = this.resident.get(entry)
    if (charge !== undefined) {
      this.resident.delete(entry)
      this.residentBytes -= charge
    }
    if (entry.image !== null) {
      /* WHY: Drop our decoded-image handle as well as the object URL on eviction. */
      entry.image.removeAttribute('src')
      entry.image = null
    }
  }

  dispose(entry: Entry, error: unknown = aborted()): void {
    if (isDisposed(entry)) return
    const fetching = entry.state === 'fetching'
    entry.state = 'disposed'
    this.entries.delete(entry)
    if (this.shared.get(entry.path) === entry) this.shared.delete(entry.path)
    if (fetching && entry.job !== null) {
      this.counts.cancellations++
      try { entry.job.cancel() } catch { /* WHY: A scheduler must not prevent cleanup. */ }
    }
    this.dropResident(entry)
    const resource = entry.resource
    entry.resource = null
    resource?.revoke()
    for (const subscriber of entry.subscribers) {
      settleSubscriber(subscriber, { error })
      subscriber.invalidate()
    }
    entry.subscribers.clear()
  }

  private oldestUnpinned(): Entry | undefined {
    for (const entry of this.resident.keys()) {
      if (!entry.subscribers.size) return entry
    }
    return undefined
  }

  private evictFor(bytes: number): boolean {
    if (!isReservableBytes(bytes, this.options)) return false
    while (this.resident.size >= this.options.maxEntries || this.residentBytes + bytes > this.options.maxBytes) {
      const victim = this.oldestUnpinned()
      if (victim === undefined) return false
      this.counts.evictions++
      this.dispose(victim)
    }
    return true
  }

  fail(entry: Entry, error: unknown): void {
    if (isDisposed(entry)) return
    this.counts.failures++
    /* WHY: The scheduler is already settled; don't count failure as cancellation. */
    if (entry.state === 'fetching') entry.job = null
    this.dispose(entry, error)
  }

  private finish(entry: Entry): void {
    if (isDisposed(entry)) return
    const resource = entry.resource
    if (resource === null) {
      this.fail(entry, new Error('Thumbnail URL is unavailable'))
      return
    }
    /* WHY: Non-versioned joined entries share only while fetching, never as warm URLs. */
    if (entry.identity?.version == null && this.shared.get(entry.path) === entry) {
      this.shared.delete(entry.path)
    }
    entry.state = 'ready'
    this.touch(entry)
    for (const subscriber of entry.subscribers) settleSubscriber(subscriber, resource)
  }

  async receive(entry: Entry, blob: Blob): Promise<void> {
    if (isDisposed(entry)) return
    this.recordFetch(entry, blob)
    try {
      const resource = this.attachResource(entry, blob)
      if (resource === null) return
      /* WHY: Non-file/face and unversioned requests are one-shot; when every slot is pinned, return a transient URL instead of exceeding budget. */
      const cacheable = this.options.reuse && entry.identity?.version != null
      if (!cacheable) {
        this.finish(entry)
        return
      }
      const dimensions = await webpDimensions(blob).catch(() => null)
      if (isDisposed(entry)) return
      if (!fitsProfile(dimensions, this.options.profileEdge) ||
          !this.reserveDecode(entry, decodedReservationBytes(blob, dimensions))) {
        this.counts.admissionBypasses++
        this.finish(entry)
        return
      }
      await this.decode(entry, { url: resource.url, dimensions })
    } catch (error) {
      this.fail(entry, error)
    }
  }

  private recordFetch(entry: Entry, blob: Blob): void {
    this.counts.fetchesCompleted++
    this.counts.fetchedBytes += blob.size
    entry.job = null
  }

  private attachResource(entry: Entry, blob: Blob): CacheResource | null {
    const resource = createObjectResource(blob, this.options)
    if (isDisposed(entry)) {
      resource.revoke()
      return null
    }
    entry.resource = resource
    return resource
  }

  private reserveDecode(entry: Entry, bytes: number): boolean {
    if (!this.evictFor(bytes) || isDisposed(entry)) return false
    this.resident.set(entry, bytes)
    this.residentBytes += bytes
    entry.state = 'decoding'
    return true
  }

  private async decode(entry: Entry, { url, dimensions }: { url: string; dimensions: Dimensions }): Promise<void> {
    const image = this.options.createImage()
    if (isDisposed(entry)) return
    entry.image = image
    image.src = url
    this.counts.decodesStarted++
    try {
      await image.decode()
      if (isDisposed(entry)) return
      if (image.naturalWidth !== dimensions.width || image.naturalHeight !== dimensions.height) {
        throw new Error('Invalid thumbnail dimensions')
      }
      this.counts.decodesCompleted++
    } catch (error) {
      if (!isDisposed(entry)) this.counts.decodeFailures++
      throw error
    }
    this.finish(entry)
  }

  discardOlderRevisions(identity: EntryIdentity): void {
    for (const other of this.entries) {
      if (other.identity?.fileId === identity.fileId && other.identity.version !== identity.version) {
        this.counts.supersededEntries++
        this.dispose(other)
      }
    }
  }

  clear(): void {
    this.counts.clears++
    for (const entry of this.entries) this.dispose(entry)
  }

  invalidate(fileId: string): void {
    for (const entry of this.entries) {
      if (entry.identity?.fileId === fileId) {
        this.counts.invalidatedEntries++
        this.dispose(entry)
      }
    }
  }

  stats() {
    let activeEntries = 0
    let activeReferences = 0
    for (const entry of this.entries) {
      if (entry.subscribers.size > 0) activeEntries++
      activeReferences += entry.subscribers.size
    }
    return {
      ...this.counts, residentEntries: this.resident.size, residentBytes: this.residentBytes,
      activeEntries, activeReferences,
    }
  }

  resetStats(): void {
    this.counts = emptyCounts()
  }
}
