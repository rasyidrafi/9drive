import { randomBytes } from 'node:crypto'
import { lstat, mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ConnectedAccount, File, PrismaClient } from '@prisma/client'
import { sourceVersion } from '../media/version.js'
import { maxInputBytes, renditionKind, setting } from './queue.js'

type SourceFile = File & { connectedAccount: ConnectedAccount }
export type ManualFrameDependencies = {
  stageSource: (file: SourceFile, destination: string, signal: AbortSignal) => Promise<void>
  renderManualFrame: (input: string, timestampMs: number, signal: AbortSignal) => Promise<{ thumbnail: Buffer; poster: Buffer }>
  ownsLock?: () => Promise<boolean>
}
type Claim = { fileId: string; requestId: string; source: string; timestampMs: number; token: string; attempts: number }

const token = () => randomBytes(32).toString('hex')
const attemptsLimit = () => setting('MANUAL_FRAME_MAX_ATTEMPTS', 3, 1, 20)
const leaseMs = () => setting('MANUAL_FRAME_LEASE_MS', 60_000, 20_000, 60 * 60_000)
const clearRequest = {
  requestId: null, requestSource: null, requestTimestampMs: null, requestX: null, requestY: null,
  requestStatus: null, claimToken: null, claimExpiresAt: null,
}

/** Database CAS leases make recovery and multiple worker instances safe. */
export async function claimManualFrame(db: PrismaClient): Promise<Claim | undefined> {
  const now = new Date()
  const eligible = [
    { requestStatus: 'queued', availableAt: { lte: now } },
    { requestStatus: 'running', claimExpiresAt: { lte: now } },
  ]
  const row = await db.thumbnailOverride.findFirst({
    where: { OR: eligible },
    select: { fileId: true, requestId: true, requestSource: true, requestTimestampMs: true, attempts: true },
    orderBy: [{ availableAt: 'asc' }, { createdAt: 'asc' }],
  })
  if (!row) return undefined
  const where = { fileId: row.fileId, requestId: row.requestId, attempts: row.attempts, OR: eligible }
  if (!row.requestId || !row.requestSource || row.requestTimestampMs === null || row.attempts >= attemptsLimit()) {
    await db.thumbnailOverride.updateMany({ where, data: { requestStatus: 'failed', claimToken: null, claimExpiresAt: null } })
    return undefined
  }
  const claimToken = token()
  const claimed = await db.thumbnailOverride.updateMany({ where, data: {
    requestStatus: 'running', claimToken, claimExpiresAt: new Date(now.getTime() + leaseMs()), attempts: { increment: 1 },
  } })
  if (!claimed.count) return undefined
  return { fileId: row.fileId, requestId: row.requestId, source: row.requestSource,
    timestampMs: row.requestTimestampMs, token: claimToken, attempts: row.attempts + 1 }
}

function claimWhere(claim: Claim) {
  return { fileId: claim.fileId, requestId: claim.requestId, requestStatus: 'running', claimToken: claim.token }
}

