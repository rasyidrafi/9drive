import { verifiedGifCoverage, type RecoveryCoverage } from './coverage.js'
import type { File, MediaRecoveryJob, Prisma } from '@prisma/client'
import { createHash, randomBytes } from 'node:crypto'
import { prisma } from '../../config/prisma.js'
import { env } from '../../config/env.js'
import { sourceVersion } from '../media/version.js'
import type { workerRecoveryPolicy } from '../../config/recovery.js'

export function recoveryEnabled(): boolean {
  return env.MEDIA_RECOVERY_ENABLED
}

const GIBIBYTE = 1_073_741_824n
const MAX_SOURCE_GIB = 10n
const MIN_LEASE_MS = 1000
const MAX_LEASE_MS = 3_600_000
const CLAIM_SCAN_LIMIT = 20
const LEASE_TOKEN_BYTES = 32
export const RECOVERY_BACKFILL_PRIORITY = -10
export const RECOVERY_POLICY_VERSION = 1
export const RECOVERY_MAX_BYTES = MAX_SOURCE_GIB * GIBIBYTE
export type RecoveryClaim = { job: MediaRecoveryJob; file: File; token: string }
export type RecoveryOutcome = 'NORMAL' | 'REPAIRED' | 'PARTIAL' | 'UNAVAILABLE' | 'NOT_MEDIA'
const MAX_ATTEMPTS = 3

export function eligibleRecoverySource(file: File): boolean {
  if (file.provider !== 's3' || !/^(?:(?:image|video)\/[\w+.-]+|application\/octet-stream)(?:;|$)/i.test(file.mimeType)) return false
  return file.status === 'active' && file.deletedAt === null && file.sizeBytes > BigInt(0) && file.sizeBytes <= RECOVERY_MAX_BYTES
}

export async function enqueueRecoveryInTransaction(tx: Prisma.TransactionClient, { file, enabled, priority = 0 }: { file: File; enabled: boolean; priority?: number }): Promise<void> {
  if (!enabled || !eligibleRecoverySource(file)) return
  const version = sourceVersion(file)
  const digest = file.pendingSha256 === null && file.contentSha256 !== null && /^[a-f0-9]{64}$/i.test(file.contentSha256)
    ? file.contentSha256 : null
  await tx.mediaRecoveryJob.createMany({ skipDuplicates: true, data: [{
    userId: file.userId, fileId: file.id, sourceVersion: version,
    sourceBytes: file.sizeBytes, policyVersion: RECOVERY_POLICY_VERSION, priority,
    status: digest !== null ? 'QUEUED' : 'WAITING_SOURCE', sourceSha256: digest,
  }] })
  if (digest !== null) await tx.mediaRecoveryJob.updateMany({
    where: { userId: file.userId, fileId: file.id, sourceVersion: version,
      policyVersion: RECOVERY_POLICY_VERSION, OR: [{ status: 'WAITING_SOURCE' },
        { status: 'UNAVAILABLE', reasonCode: 'DIRECT_STORAGE_UNSUPPORTED', sourceSha256: null }] },
    data: { sourceSha256: digest, status: 'QUEUED', availableAt: new Date(), outcome: null, reasonCode: null, completedAt: null },
  })
}

// WHY: Reopen only an explicitly retried generation that could not get a signed read before the upgrade.
export async function retryRecoveryForUpgrade(tx: Prisma.TransactionClient, file: File): Promise<void> {
  if (!recoveryEnabled() || !eligibleRecoverySource(file) || file.pendingSha256 !== null ||
    !/^[a-f0-9]{64}$/.test(file.contentSha256 ?? '')) return
  await enqueueRecoveryInTransaction(tx, { file, enabled: true, priority: RECOVERY_BACKFILL_PRIORITY })
  await tx.mediaRecoveryJob.updateMany({
    where: { userId: file.userId, fileId: file.id, sourceVersion: sourceVersion(file), sourceBytes: file.sizeBytes,
      sourceSha256: file.contentSha256, policyVersion: RECOVERY_POLICY_VERSION, status: 'UNAVAILABLE',
      reasonCode: 'DIRECT_STORAGE_UNSUPPORTED', leaseToken: null, leaseExpiresAt: null, artifactKey: null, outputDigest: null },
    data: { status: 'QUEUED', availableAt: new Date(), attempt: 0, outcome: null, stage: null, reasonCode: null, completedAt: null },
  })
}

