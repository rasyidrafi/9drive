import { requiresRecoveryPresentation } from '../recovery/restrictions.js'
import { randomBytes } from 'node:crypto'
import { lstat, mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import type { ConnectedAccount, File, PrismaClient } from '@prisma/client'
import { sourceVersion } from '../media/version.js'
import { manualFrameKind, maxInputBytes, setting } from './queue.js'
import { renderRemoteFrame } from './remote-render.js'
import type { RemoteDispatcher } from './remote-types.js'
import type { StageSourceOptions } from './source.js'
import { guardWork } from './worker-guard.js'

type SourceFile = File & { connectedAccount: ConnectedAccount }
export type ManualFrameDependencies = {
  stageSource: (file: SourceFile, options: StageSourceOptions) => Promise<void>
  dispatch?: RemoteDispatcher
  ownsLock?: () => Promise<boolean>
}
type Claim = { fileId: string; requestId: string; source: string; timestampMs: number; token: string; attempts: number }
type FrameOutput = { thumbnail: Buffer; poster: Buffer }
type Publication = { claim: Claim; output: FrameOutput; signal: AbortSignal }

const TOKEN_BYTES = 32
const DEFAULT_ATTEMPTS = 3
const MAX_ATTEMPTS = 20
const DEFAULT_LEASE_MS = 60_000
const MIN_LEASE_MS = 20_000
const HOUR_MS = 3_600_000
const DEFAULT_RETRY_BASE_MS = 30_000
const MIN_RETRY_BASE_MS = 100
const DEFAULT_PROCESS_TIMEOUT_MS = 1_800_000
const MIN_PROCESS_TIMEOUT_MS = 100
const MAX_PROCESS_TIMEOUT_MS = 86_400_000
const MIN_HEARTBEAT_INTERVAL_MS = 1000
const HEARTBEAT_INTERVALS_PER_LEASE = 3
const EMPTY_SOURCE_BYTES = 0n
const MAX_FRAME_BYTES = 8_388_608
const token = () => randomBytes(TOKEN_BYTES).toString('hex')
const attemptsLimit = () => setting('MANUAL_FRAME_MAX_ATTEMPTS', { fallback: DEFAULT_ATTEMPTS, min: 1, max: MAX_ATTEMPTS })
const leaseMs = () => setting('MANUAL_FRAME_LEASE_MS', { fallback: DEFAULT_LEASE_MS, min: MIN_LEASE_MS, max: HOUR_MS })
const clearRequest = {
  requestId: null, requestSource: null, requestTimestampMs: null, requestX: null, requestY: null,
  requestStatus: null, claimToken: null, claimExpiresAt: null,
}

// DESIGN: Database CAS leases make recovery and multiple worker instances safe.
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
  if (row.requestId === null || row.requestId === '' || row.requestSource === null || row.requestSource === ''
      || row.requestTimestampMs === null || row.attempts >= attemptsLimit()) {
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

function isCurrentSource<T extends File>(file: T | null, claim: Claim): file is T {
  return file?.status === 'active' && file.deletedAt === null
    && manualFrameKind(file) !== undefined && sourceVersion(file) === claim.source
}

async function discardClaim(db: PrismaClient, claim: Claim) {
  await db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM files WHERE id = ${claim.fileId} FOR UPDATE`
    const file = await tx.file.findUnique({ where: { id: claim.fileId } })
    // WHY: Retry if the source changed back while we waited for the lock.
    const retry = isCurrentSource(file, claim) && !await requiresRecoveryPresentation(file, tx)
    await tx.thumbnailOverride.updateMany({ where: claimWhere(claim), data: retry
      ? { requestStatus: 'queued', availableAt: new Date(), claimToken: null, claimExpiresAt: null }
      : clearRequest })
  }, { isolationLevel: 'ReadCommitted' })
}

async function failClaim(db: PrismaClient, { claim, shutdown }: { claim: Claim; shutdown: boolean }) {
  const delay = setting('MANUAL_FRAME_RETRY_BASE_MS', { fallback: DEFAULT_RETRY_BASE_MS, min: MIN_RETRY_BASE_MS, max: HOUR_MS })
  await db.thumbnailOverride.updateMany({
    where: { ...claimWhere(claim), claimExpiresAt: { gt: new Date() } },
    data: {
      requestStatus: !shutdown && claim.attempts >= attemptsLimit() ? 'failed' : 'queued',
      attempts: shutdown ? Math.max(0, claim.attempts - 1) : claim.attempts,
      availableAt: new Date(Date.now() + (shutdown ? 0 : Math.min(delay * 2 ** (claim.attempts - 1), HOUR_MS))),
      claimToken: null, claimExpiresAt: null,
    },
  })
}

type LeaseRow = { requestId: string | null; claimToken: string | null; requestStatus: string | null; claimExpiresAt: Date | null }

function hasLiveClaim<T extends LeaseRow>(row: T | null, claim: Claim): row is T {
  return row !== null && row.requestId === claim.requestId && row.claimToken === claim.token
    && row.requestStatus === 'running' && row.claimExpiresAt !== null && row.claimExpiresAt.getTime() > Date.now()
}

function hasLivePublication<T extends LeaseRow>(row: T | null, { claim, signal }: Pick<Publication, 'claim' | 'signal'>): row is T {
  return !signal.aborted && hasLiveClaim(row, claim)
}

function isOwnedConnectedSource(file: SourceFile): boolean {
  return file.connectedAccount.status === 'connected' && file.connectedAccount.userId === file.userId
}

async function publish(db: PrismaClient, { claim, output, signal }: Publication) {
  const version = token()
  return await db.$transaction(async tx => {
    // WHY: Match API lock order, preventing source replacement and lease reclamation during publication.
    await tx.$queryRaw`SELECT id FROM files WHERE id = ${claim.fileId} FOR UPDATE`
    await tx.$queryRaw`SELECT fileId FROM thumbnail_overrides WHERE fileId = ${claim.fileId} FOR UPDATE`
    const file = await tx.file.findUnique({ where: { id: claim.fileId }, include: { connectedAccount: true } })
    const row = await tx.thumbnailOverride.findUnique({ where: { fileId: claim.fileId }, select: {
      requestId: true, requestSource: true, requestStatus: true, requestTimestampMs: true,
      requestX: true, requestY: true, claimToken: true, claimExpiresAt: true,
    } })
    if (!hasLivePublication(row, { claim, signal })) return false
    if (!isCurrentSource(file, claim) || row.requestSource !== claim.source) {
      await tx.thumbnailOverride.update({ where: { fileId: claim.fileId }, data: clearRequest })
      return false
    }
    const restricted = await requiresRecoveryPresentation(file, tx)
    if (!hasLivePublication(row, { claim, signal })) return false
    if (restricted) {
      await tx.thumbnailOverride.update({ where: { fileId: claim.fileId }, data: clearRequest })
      return false
    }
    if (!isOwnedConnectedSource(file)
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
  }, { isolationLevel: 'ReadCommitted' })
}

function startLeaseHeartbeat(db: PrismaClient, { claim, abort }: { claim: Claim; abort: AbortController }) {
  let renewing = false
  return setInterval(() => {
    if (renewing || abort.signal.aborted) return
    renewing = true
    const now = new Date()
    void db.thumbnailOverride.updateMany({
      where: { ...claimWhere(claim), claimExpiresAt: { gt: now } },
      data: { claimExpiresAt: new Date(now.getTime() + leaseMs()) },
    }).then(result => { if (!result.count) abort.abort(new Error('lease lost')) })
      .catch(() => abort.abort(new Error('lease renewal failed')))
      .finally(() => { renewing = false })
  }, Math.max(MIN_HEARTBEAT_INTERVAL_MS, Math.floor(leaseMs() / HEARTBEAT_INTERVALS_PER_LEASE)))
}

function startClaimRun(db: PrismaClient, { claim, shutdown }: { claim: Claim; shutdown: AbortSignal }) {
  const abort = new AbortController()
  const onShutdown = () => abort.abort(new Error('shutdown'))
  shutdown.addEventListener('abort', onShutdown, { once: true })
  if (shutdown.aborted) onShutdown()
  const deadline = setTimeout(() => abort.abort(new Error('deadline')),
    setting('MANUAL_FRAME_TIMEOUT_MS', { fallback: DEFAULT_PROCESS_TIMEOUT_MS, min: MIN_PROCESS_TIMEOUT_MS, max: MAX_PROCESS_TIMEOUT_MS }))
  const heartbeat = startLeaseHeartbeat(db, { claim, abort })
  let unsettled = false
  const guard = { signal: abort.signal, refGraceTimer: false, markUnsettled: (value: boolean) => { unsettled = value } }
  return {
    signal: abort.signal,
    guarded: <T>(work: Promise<T>) => guardWork(work, guard),
    isUnsettled: () => unsettled,
    stop: () => {
      clearTimeout(deadline)
      clearInterval(heartbeat)
      shutdown.removeEventListener('abort', onShutdown)
    },
  }
}

type ClaimRun = ReturnType<typeof startClaimRun>
type FrameAttempt = { claim: Claim; deps: ManualFrameDependencies; run: ClaimRun; db: PrismaClient }

function isStageableSource(file: SourceFile): boolean {
  const kind = manualFrameKind(file)
  return isOwnedConnectedSource(file) && file.connectedAccount.id === file.connectedAccountId
    && file.sizeBytes > EMPTY_SOURCE_BYTES && kind !== undefined
    && file.sizeBytes <= BigInt(maxInputBytes(kind === 'video' ? 'video' : 'image'))
}

async function loadClaimSource(db: PrismaClient, { claim, run }: FrameAttempt): Promise<SourceFile | undefined> {
  const file = await run.guarded(db.file.findUnique({ where: { id: claim.fileId }, include: { connectedAccount: true } }))
  if (!isCurrentSource(file, claim) || await run.guarded(requiresRecoveryPresentation(file))) {
    await discardClaim(db, claim)
    return undefined
  }
  if (!isStageableSource(file)) throw new Error('source unavailable')
  return file
}

// WHY: Leave MEDIUMBLOB headroom and retain previous active bytes if the output is invalid.
function isBoundedFrame(value: unknown): value is Buffer {
  return Buffer.isBuffer(value) && value.length > 0 && value.length <= MAX_FRAME_BYTES
}

async function renderRemoteClaim(
  attempt: FrameAttempt,
  { file, input, scratch }: { file: SourceFile; input: string; scratch: string },
): Promise<FrameOutput> {
  const { claim, deps, run } = attempt
  const dispatch = deps.dispatch
  if (dispatch === undefined) throw new Error('Processing dispatcher unavailable')
  return await renderRemoteFrame({
    dispatch,
    userId: file.userId,
    task: 'video.frame',
    input,
    ...(file.provider === 's3' && { sourceRef: { id: file.id, version: sourceVersion(file), size: Number(file.sizeBytes) } }),
    scratch,
    outputDir: scratch,
    params: {
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes.toString(),
      timestampMs: claim.timestampMs,
      sourceId: file.id,
      sourceVersion: sourceVersion(file),
    },
    signal: run.signal,
    maxBytes: MAX_FRAME_BYTES,
    priority: 3,
    check: async () => {
      if (run.signal.aborted) return false
      try {
        if (deps.ownsLock !== undefined && !await deps.ownsLock()) return false
        const current = await attempt.db.file.findUnique({ where: { id: claim.fileId }, include: { connectedAccount: true } })
        return isCurrentSource(current, claim) && isStageableSource(current) && !await requiresRecoveryPresentation(current)
      } catch {
        return false
      }
    },
  })
}

async function renderClaim(attempt: FrameAttempt, { file, scratch }: { file: SourceFile; scratch: string }): Promise<FrameOutput> {
  const { deps, run } = attempt
  const input = path.join(scratch, 'source')
  if (file.provider !== 's3') {
    await run.guarded(deps.stageSource(file, { destination: input, signal: run.signal }))
    const staged = await lstat(input)
    if (!staged.isFile() || BigInt(staged.size) !== file.sizeBytes) throw new Error('invalid staged source')
  }
  const current = await run.guarded(attempt.db.file.findUnique({ where: { id: attempt.claim.fileId }, include: { connectedAccount: true } }))
  if (!isCurrentSource(current, attempt.claim) || !isStageableSource(current) || await requiresRecoveryPresentation(current)) throw new Error('source unavailable')
  const result = await run.guarded(renderRemoteClaim(attempt, { file, input, scratch }))
  if (!isBoundedFrame(result.thumbnail) || !isBoundedFrame(result.poster)) throw new Error('invalid frame output')
  return result
}

// DESIGN: False means cancelled work did not stop; exit the worker.
type ProcessManualFrameOptions = {
  db: PrismaClient
  claim: Claim
  deps: ManualFrameDependencies
  shutdown: AbortSignal
}

export async function processManualFrame(root: string, { db, claim, deps, shutdown }: ProcessManualFrameOptions): Promise<boolean> {
  const run = startClaimRun(db, { claim, shutdown })
  const attempt = { claim, deps, run, db }
  let scratch: string | undefined
  try {
    const file = await loadClaimSource(db, attempt)
    if (file === undefined) return true
    if (deps.ownsLock && !await deps.ownsLock()) throw new Error('worker lock lost')
    scratch = await mkdtemp(path.join(root, 'scratch', `video-${claim.requestId}-manual-`))
    const output = await renderClaim(attempt, { file, scratch })
    if (run.signal.aborted || (deps.ownsLock && !await deps.ownsLock())) throw new Error('worker stopped')
    await publish(db, { claim, output, signal: run.signal })
  } catch {
    await failClaim(db, { claim, shutdown: shutdown.aborted }).catch(() => undefined)
  } finally {
    run.stop()
    if (scratch !== undefined && !run.isUnsettled()) await rm(scratch, { recursive: true, force: true }).catch(() => undefined)
  }
  return !run.isUnsettled()
}
