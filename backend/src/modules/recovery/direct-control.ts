import { DirectStorageUnsupported } from '../s3/direct-requirements.js'
import { directProfiles } from './direct-profiles.js'
import { parseCompletion, invalidResult } from './direct-result.js'
import { randomBytes } from 'node:crypto'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { createDirectTransfer } from './direct-s3.js'
import { claimRecoveryJob, finishRecoveryJob, heartbeatRecoveryJob, RECOVERY_MAX_BYTES, type RecoveryClaim } from './job.js'
import { authorizeRecoveryPublication, type PinnedRecoveryWorker } from './remote-auth.js'

const publicationErrors = new Set(['ARTIFACT_STALE', 'ARTIFACT_MISMATCH', 'ARTIFACT_UNVERIFIED', 'DIRECT_STORAGE_UNSUPPORTED', 'LEASE_STALE'])
const leaseMs = 60_000
const retryMs = 60_000
const leaseTokenBytes = 32
const policy = { profiles: new Set<string>(directProfiles), partialGif: true }
type Transfer = Awaited<ReturnType<typeof createDirectTransfer>>
type Active = { claim: RecoveryClaim; lease: string; controller: AbortController; transfer?: Transfer; expires: number; timer?: ReturnType<typeof setTimeout> }

function stale(): never { throw new HttpError(HTTP.CONFLICT, 'LEASE_STALE', 'Lease is no longer valid.') }
export class DirectControl {
  private activeClaim?: Active
  private busy = false
  private closed = false

  constructor(private readonly pinned: PinnedRecoveryWorker) {}

  private readonly authorize = (tx: Parameters<typeof authorizeRecoveryPublication>[0], ownerId: string) =>
    authorizeRecoveryPublication(tx, { pinned: this.pinned, ownerId })

  private active(lease: string): Active {
    const active = this.activeClaim
    if (this.closed || active === undefined || active.lease !== lease || Date.now() >= active.expires || active.controller.signal.aborted) return stale()
    return active
  }

  private expire(active: Active) {
    if (this.activeClaim !== active) return
    this.activeClaim = undefined
    if (active.timer !== undefined) clearTimeout(active.timer)
    active.controller.abort()
    if (active.transfer !== undefined) void active.transfer.abort().catch(() => undefined)
  }