// WHY: The executor must verify committed digests and provider generation before use.
export async function sourceVerifiedInTransaction(tx: Prisma.TransactionClient, options: { file: File; enabled: boolean }): Promise<void> {
  await enqueueRecoveryInTransaction(tx, options)
}

export function recoverySourceFence(file: File): Prisma.FileWhereInput {
  return { id: file.id, userId: file.userId, status: 'active', deletedAt: null,
    provider: file.provider, connectedAccountId: file.connectedAccountId, providerFileId: file.providerFileId,
    checksum: file.checksum, sizeBytes: file.sizeBytes, mimeType: file.mimeType,
    contentSha256: file.contentSha256, pendingSha256: null, user: { status: 'active' },
    connectedAccount: { userId: file.userId, provider: file.provider, status: 'connected' } }
}

// WHY: Verification can finish while enrollment is paused; resume only existing jobs.
export async function resumeVerifiedRecoveryJobs(afterId: string | undefined, ownerId?: string): Promise<string | undefined> {
  const jobs = await prisma.mediaRecoveryJob.findMany({
    where: { status: 'WAITING_SOURCE', policyVersion: RECOVERY_POLICY_VERSION, ...(ownerId === undefined ? {} : { userId: ownerId }),
      ...(afterId === undefined ? {} : { id: { gt: afterId } }),
      file: { status: 'active', deletedAt: null, pendingSha256: null, contentSha256: { not: null },
        user: { status: 'active' }, connectedAccount: { status: 'connected' } } },
    orderBy: { id: 'asc' }, take: CLAIM_SCAN_LIMIT, include: { file: true },
  })
  for (const job of jobs) await resumeVerifiedRecoveryJob(job)
  return jobs.length === CLAIM_SCAN_LIMIT ? jobs.at(-1)?.id : undefined
}

async function resumeVerifiedRecoveryJob(job: MediaRecoveryJob & { file: File }): Promise<void> {
  const { file } = job
  const digest = file.contentSha256
  if (digest === null || !/^[a-f0-9]{64}$/i.test(digest) || job.sourceVersion !== sourceVersion(file) ||
    job.sourceBytes !== file.sizeBytes) return
  await prisma.mediaRecoveryJob.updateMany({
    where: { id: job.id, status: 'WAITING_SOURCE', sourceVersion: job.sourceVersion, sourceSha256: job.sourceSha256,
      policyVersion: job.policyVersion, userId: file.userId, file: recoverySourceFence(file) },
    data: { status: 'QUEUED', sourceSha256: digest, availableAt: new Date() },
  })
}

type RecoveryCandidate = Prisma.MediaRecoveryJobGetPayload<{ include: { file: { include: { connectedAccount: true } } } }>

function validateLeaseMs(leaseMs: number): void {
  if (!Number.isSafeInteger(leaseMs) || leaseMs < MIN_LEASE_MS || leaseMs > MAX_LEASE_MS) throw new RangeError('Invalid recovery lease')
}

function candidateIsStale(candidate: RecoveryCandidate): boolean {
  const { file } = candidate
  return candidate.userId !== file.userId || file.connectedAccount.userId !== file.userId || file.connectedAccount.provider !== file.provider ||
    !eligibleRecoverySource(file) || file.contentSha256 === null || file.contentSha256 === '' || file.pendingSha256 !== null ||
    sourceVersion(file) !== candidate.sourceVersion || candidate.sourceSha256 !== file.contentSha256
}