async function discardClaim(db: PrismaClient, claim: Claim) {
  await db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM files WHERE id = ${claim.fileId} FOR UPDATE`
    const file = await tx.file.findUnique({ where: { id: claim.fileId } })
    const current = file && file.status === 'active' && file.deletedAt === null
      && renditionKind(file) === 'video' && sourceVersion(file) === claim.source
    // If a source changed back while we waited for the lock, retry instead of
    // discarding a request that has become current again.
    await tx.thumbnailOverride.updateMany({ where: claimWhere(claim), data: current
      ? { requestStatus: 'queued', availableAt: new Date(), claimToken: null, claimExpiresAt: null }
      : clearRequest })
  })
}

async function failClaim(db: PrismaClient, claim: Claim, shutdown: boolean) {
  const delay = setting('MANUAL_FRAME_RETRY_BASE_MS', 30_000, 100, 60 * 60_000)
  await db.thumbnailOverride.updateMany({
    where: { ...claimWhere(claim), claimExpiresAt: { gt: new Date() } },
    data: {
      requestStatus: !shutdown && claim.attempts >= attemptsLimit() ? 'failed' : 'queued',
      attempts: shutdown ? Math.max(0, claim.attempts - 1) : claim.attempts,
      availableAt: new Date(Date.now() + (shutdown ? 0 : Math.min(delay * 2 ** (claim.attempts - 1), 60 * 60_000))),
      claimToken: null, claimExpiresAt: null,
    },
  })
}

async function publish(db: PrismaClient, claim: Claim, output: { thumbnail: Buffer; poster: Buffer }, signal: AbortSignal) {
  const version = token()
  return db.$transaction(async tx => {
    // Lock in the same order as the API. Source replacement also needs the
    // file lock; acquiring the override lock prevents lease reclamation while
    // checking the token and publishing both rows atomically.
    await tx.$queryRaw`SELECT id FROM files WHERE id = ${claim.fileId} FOR UPDATE`
    await tx.$queryRaw`SELECT fileId FROM thumbnail_overrides WHERE fileId = ${claim.fileId} FOR UPDATE`
    const file = await tx.file.findUnique({ where: { id: claim.fileId }, include: { connectedAccount: true } })
    const row = await tx.thumbnailOverride.findUnique({ where: { fileId: claim.fileId }, select: {
      requestId: true, requestSource: true, requestStatus: true, requestTimestampMs: true,
      requestX: true, requestY: true, claimToken: true, claimExpiresAt: true,
    } })
    if (!row || row.requestId !== claim.requestId || row.claimToken !== claim.token || row.requestStatus !== 'running'
        || !row.claimExpiresAt || row.claimExpiresAt.getTime() <= Date.now() || signal.aborted) return false
    if (!file || file.status !== 'active' || file.deletedAt !== null || sourceVersion(file) !== claim.source
        || row.requestSource !== claim.source || renditionKind(file) !== 'video') {
      await tx.thumbnailOverride.update({ where: { fileId: claim.fileId }, data: clearRequest })
      return false
    }
    if (file.connectedAccount.status !== 'connected' || file.connectedAccount.userId !== file.userId
        || row.requestTimestampMs !== claim.timestampMs || row.requestX === null || row.requestY === null) {
      throw new Error('frame request is no longer valid')
    }
    await tx.thumbnailOverride.update({ where: { fileId: claim.fileId }, data: {
      thumbnail: Uint8Array.from(output.thumbnail), poster: Uint8Array.from(output.poster), version, timestampMs: claim.timestampMs, ...clearRequest,
    } })
    await tx.file.update({ where: { id: claim.fileId }, data: {
      thumbnailOverrideVersion: version, thumbnailOverrideSource: claim.source,
      thumbnailPositionX: row.requestX, thumbnailPositionY: row.requestY,
    } })
    return true
  })
}

/** Process one claim. False means cancelled work did not stop; exit the worker. */
export async function processManualFrame(root: string, db: PrismaClient, claim: Claim, deps: ManualFrameDependencies, shutdown: AbortSignal): Promise<boolean> {
  const abort = new AbortController()
  const onShutdown = () => abort.abort(new Error('shutdown'))
  shutdown.addEventListener('abort', onShutdown, { once: true })
  if (shutdown.aborted) onShutdown()
  const deadline = setTimeout(() => abort.abort(new Error('deadline')),
    setting('MANUAL_FRAME_TIMEOUT_MS', 30 * 60_000, 100, 24 * 60 * 60_000))
  let renewing = false
  const heartbeat = setInterval(() => {
    if (renewing || abort.signal.aborted) return
    renewing = true
    const now = new Date()
    void db.thumbnailOverride.updateMany({
      where: { ...claimWhere(claim), claimExpiresAt: { gt: now } },
      data: { claimExpiresAt: new Date(now.getTime() + leaseMs()) },
    }).then(result => { if (!result.count) abort.abort(new Error('lease lost')) })
      .catch(() => abort.abort(new Error('lease renewal failed')))
      .finally(() => { renewing = false })
  }, Math.max(1000, Math.floor(leaseMs() / 3)))
  let scratch: string | undefined
  let unsettled = false
  const guarded = async <T>(work: Promise<T>): Promise<T> => {
    let settled = false
    const observed = work.finally(() => { settled = true })
    void observed.catch(() => {})
    let onAbort: (() => void) | undefined
    try {
      return await Promise.race([observed, new Promise<never>((_, reject) => {
        onAbort = () => reject(abort.signal.reason ?? new Error('aborted'))
        if (abort.signal.aborted) onAbort()
        else abort.signal.addEventListener('abort', onAbort, { once: true })
      })])
    } catch (error) {
      if (abort.signal.aborted && !settled) {
        await Promise.race([observed.catch(() => {}), sleep(5000, undefined, { ref: false })])
        unsettled = !settled
      }
      throw error
    } finally { if (onAbort) abort.signal.removeEventListener('abort', onAbort) }
  }
  try {
    const file = await guarded(db.file.findUnique({ where: { id: claim.fileId }, include: { connectedAccount: true } }))
    if (!file || file.status !== 'active' || file.deletedAt !== null || sourceVersion(file) !== claim.source || renditionKind(file) !== 'video') {
      await discardClaim(db, claim)
      return true
    }
    if (file.connectedAccount.status !== 'connected' || file.connectedAccount.userId !== file.userId
        || file.connectedAccount.id !== file.connectedAccountId || file.sizeBytes <= 0n || file.sizeBytes > BigInt(maxInputBytes('video'))) {
      throw new Error('source unavailable')
    }
    if (deps.ownsLock && !await deps.ownsLock()) throw new Error('worker lock lost')
    scratch = await mkdtemp(path.join(root, 'scratch', `video-${claim.requestId}-manual-`))
    const input = path.join(scratch, 'source')
    await guarded(deps.stageSource(file, input, abort.signal))
    const staged = await lstat(input)
    if (!staged.isFile() || BigInt(staged.size) !== file.sizeBytes) throw new Error('invalid staged source')
    const result = await guarded(deps.renderManualFrame(input, claim.timestampMs, abort.signal))
    // Each column is a MEDIUMBLOB. Keep headroom and reject empty/oversize
    // results before the transaction, retaining the previous active bytes.
    const valid = (value: unknown): value is Buffer => Buffer.isBuffer(value) && value.length > 0 && value.length <= 8 * 1024 * 1024
    if (!valid(result?.thumbnail) || !valid(result?.poster)) throw new Error('invalid frame output')
    if (abort.signal.aborted || (deps.ownsLock && !await deps.ownsLock())) throw new Error('worker stopped')
    await publish(db, claim, result, abort.signal)
  } catch {
    await failClaim(db, claim, shutdown.aborted).catch(() => {})
  } finally {
    clearTimeout(deadline)
    clearInterval(heartbeat)
    shutdown.removeEventListener('abort', onShutdown)
    if (scratch && !unsettled) await rm(scratch, { recursive: true, force: true }).catch(() => {})
  }
  return !unsettled
}