  private extend(active: Active, expires: number) {
    if (active.timer !== undefined) clearTimeout(active.timer)
    active.expires = expires
    active.timer = setTimeout(() => this.expire(active), Math.max(0, expires - Date.now()))
    active.timer.unref()
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.busy) throw new HttpError(HTTP.CONFLICT, 'WORKSPACE_BUSY', 'Workspace is busy.')
    this.busy = true
    try { return await fn() } finally { this.busy = false }
  }

  async claim(maxInputBytes: number): Promise<object | null> {
    return await this.exclusive(async () => {
      if (this.closed) return stale()
      if (!Number.isSafeInteger(maxInputBytes) || maxInputBytes < 1 || BigInt(maxInputBytes) > RECOVERY_MAX_BYTES) throw new RangeError('Invalid recovery input capacity')
      if (this.activeClaim !== undefined) return null
      const claim = await claimRecoveryJob(leaseMs, { policy, ownerId: this.pinned.ownerId, authorize: this.authorize, s3Only: true, maxInputBytes: BigInt(maxInputBytes) })
      if (claim === null) return null
      return await this.prepareClaim(claim)
    })
  }

  private async prepareClaim(claim: RecoveryClaim) {
    const active: Active = { claim, lease: randomBytes(leaseTokenBytes).toString('hex'),
      controller: new AbortController(), expires: claim.job.leaseExpiresAt?.getTime() ?? 0 }
    this.activeClaim = active
    this.extend(active, active.expires)
    try {
      this.active(active.lease)
      const digest = claim.job.sourceSha256
      if (digest === null || !/^[a-f0-9]{64}$/i.test(digest)) throw new Error('Invalid source digest')
      active.transfer = await createDirectTransfer(claim, active.controller.signal)
      await this.refresh(active)
      return { lease: active.lease, inputBytes: Number(claim.job.sourceBytes), inputDigest: digest,
        mimeType: claim.file.mimeType, input: active.transfer.input }
    } catch (error) {
      const transfer = active.transfer
      active.transfer = undefined
      this.expire(active)
      if (transfer !== undefined) await transfer.abort().catch(() => undefined)
      if (error instanceof DirectStorageUnsupported) {
        await finishRecoveryJob(claim, { kind: 'terminal', outcome: 'UNAVAILABLE', reasonCode: error.code, authorize: this.authorize })
        return null
      }
      await finishRecoveryJob(claim, { kind: 'retry', reasonCode: 'RECOVERY_WORK_UNAVAILABLE', delayMs: retryMs, authorize: this.authorize })
      throw error
    }
  }

  private async refresh(active: Active) {
    this.active(active.lease)
    const expires = Date.now() + leaseMs
    if (!await heartbeatRecoveryJob(active.claim, { leaseMs, authorize: this.authorize })) {
      this.expire(active)
      return stale()
    }
    this.active(active.lease)
    this.extend(active, expires)
  }

  async renew(lease: string): Promise<void> {
    await this.exclusive(() => this.refresh(this.active(lease)))
  }

  async part(lease: string, options: Parameters<Transfer['part']>[0]) {
    return await this.exclusive(async () => {
      const active = this.active(lease)
      if (active.transfer === undefined) return stale()
      const result = await active.transfer.part(options)
      await this.refresh(active)
      return result
    })
  }

  async fail(lease: string, capacity: boolean): Promise<void> {
    await this.exclusive(async () => {
      const active = this.active(lease)
      if (typeof capacity !== 'boolean') return invalidResult()
      this.expire(active)
      const finished = await finishRecoveryJob(active.claim, { kind: capacity ? 'capacity' : 'retry', reasonCode: capacity ? 'REMOTE_CAPACITY' : 'RECOVERY_WORK_UNAVAILABLE', delayMs: retryMs, authorize: this.authorize })
      if (!finished) return stale()
    })
  }

  private async retryPublication(active: Active, { stage, error }: { stage: string; error: unknown }) {
    const code = error instanceof HttpError && publicationErrors.has(error.code) ? error.code : 'RECOVERY_WORK_UNAVAILABLE'
    console.warn('[recovery] Completion failed', stage, code)
    this.expire(active)
    await finishRecoveryJob(active.claim, { kind: 'retry', reasonCode: 'RECOVERY_WORK_UNAVAILABLE', delayMs: retryMs, authorize: this.authorize })
    throw error
  }

  async complete(lease: string, metadata: unknown) {
    return await this.exclusive(async () => {
      const active = this.active(lease)
      const transfer = active.transfer
      if (transfer === undefined) return stale()
      const result = parseCompletion(metadata, active.claim.job.sourceBytes)
      let stage = 'artifact'
      try {
        const artifact = !('proof' in result) ? undefined
          : await transfer.finish({ ...result.proof, mime: result.outputMime }, new Date(active.expires))
        stage = 'source'
        await transfer.recheck()
        this.active(lease)
        if (artifact?.ticket) {
          await this.refresh(active)
          return artifact.ticket
        }
        stage = 'publication'
        const finished = await finishRecoveryJob(active.claim, { ...result, artifactKey: artifact?.artifactKey, kind: 'terminal', authorize: this.authorize })
        if (!finished) return stale()
        this.expire(active)
        return undefined
      } catch (error) {
        return await this.retryPublication(active, { stage, error })
      }
    })
  }

  async close(): Promise<void> {
    this.closed = true
    const active = this.activeClaim
    if (active !== undefined) {
      this.expire(active)
      await finishRecoveryJob(active.claim, { kind: 'retry', reasonCode: 'RECOVERY_WORK_UNAVAILABLE', delayMs: retryMs, authorize: this.authorize })
    }
  }
}