function staleFileFence(file: RecoveryCandidate['file']): Prisma.FileWhereInput {
  return { id: file.id, userId: file.userId, status: file.status, deletedAt: file.deletedAt,
    provider: file.provider, connectedAccountId: file.connectedAccountId, providerFileId: file.providerFileId,
    checksum: file.checksum, sizeBytes: file.sizeBytes, mimeType: file.mimeType,
    contentSha256: file.contentSha256, pendingSha256: file.pendingSha256,
    connectedAccount: { userId: file.connectedAccount.userId, provider: file.connectedAccount.provider } }
}

async function claimCandidate(candidate: RecoveryCandidate, { now, leaseMs, authorize }: { now: Date; leaseMs: number; authorize?: RecoveryPublicationFence }): Promise<RecoveryClaim | null> {
  if (candidateIsStale(candidate) || candidate.attempt >= MAX_ATTEMPTS) {
    const exhausted = candidate.attempt >= MAX_ATTEMPTS
    await prisma.$transaction(async tx => {
      if (authorize !== undefined && !await authorize(tx, candidate.userId)) return
      await tx.mediaRecoveryJob.updateMany({ where: { id: candidate.id, updatedAt: candidate.updatedAt, policyVersion: candidate.policyVersion, sourceVersion: candidate.sourceVersion, sourceSha256: candidate.sourceSha256,
      status: candidate.status, leaseToken: candidate.leaseToken, file: staleFileFence(candidate.file) },
      data: { status: exhausted ? 'UNAVAILABLE' : 'SUPERSEDED',
        reasonCode: exhausted ? 'ATTEMPTS_EXHAUSTED' : 'SOURCE_CHANGED',
        leaseToken: null, leaseExpiresAt: null, completedAt: now } })
    })
    return null
  }
  const { file } = candidate
  const token = randomBytes(LEASE_TOKEN_BYTES).toString('hex')
  const tokenHash = createHash('sha256').update(token).digest('hex')
  const update = (db: Prisma.TransactionClient) => db.mediaRecoveryJob.updateMany({ where: { id: candidate.id, updatedAt: candidate.updatedAt, policyVersion: candidate.policyVersion, sourceVersion: candidate.sourceVersion, sourceSha256: candidate.sourceSha256, detectedFormat: candidate.detectedFormat, reasonCode: candidate.reasonCode,
    status: candidate.status, leaseToken: candidate.leaseToken, file: recoverySourceFence(file) }, data: {
      status: 'LEASED', leaseToken: tokenHash, leaseExpiresAt: new Date(now.getTime() + leaseMs), attempt: { increment: 1 },
  } })
  const changed = authorize === undefined ? await update(prisma) : await prisma.$transaction(async tx => {
    if (!await authorize(tx, candidate.userId)) return { count: 0 }
    return await update(tx)
  })
  if (changed.count !== 1) return null
  const job = await prisma.mediaRecoveryJob.findFirst({ where: { id: candidate.id, leaseToken: tokenHash } })
  return job !== null ? { job, file, token } : null
}

const MIN_INPUT_BYTES = 1n

function deferredCandidates(policy: ReturnType<typeof workerRecoveryPolicy> | undefined): Prisma.MediaRecoveryJobWhereInput[] {
  if (policy === undefined) return []
  return [
    { status: 'PROFILE_DEFERRED', reasonCode: 'RECOVERY_PROFILE_DISABLED', detectedFormat: { in: [...policy.profiles] } },
    ...(policy.partialGif && policy.profiles.has('gif') ? [{ status: 'PROFILE_DEFERRED' as const, reasonCode: 'RECOVERY_PARTIAL_GIF_DISABLED', detectedFormat: 'gif' }] : []),
  ]
}

