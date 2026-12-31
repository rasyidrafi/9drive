import { randomBytes } from 'node:crypto'
import { prisma } from '../../config/prisma.js'
import { workerGrants } from '../s3/browser-artifacts.js'
import { tokenHash } from '../workers/runtime.js'
import { byteLimit, type Cover } from './contract.js'
import type { StoredQueueEntry } from './ingress-store.js'
import { allows, type IngressAuth } from './ingress-auth.js'
import type { IngressQueue } from './ingress-queue.js'
import { targetKey, type Entry, type IngressOptions, type Lease, type Worker } from './ingress-types.js'

const maxLeases = 32
const maxScan = 32
const maxResolutions = 4
const leaseMs = 60_000
const tokenBytes = 32
type Job = { lease: string; bytes: number; digest: string; url: string; ifMatch?: string; verifiedModifiedMs?: number }
type Result = { state: 'done' | 'rotate' | 'retry' } | { state: 'leased'; job: Job }
function validReceipt(cover: Cover) {
  const receipt = cover.artifact.receipt
  return receipt.mime === 'image/webp' && Number.isSafeInteger(receipt.bytes) && receipt.bytes > 0 &&
    receipt.bytes <= byteLimit(cover.task) && /^[a-f0-9]{64}$/.test(receipt.digest)
}
export class IngressJobs {
  private readonly leases = new Map<string, Lease>()
  constructor(private readonly options: IngressOptions, private readonly queue: IngressQueue,
    private readonly auth: IngressAuth, private readonly stopped: () => boolean) {}
  stop() { this.leases.clear() }
  async sweep() {
    for (const [hash, lease] of [...this.leases]) if (lease.expires <= Date.now()) {
      this.leases.delete(hash)
      await this.queue.finish(lease.entry)
      await this.queue.retry(lease.entry)
    }
  }
  async consume(token: string, worker: Worker) {
    const hash = tokenHash(token)
    const lease = this.leases.get(hash)
    if (lease === undefined || lease.worker.id !== worker.id || lease.worker.credentialHash !== worker.credentialHash) return undefined
    this.leases.delete(hash)
    if (this.options.store !== undefined) {
      try { await this.options.store.clearLease(lease.entry.target) }
      catch { console.warn('{"event":"thumbnail_queue_persist_failed"}') }
    }
    return lease
  }
  restoreLease(stored: StoredQueueEntry) {
    if (stored.lease === undefined) return
    const entry = { target: stored.target, ready: 0, attempts: stored.attempts, bulk: stored.bulk }
    this.queue.reserve(entry)
    this.leases.set(stored.lease.hash, {
      entry,
      cover: {
        target: stored.target,
        revision: stored.lease.revision,
        task: stored.lease.task,
        artifact: { file: {} as Cover['artifact']['file'], cached: false, receipt: stored.lease.receipt },
      },
      worker: { id: stored.lease.workerId, credentialHash: stored.lease.credentialHash, userId: stored.target.userId, grants: [], processingGrants: [] },
      expires: stored.lease.expiresAt,
    })
  }
  private async makeLease({ worker, entry, cover }: { worker: Worker; entry: Entry; cover: Cover }): Promise<Result> {
    if (!await this.auth.current(worker, cover)) return { state: 'retry' }
    const artifact = { ...cover.artifact, cached: false }
    const grant = (await workerGrants(prisma, [artifact])).get(artifact)
    if (grant === undefined || !('url' in grant)) return { state: 'retry' }
    if (!await this.auth.current(worker, cover) || this.stopped()) return { state: 'retry' }
    const token = randomBytes(tokenBytes).toString('hex')
    const hash = tokenHash(token)
    const expires = Date.now() + leaseMs
    this.leases.set(hash, { entry, cover, worker, expires })
    if (this.options.store !== undefined) {
      try {
        await this.options.store.put({
          target: entry.target, bulk: entry.bulk, readyAt: entry.ready, attempts: entry.attempts,
          lease: { hash, expiresAt: expires, workerId: worker.id, credentialHash: worker.credentialHash,
            revision: cover.revision, task: cover.task,
            receipt: { key: cover.artifact.receipt.key, bytes: cover.artifact.receipt.bytes, digest: cover.artifact.receipt.digest, mime: 'image/webp' } },
        })
      } catch {
        this.leases.delete(hash)
        return { state: 'retry' }
      }
    }
    return { state: 'leased', job: { lease: token, bytes: cover.artifact.receipt.bytes, digest: cover.artifact.receipt.digest, ...grant } }
  }
  private async resolveEntry(worker: Worker, entry: Entry): Promise<Result> {
    const [cover] = await this.options.resolve([entry.target])
    if (cover === undefined || targetKey(cover.target) !== targetKey(entry.target)) return { state: 'done' }
    if (!allows(worker, cover)) return { state: 'rotate' }
    const disk = this.options.disk(cover.target.kind)
    if (disk === undefined) return { state: 'retry' }
    if (disk.has(cover)) return { state: 'done' }
    if (!validReceipt(cover) || !await disk.canFit(cover)) return { state: 'retry' }
    return await this.makeLease({ worker, entry, cover })
  }
  private async attempt(worker: Worker, entry: Entry) {
    this.queue.reserve(entry)
    let result: Result = { state: 'retry' }
    try { result = await this.resolveEntry(worker, entry); return result }
    finally {
      if (result.state === 'rotate') await this.queue.rotate(entry)
      if (result.state === 'retry') { await this.queue.finish(entry); await this.queue.retry(entry) }
      if (result.state === 'done') await this.queue.finish(entry)
    }
  }
  private async claimTier({ worker, bulk, state }: { worker: Worker; bulk: boolean;
    state: { scanned: number; resolved: number; seen: Set<string> } }): Promise<Job | null> {
    const count = Math.min(this.queue.count(bulk), maxScan - state.scanned)
    for (let index = 0; index < count; index++) {
      if (this.queue.active >= maxLeases || state.resolved >= maxResolutions) return null
      const entry = this.queue.take(bulk)
      if (entry === undefined) break
      state.scanned++
      const id = targetKey(entry.target)
      if (state.seen.has(id) || entry.target.userId !== worker.userId || entry.ready > Date.now()) {
        await this.queue.rotate(entry)
        continue
      }
      state.seen.add(id)
      state.resolved++
      const result = await this.attempt(worker, entry)
      if (result.state === 'leased') return result.job
    }
    return null
  }
  async claim(worker: Worker): Promise<Job | null> {
    const state = { scanned: 0, resolved: 0, seen: new Set<string>() }
    return await this.claimTier({ worker, bulk: false, state }) ?? await this.claimTier({ worker, bulk: true, state })
  }
}
