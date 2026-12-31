import { targetSchema, type Target } from './contract.js'
import type { ReplicaQueueStore, StoredQueueEntry } from './ingress-store.js'
import { targetKey, type Entry, type IngressOptions } from './ingress-types.js'

const maxQueue = 4096
const maxRetries = 5
const backoffMs = 30_000
export class IngressQueue {
  private readonly local = new Map<string, Entry>()
  private readonly bulk = new Map<string, Entry>()
  private readonly busy = new Set<string>()
  private readonly chains = new Map<string, Promise<void>>()
  private closed = false
  constructor(private readonly options: IngressOptions) {}
  private get size() { return this.local.size + this.bulk.size }
  stop() { this.closed = true; this.local.clear(); this.bulk.clear(); this.busy.clear() }
  private rowOf(entry: Entry): StoredQueueEntry {
    return { target: entry.target, bulk: entry.bulk, readyAt: entry.ready, attempts: entry.attempts }
  }
  private persist(target: Target, operation: (store: ReplicaQueueStore) => Promise<void>): Promise<void> {
    const store = this.options.store
    if (store === undefined) return Promise.resolve()
    const key = targetKey(target)
    const previous = this.chains.get(key) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(() => operation(store)).catch(() => {
      console.warn('{"event":"thumbnail_queue_persist_failed"}')
    })
    this.chains.set(key, next)
    void next.finally(() => { if (this.chains.get(key) === next) this.chains.delete(key) })
    return next
  }
  async flush() { await Promise.all([...this.chains.values()]) }
  private refresh(id: string, priority: 'local' | 'bulk') {
    if (this.busy.has(id)) return true
    const local = this.local.get(id)
    if (local !== undefined) return true
    const existing = this.bulk.get(id)
    if (existing === undefined) return false
    if (priority === 'local') {
      this.bulk.delete(id)
      const promoted = { ...existing, ready: 0, bulk: false }
      this.local.set(id, promoted)
      void this.persist(promoted.target, store => store.put(this.rowOf(promoted)))
    }
    return true
  }
  private makeRoom(priority: 'local' | 'bulk') {
    if (priority !== 'local' || this.size < maxQueue) return
    const oldest = this.bulk.keys().next().value
    const evicted = oldest !== undefined ? this.bulk.get(oldest) : undefined
    if (oldest !== undefined) this.bulk.delete(oldest)
    if (evicted !== undefined) void this.persist(evicted.target, store => store.remove(evicted.target))
  }
  hint = (value: Target, priority: 'local' | 'bulk' = 'local') => {
    const parsed = targetSchema.safeParse(value)
    if (!parsed.success || this.closed || !this.options.settings[parsed.data.kind].write) return
    if (this.refresh(targetKey(parsed.data), priority)) return
    this.makeRoom(priority)
    if (this.size < maxQueue) void this.place({ target: parsed.data, ready: 0, attempts: 0, bulk: priority === 'bulk' })
  }
  private placeMemory(entry: Entry) { (entry.bulk ? this.bulk : this.local).set(targetKey(entry.target), entry) }
  private place(entry: Entry): Promise<void> {
    this.placeMemory(entry)
    return this.persist(entry.target, store => store.put(this.rowOf(entry)))
  }
  restorePending(stored: StoredQueueEntry) {
    this.placeMemory({ target: stored.target, ready: stored.readyAt, attempts: stored.attempts, bulk: stored.bulk })
  }
  restoreDeferred(stored: StoredQueueEntry) {
    void this.retry({ target: stored.target, ready: stored.readyAt, attempts: stored.attempts, bulk: stored.bulk })
  }
  retry(entry: Entry): Promise<void> {
    if (this.closed || entry.attempts >= maxRetries) {
      if (entry.attempts >= maxRetries) return this.persist(entry.target, store => store.remove(entry.target))
      return Promise.resolve()
    }
    if (!this.options.settings[entry.target.kind].write) return Promise.resolve()
    if (this.size >= maxQueue) return this.persist(entry.target, store => store.remove(entry.target))
    entry.attempts++
    entry.ready = Date.now() + backoffMs
    return this.place(entry)
  }
  finish(entry: Entry): Promise<void> {
    this.busy.delete(targetKey(entry.target))
    return this.persist(entry.target, store => store.remove(entry.target))
  }
  rotate(entry: Entry): Promise<void> {
    void this.finish(entry)
    if (!this.closed && this.size < maxQueue) return this.place(entry)
    return Promise.resolve()
  }
  take(bulk: boolean) {
    const entries = bulk ? this.bulk : this.local
    const pair = entries.entries().next().value
    if (pair === undefined) return undefined
    entries.delete(pair[0])
    return pair[1]
  }
  reserve(entry: Entry) { this.busy.add(targetKey(entry.target)) }
  get active() { return this.busy.size }
  count(bulk: boolean) { return bulk ? this.bulk.size : this.local.size }
}