export async function claimRecoveryJob(leaseMs: number, { policy, ownerId, authorize, s3Only, maxInputBytes }: { policy?: ReturnType<typeof workerRecoveryPolicy>; ownerId?: string; authorize?: RecoveryPublicationFence; s3Only?: boolean; maxInputBytes?: bigint } = {}): Promise<RecoveryClaim | null> {
  validateLeaseMs(leaseMs)
  if (maxInputBytes !== undefined && (maxInputBytes < MIN_INPUT_BYTES || maxInputBytes > RECOVERY_MAX_BYTES)) throw new RangeError('Invalid recovery input capacity')
  const now = new Date()
  const candidates = await prisma.mediaRecoveryJob.findMany({
    where: { policyVersion: RECOVERY_POLICY_VERSION, ...(ownerId === undefined ? {} : { userId: ownerId }),
      ...(maxInputBytes === undefined ? {} : { sourceBytes: { lte: maxInputBytes } }),
      file: { ...(s3Only ? { provider: 's3' } : {}), user: { status: 'active' }, connectedAccount: { status: 'connected' } },
      OR: [{ status: { in: ['QUEUED', 'RETRY_WAIT'] }, availableAt: { lte: now } },
        { status: 'LEASED', leaseExpiresAt: { lte: now } },
        ...deferredCandidates(policy)] },
    orderBy: [{ priority: 'desc' }, { availableAt: 'asc' }, { id: 'asc' }], take: CLAIM_SCAN_LIMIT, include: { file: { include: { connectedAccount: true } } },
  })
  for (const candidate of candidates) {
    const claim = await claimCandidate(candidate, { now, leaseMs, authorize })
    if (claim !== null) return claim
  }
  return null
}

function ownership(claim: RecoveryClaim): Prisma.MediaRecoveryJobWhereInput {
  return { id: claim.job.id, userId: claim.job.userId, fileId: claim.job.fileId,
    sourceVersion: claim.job.sourceVersion, policyVersion: claim.job.policyVersion, sourceSha256: claim.job.sourceSha256, status: 'LEASED', leaseToken: createHash('sha256').update(claim.token).digest('hex'),
    leaseExpiresAt: { gt: new Date() }, file: recoverySourceFence(claim.file) }
}

export async function heartbeatRecoveryJob(claim: RecoveryClaim, { leaseMs, authorize }: { leaseMs: number; authorize?: RecoveryPublicationFence }): Promise<boolean> {
  validateLeaseMs(leaseMs)
  const update = (db: Prisma.TransactionClient) => db.mediaRecoveryJob.updateMany({ where: ownership(claim),
    data: { leaseExpiresAt: new Date(Date.now() + leaseMs) } })
  const changed = authorize === undefined ? await update(prisma) : await prisma.$transaction(async tx => {
    if (!await authorize(tx, claim.job.userId)) return { count: 0 }
    return await update(tx)
  })
  return changed.count === 1
}

export async function updateRecoveryJob(claim: RecoveryClaim, progress: {
  stage: string; progressBytes?: bigint; progressTotalBytes?: bigint; progressUnits?: bigint; progressTotalUnits?: bigint;
  detectedKind?: string; detectedFormat?: string
}): Promise<boolean> {
  const result = await prisma.mediaRecoveryJob.updateMany({ where: ownership(claim), data: progress })
  return result.count === 1
}

type RecoveryResult =
  | { kind: 'terminal'; outcome: RecoveryOutcome; detectedFormat?: string; detectedKind?: string; detectedMimeType?: string;
      reasonCode?: string; artifactKey?: string; outputMime?: string; outputBytes?: bigint; outputDigest?: string; coverage?: RecoveryCoverage }
  | { kind: 'retry' | 'capacity'; reasonCode: string; delayMs: number }
  | { kind: 'profile'; reasonCode: 'RECOVERY_PROFILE_DISABLED' | 'RECOVERY_PARTIAL_GIF_DISABLED'; detectedFormat: string; detectedKind: string }

