import { preserveAnalysis } from './video-compression.js'
import type { Prisma } from '@prisma/client'
import type { CompressionAiFileOptions } from '../compression/dependencies.js'
import { type MediaSource, mediaSourceSelect, sourceVersion } from '../media/version.js'
import { grantApplies, taskSettingsSchema } from './automation-policy.js'
import { databaseTime, plusMs } from './job-transaction.js'
import { getProfile, historicalProfile } from './profiles.js'
import { isModelAgnostic } from './tasks.js'
import { loadCurrentTaxonomy } from './taxonomy-repository.js'

/* DESIGN: Waiting jobs have no worker and do not consume a lease or an attempt. A
 * compression waiting for a worker is deliberately not an active operation. */
export const activeCompressionStatuses = ['queued', 'leased', 'validating', 'review'] as const
type Compression = {
  fileId: string
  userId: string
  sourceVersion: string
  status: string
  createdAt: Date
}
type WaitingJob = { createdAt: Date; compressionDeadline: Date | null }
export type CompressionDelay = { reason: 'compression' | 'review'; deadline: Date }

const MINUTE_MS = 60_000
export const VIDEO_WAIT_MINUTES = 30
export const POSSIBLY_ANIMATED_WAIT_MINUTES = 10
export const STILL_IMAGE_WAIT_MINUTES = 5
export const POSSIBLY_ANIMATED_MIME_TYPES = ['image/gif', 'image/apng', 'image/webp', 'image/avif']

export function delayMilliseconds(mimeType: string): number {
  const mime = mimeType.toLowerCase().split(';', 1)[0].trim()
  if (mime.startsWith('video/')) return VIDEO_WAIT_MINUTES * MINUTE_MS
  /* WHY: Animation cannot be inferred from a WebP/AVIF MIME alone. Use the longer
   * bound for formats that may be animated, without reading provider bytes. */
  if (POSSIBLY_ANIMATED_MIME_TYPES.includes(mime))
    return POSSIBLY_ANIMATED_WAIT_MINUTES * MINUTE_MS
  return STILL_IMAGE_WAIT_MINUTES * MINUTE_MS
}

export function compressionDelay({ file, compressions, job, now }: {
  file: MediaSource
  compressions: readonly Compression[]
  job: WaitingJob
  now: Date
}): CompressionDelay | null {
  const version = sourceVersion(file)
  const compression = compressions.find(
    (row) =>
      row.fileId === file.id &&
      row.userId === file.userId &&
      row.sourceVersion === version &&
      activeCompressionStatuses.includes(row.status as (typeof activeCompressionStatuses)[number]),
  )
  if (!compression) return null
  /* WHY: The persisted deadline wins, including after a failed compression retry.
   * For pre-existing queued jobs without a hook, their first possible overlap
   * is bounded by creation of both records, so fallback never extends a wait. */
  const start = Math.max(job.createdAt.getTime(), compression.createdAt.getTime())
  const deadline = job.compressionDeadline ?? new Date(start + delayMilliseconds(file.mimeType))
  if (deadline.getTime() <= now.getTime()) return null
  return { reason: compression.status === 'review' ? 'review' : 'compression', deadline }
}

/* DESIGN: Called inside the transaction creating/retrying compression, with the file row locked. */
export async function delayAi(
  { tx, userId, fileId }: CompressionAiFileOptions,
): Promise<void> {
  await delayAiForFiles({ tx, userId, fileIds: [fileId] })
}

export async function delayAiForFiles({ tx, userId, fileIds }: {
  tx: Prisma.TransactionClient
  userId: string
  fileIds: readonly string[]
}): Promise<void> {
  if (!fileIds.length) return
  const active = await tx.compressionJob.findMany({
    where: {
      fileId: { in: [...fileIds] },
      userId,
      status: { in: [...activeCompressionStatuses] },
    },
    select: { fileId: true, sourceVersion: true },
  })
  if (!active.length) return
  const matched = await filesWithActiveCompression(tx, { userId, active })
  if (!matched.length) return
  const deadlines = new Map<number, string[]>()
  for (const file of matched) {
    const waitMs = delayMilliseconds(file.mimeType)
    const group = deadlines.get(waitMs) ?? []
    group.push(file.id)
    deadlines.set(waitMs, group)
  }
  const ts = await databaseTime(tx)
  for (const [waitMs, group] of deadlines)
    await tx.aiJob.updateMany({
      where: { fileId: { in: group }, userId, status: { in: ['queued', 'leased'] }, compressionDeadline: null },
      data: { compressionDeadline: plusMs(ts, waitMs) },
    })
  const interruptible = matched.filter(file => !file.mimeType.startsWith('video/')).map(file => file.id)
  if (interruptible.length) await fenceDelayedLeases(tx, { fileIds: interruptible, userId, ts })
}

async function filesWithActiveCompression(tx: Prisma.TransactionClient, { userId, active }: {
  userId: string
  active: readonly Pick<Compression, 'fileId' | 'sourceVersion'>[]
}) {
  const versions = new Map<string, Set<string>>()
  for (const row of active) {
    const current = versions.get(row.fileId) ?? new Set<string>()
    current.add(row.sourceVersion)
    versions.set(row.fileId, current)
  }
  const files = await tx.file.findMany({
    where: { id: { in: [...versions.keys()] }, userId, status: 'active' },
    select: mediaSourceSelect,
  })
  return files.filter(file => versions.get(file.id)?.has(sourceVersion(file)))
}

