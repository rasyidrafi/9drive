import { targetSchema, type Target } from './contract.js'
import { targetKey, type Entry, type IngressOptions } from './ingress-types.js'

const maxQueue = 4096
const maxRetries = 5
const backoffMs = 30_000
export class IngressQueue {
  private readonly local = new Map<string, Entry>()
  private readonly bulk = new Map<string, Entry>()
  private readonly busy = new Set<string>()
  private closed = false
  constructor(private readonly options: IngressOptions) {}
  private get size() { return this.local.size + this.bulk.size }
  stop() { this.closed = true; this.local.clear(); this.bulk.clear(); this.busy.clear() }
  private refresh(id: string, priority: 'local' | 'bulk') {
    if (this.busy.has(id)) return true
    const local = this.local.get(id)
    if (local !== undefined) return true
    const existing = this.bulk.get(id)
    if (existing === undefined) return false
    if (priority === 'local') {
      this.bulk.delete(id)
      this.local.set(id, { ...existing, ready: 0, bulk: false })
    }
    return true
  }
  private makeRoom(priority: 'local' | 'bulk') {
    if (priority !== 'local' || this.size < maxQueue) return
    const oldest = this.bulk.keys().next().value
    if (oldest !== undefined) this.bulk.delete(oldest)
  }
  hint = (value: Target, priority: 'local' | 'bulk' = 'local') => {
    const parsed = targetSchema.safeParse(value)
    if (!parsed.success || this.closed || !this.options.settings[parsed.data.kind].write) return
    if (this.refresh(targetKey(parsed.data), priority)) return
    this.makeRoom(priority)
    if (this.size < maxQueue) this.place({ target: parsed.data, ready: 0, attempts: 0, bulk: priority === 'bulk' })
  }
  private place(entry: Entry) { (entry.bulk ? this.bulk : this.local).set(targetKey(entry.target), entry) }
  retry(entry: Entry) {
    if (this.closed || entry.attempts >= maxRetries || this.size >= maxQueue) return
    if (!this.options.settings[entry.target.kind].write) return
    entry.attempts++
    entry.ready = Date.now() + backoffMs
    this.place(entry)
  }
  finish(entry: Entry) { this.busy.delete(targetKey(entry.target)) }
  rotate(entry: Entry) { this.finish(entry); if (!this.closed && this.size < maxQueue) this.place(entry) }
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