function terminalUpdate(result: Extract<RecoveryResult, { kind: 'terminal' }>): Prisma.MediaRecoveryJobUpdateManyMutationInput {
  if (result.outcome === 'PARTIAL' &&
    (result.outputMime !== 'image/gif' || verifiedGifCoverage(result.coverage) === undefined)) {
    throw new Error('Partial recovery requires verified GIF frame coverage')
  }
  return { status: result.outcome === 'NOT_MEDIA' ? 'NOT_MEDIA' : result.outcome === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'READY',
    ...(result.outcome === 'NORMAL' ? { previewRestricted: false } : {}),
    detectedKind: result.detectedKind, detectedFormat: result.detectedFormat, detectedMimeType: result.detectedMimeType,
    outcome: result.outcome, reasonCode: result.reasonCode, artifactKey: result.artifactKey, outputMime: result.outputMime,
    outputBytes: result.outputBytes, outputDigest: result.outputDigest, coverageSummary: result.coverage, completedAt: new Date() }
}

function retryUpdate(result: Extract<RecoveryResult, { kind: 'retry' | 'capacity' }>, attempt: number): Prisma.MediaRecoveryJobUpdateManyMutationInput {
  if (!Number.isFinite(result.delayMs) || result.delayMs < 0) throw new RangeError('Invalid retry delay')
  if (result.kind === 'retry' && attempt >= MAX_ATTEMPTS) {
    return { status: 'UNAVAILABLE', outcome: 'UNAVAILABLE', reasonCode: 'ATTEMPTS_EXHAUSTED', completedAt: new Date() }
  }
  return { status: 'RETRY_WAIT', reasonCode: result.reasonCode,
    availableAt: new Date(Date.now() + Math.max(MIN_LEASE_MS, Math.min(result.delayMs, MAX_LEASE_MS))),
    ...(result.kind === 'capacity' ? { attempt: { decrement: 1 } } : {}) }
}

export type RecoveryPublicationFence = (tx: Prisma.TransactionClient, ownerId: string) => Promise<boolean>

// WHY: A repaired presentation supersedes pending and published thumbnails of the
// WHY: original. Clear stale leases atomically so an earlier worker cannot publish over it.
async function refreshThumbnails(tx: Prisma.TransactionClient, claim: RecoveryClaim) {
  await tx.mediaJob.updateMany({
    where: { fileId: claim.file.id, userId: claim.file.userId, sourceVersion: claim.job.sourceVersion,
      task: { in: ['video.thumbnail', 'image.thumbnail'] }, status: { in: ['queued', 'leased', 'completed', 'failed'] } },
    data: { status: 'queued', attempt: 0, availableAt: new Date(), queuedAt: new Date(), sourceEtag: null,
      workerId: null, leaseHash: null, leaseExpiresAt: null, outputKey: null, outputBytes: null,
      errorCode: null, startedAt: null, completedAt: null, processingFinishedAt: null, progressPercent: null, etaAt: null },
  })
}

export async function finishRecoveryJob(claim: RecoveryClaim, result: RecoveryResult & { authorize?: RecoveryPublicationFence }): Promise<boolean> {
  if (claim.file.userId !== claim.job.userId) return false
  const data: Prisma.MediaRecoveryJobUpdateManyMutationInput = result.kind === 'terminal' ? terminalUpdate(result) : result.kind === 'profile'
    ? { status: 'PROFILE_DEFERRED', reasonCode: result.reasonCode, detectedFormat: result.detectedFormat,
      detectedKind: result.detectedKind, attempt: { decrement: 1 } }
    : retryUpdate(result, claim.job.attempt)
  return await prisma.$transaction(async tx => {
    if (result.authorize !== undefined && !await result.authorize(tx, claim.job.userId)) return false
    // WHY: Serialize presentation changes with thumbnail publication using file-first lock order.
    await tx.$queryRaw`SELECT id FROM files WHERE id = ${claim.job.fileId} FOR UPDATE`
    const changed = await tx.mediaRecoveryJob.updateMany({ where: ownership(claim),
      data: { ...data, leaseToken: null, leaseExpiresAt: null } })
    if (changed.count === 1 && result.kind === 'terminal' && (result.outcome === 'REPAIRED' || result.outcome === 'PARTIAL')) {
      await refreshThumbnails(tx, claim)
    }
    return changed.count === 1
  })
}