async function fenceDelayedLeases(
  tx: Prisma.TransactionClient,
  { fileIds, userId, ts }: { fileIds: string[]; userId: string; ts: Date },
): Promise<void> {
  /* WHY: A manual compression request can arrive after an AI lease was issued.
   * Fence that lease under the same file lock, return its slot, and do not
   * spend an attempt on the coordination interruption. A deadline already
   * reached is final: retries cannot start a new waiting period. */
  await tx.aiJob.updateMany({
    where: {
      fileId: { in: fileIds },
      userId,
      status: 'leased',
      automaticRevoked: false,
      attempt: { gt: 0 },
      compressionDeadline: { gt: ts },
    },
    data: {
      status: 'queued',
      attempt: { decrement: 1 },
      availableAt: ts,
      workerId: null,
      leaseHash: null,
      leaseExpiresAt: null,
      executionModelId: null,
      executionModelRevision: null,
      errorCode: null,
    },
  })
  await tx.aiJob.updateMany({
    where: {
      fileId: { in: fileIds },
      userId,
      status: 'leased',
      automaticRevoked: true,
      compressionDeadline: { gt: ts },
    },
    data: {
      status: 'cancelled',
      workerId: null,
      leaseHash: null,
      leaseExpiresAt: null,
      errorCode: 'AUTOMATION_DISABLED',
    },
  })
}

/* DESIGN: Called inside the replacement transaction after locking the file. Without a verified replacement delete
 * old identities so late lease completions and in-flight vector writers can
 * never be mistaken for new content. The vector ledger has no FK on purpose:
 * its reconciler deletes any old external points, even after a crash.
 *
 * Policy and grants are locked so a concurrent withdrawal cannot race a new
 * automatic job. The caller must retry deadlocks (policy updates normally
 * acquire the policy lock before the file lock).
 */
export async function retireAi(
  { tx, userId, fileId, replacement }: CompressionAiFileOptions,
): Promise<void> {
  if (replacement) return await preserveAnalysis(tx, replacement)
  const policyLocks = await tx.$queryRaw<{ userId: string }[]>`
    SELECT user_id AS userId FROM ai_automation_policies WHERE user_id = ${userId} FOR UPDATE
  `
  const file = await tx.file.findFirst({
    where: { id: fileId, userId, status: 'active' },
    select: { uploadedAt: true, mimeType: true },
  })
  /* WHY: Delete manual, revoked, leased and completed rows alike, including their
   * People sources. Do not delete the independent vector cleanup ledger. */
  await tx.aiJob.deleteMany({ where: { fileId, userId } })
  if (file) {
    /* WHY: Replacement already reconsiders the original upload under its exact
     * window and current consent. The upload reconciler must not do it again. */
    await tx.$executeRaw`UPDATE files SET ai_automation_processed_at = UTC_TIMESTAMP(3)
      WHERE id = ${fileId} AND user_id = ${userId}`
  }
  if (
    !file?.uploadedAt ||
    !file.mimeType.toLowerCase().startsWith('image/') ||
    policyLocks.at(0) === undefined
  )
    return
  await requeueReplacement(tx, { userId, fileId, uploadedAt: file.uploadedAt })
}

async function requeueReplacement(
  tx: Prisma.TransactionClient,
  {
    userId,
    fileId,
    uploadedAt,
  }: {
    userId: string
    fileId: string
    uploadedAt: Date
  },
): Promise<void> {
  const owner = await tx.user.findFirst({
    where: { id: userId, status: 'active', role: 'admin' },
    select: { id: true },
  })
  const policy = await tx.aiAutomationPolicy.findUnique({ where: { userId } })
  if (!owner || !policy?.consent) return
  const parsed = taskSettingsSchema.safeParse(policy.tasks)
  if (!parsed.success) return // WHY: Malformed policy must never grant consent.
  const grants = await tx.aiAutomationGrant.findMany({
    where: { userId },
    select: { task: true, profileId: true, effectiveAfter: true, effectiveUntil: true },
  })
  const enabled = new Set<string>(parsed.data.filter(row => row.enabled &&
    (row.task !== 'face.analysis' || policy.faceConsent)).map(row => row.task))
  const matching = grants.filter(grant => enabled.has(grant.task) && grantApplies(grant, uploadedAt))
  const targets = await replacementTargets(tx, { userId, matching })
  if (!targets.length) return
  const taxonomyVersion = (await loadCurrentTaxonomy(tx)).version
  await tx.aiJob.createMany({
    data: targets.map((target) => ({
      userId,
      fileId,
      ...target,
      automatic: true,
      taxonomyVersion,
    })),
    skipDuplicates: true,
  })
}

async function replacementTargets(tx: Prisma.TransactionClient, { userId, matching }: {
  userId: string; matching: Array<{ task: string; profileId: string | null }>
}) {
  const profileIds = matching.flatMap(grant => grant.profileId ?? [])
  const scopes = profileIds.length ? await tx.aiOwnerProfile.findMany({
    where: { userId, profileId: { in: profileIds }, disposition: 'available' }, select: { profileId: true },
  }) : []
  const available = new Set(scopes.map(scope => scope.profileId))
  return matching.flatMap<Pick<Prisma.AiJobCreateManyInput, 'task' | 'profileId' | 'modelId' | 'modelRevision'>>(({ task, profileId }) => {
    if (profileId === null) return isModelAgnostic(task) ? [{ task, profileId, modelId: '', modelRevision: '' }] : []
    const profile = available.has(profileId) ? getProfile(profileId) ?? historicalProfile(profileId) : undefined
    if (profile?.task !== task) return []
    return [{ task, profileId, modelId: profile.modelId, modelRevision: profile.modelRevision }]
  })
}
