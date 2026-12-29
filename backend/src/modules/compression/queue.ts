import { requestVerification } from '../uploads/verification-admission.js'
import { enqueueRecoveryInTransaction, recoveryEnabled, RECOVERY_BACKFILL_PRIORITY } from '../recovery/job.js'
import type { File, Prisma } from '@prisma/client'
import { attemptTiming, resetAttempt } from './attempt.js'
import { isCurrentSourceCompressed, sourceVersion } from '../media/version.js'
import { workerTransaction } from '../workers/runtime.js'
import { delayAi } from './dependencies.js'
import { parseRouting, externalMayClaim, resolveRouting } from './routing.js'
import type { WorkerChoice } from './worker-plan.js'
import type { CompressionTask } from './policy.js'

export type CompressionMode = 'review' | 'replace'

const mediaType = /^(image|video)\/[a-z0-9][a-z0-9.+_-]*$/
const BYTES_PER_KIB = 1024n
const BYTES_PER_MIB = BYTES_PER_KIB * BYTES_PER_KIB
const EMPTY_FILE_BYTES = 0n
const defaults = { automatic: false, mode: 'review' as CompressionMode, imageMiB: 5, videoMiB: 100 }

type CompressionFile = Pick<File,
  'id' | 'userId' | 'provider' | 'connectedAccountId' | 'providerFileId' | 'checksum' |
  'mimeType' | 'sizeBytes' | 'status' | 'deletedAt' | 'compressedVersion'> & { name?: string }
type QueueCounts = { queued: number; skipped: number }
type ManualSelection = { workerPlan?: string | null; override?: { choice: WorkerChoice; tasks: string[] }; userId: string; fileIds: string[]; folderIds: string[]; expectedMode: CompressionMode }

const sourceSelect = {
  id: true, userId: true, provider: true, connectedAccountId: true, providerFileId: true,
  name: true, checksum: true, mimeType: true, sizeBytes: true, status: true, deletedAt: true, compressedVersion: true,
} satisfies Prisma.FileSelect

// WHY: Queue the user's request while trusted content verification is still pending.
const imageHint = /\.(?:jpe?g|png|gif|webp|avif|heic|heif|tiff?|bmp)$/i
const videoHint = /\.(?:mp4|mov|m4v|webm|mkv|avi|mpe?g|mts|m2ts|3gp|3g2)$/i

export function compressionTaskFor(mime: string, name = ''): CompressionTask | null {
  const type = mime.split(';')[0].trim().toLowerCase()
  if (type === 'application/octet-stream') {
    if (imageHint.test(name)) return 'image.compress'
    if (videoHint.test(name)) return 'video.compress'
  }
  if (!mediaType.test(type) || type.startsWith('image/svg')) return null
  return type.startsWith('image/') ? 'image.compress' : 'video.compress'
}

function modeOf(value: unknown): CompressionMode {
  return value === 'replace' ? 'replace' : defaults.mode
}

function eligibleTask(file: CompressionFile): CompressionTask | null {
  if (file.status !== 'active' || file.deletedAt != null || file.sizeBytes <= EMPTY_FILE_BYTES) return null
  if (file.provider !== 's3') return null
  const task = compressionTaskFor(file.mimeType, file.name)
  if (!task || isCurrentSourceCompressed(file)) return null
  return task
}

function jobData(file: CompressionFile, { task, mode, workerPlan }: { task: CompressionTask; mode: CompressionMode; workerPlan?: string | null }): Prisma.CompressionJobCreateManyInput {
  return {
    fileId: file.id,
    userId: file.userId,
    sourceVersion: sourceVersion(file),
    task,
    mode,
    workerPlan: workerPlan ?? null,
    status: 'queued',
    originalBytes: file.sizeBytes,
    mimeType: file.mimeType.split(';')[0].trim().toLowerCase(),
  }
}

// WHY: Publication, sync and replacement share this lock, keeping source identity stable through insertion.
async function lockSource(tx: Prisma.TransactionClient, { userId, fileId }: { userId: string; fileId: string }): Promise<CompressionFile | null> {
  const rows = await tx.$queryRaw<CompressionFile[]>`
    SELECT id, user_id AS userId, provider, connected_account_id AS connectedAccountId,
      provider_file_id AS providerFileId, name, checksum, mime_type AS mimeType,
      size_bytes AS sizeBytes, status, deleted_at AS deletedAt, compressedVersion
    FROM files
    WHERE id = ${fileId} AND user_id = ${userId} AND status = 'active' AND deleted_at IS NULL
    FOR UPDATE
  `
  return rows[0] ?? null
}

function aboveAutomaticThreshold(file: CompressionFile, { task, policy }: {
  task: CompressionTask; policy: { imageMiB: number; videoMiB: number }
}): boolean {
  const limitMiB = task === 'image.compress' ? policy.imageMiB : policy.videoMiB
  return file.sizeBytes > BigInt(limitMiB) * BYTES_PER_MIB
}

function permitsAutomaticMode<T extends { automatic: boolean; mode: string }>(policy: T | null): policy is T {
  return policy?.automatic === true
}

// DESIGN: Only upload publication enqueues automatically; sync and worker replacements do not.
export async function enqueueAutomaticInTransaction(tx: Prisma.TransactionClient, file: CompressionFile): Promise<number> {
  if (!eligibleTask(file)) return 0

  const policy = await tx.compressionPolicy.findUnique({ where: { userId: file.userId } })
  if (!permitsAutomaticMode(policy)) return 0

  const user = await tx.user.findUnique({ where: { id: file.userId }, select: { status: true } })
  if (user?.status !== 'active') return 0

  const current = await lockSource(tx, { userId: file.userId, fileId: file.id })
  if (!current) return 0
  const task = eligibleTask(current)
  if (!task || !aboveAutomaticThreshold(current, { task, policy })) return 0

  await requestVerification(tx, { userId: current.userId, fileIds: [current.id] })
  const { count } = await tx.compressionJob.createMany({
    data: [jobData(current, { task, mode: modeOf(policy.mode), workerPlan: policy.workerPlan })],
    skipDuplicates: true,
  })
  if (count) await delayAi({ tx, userId: current.userId, fileId: current.id })
  return count
}

function isCompressionMode(value: unknown): value is CompressionMode {
  return value === 'review' || value === 'replace'
}

// DESIGN: Manual requests bypass automatic thresholds and skip if the snapshotted mode has changed.
export async function queueManual({ userId, fileIds, folderIds, expectedMode, override }: ManualSelection): Promise<QueueCounts> {
  if (!isCompressionMode(expectedMode)) {
    throw new Error('Compression mode must be review or replace.')
  }
  const selection = { userId, fileIds: [...new Set(fileIds)], folderIds: [...new Set(folderIds)], expectedMode, override }
  if (selection.fileIds.length === 0 && selection.folderIds.length === 0) return { queued: 0, skipped: 0 }
  return await workerTransaction(tx => queueSelection(tx, selection))
}

function isOwnedActiveFile(file: CompressionFile | null | undefined, userId: string): file is CompressionFile {
  return !!file && file.userId === userId && file.status === 'active' && file.deletedAt == null
}

async function explicitCandidates(tx: Prisma.TransactionClient, { userId, fileIds }: ManualSelection) {
  const candidates = new Map<string, CompressionFile>()
  if (fileIds.length === 0) return candidates
  const rows = await tx.file.findMany({ where: { userId, id: { in: fileIds } }, select: sourceSelect })
  const byId = new Map(rows.map(row => [row.id, row]))
  for (const id of fileIds) {
    const row = byId.get(id)
    if (isOwnedActiveFile(row, userId)) candidates.set(row.id, row)
  }
  return candidates
}

function descendantIds(folders: { id: string; parentId: string | null }[], requested: string[]): string[] {
  const owned = new Set(folders.map(folder => folder.id))
  const children = new Map<string, string[]>()
  for (const { id, parentId } of folders) {
    if (parentId == null || parentId === '') continue
    const siblings = children.get(parentId)
    if (siblings) siblings.push(id)
    else children.set(parentId, [id])
  }
  const descendants = new Set(requested.filter(id => owned.has(id)))
  for (const id of descendants) {
    for (const child of children.get(id) ?? []) descendants.add(child)
  }
  return [...descendants]
}

async function folderCandidates(tx: Prisma.TransactionClient, { userId, folderIds }: ManualSelection) {
  if (folderIds.length === 0) return []
  const folders = await tx.folder.findMany({ where: { userId, deletedAt: null }, select: { id: true, parentId: true } })
  const descendants = descendantIds(folders, folderIds)
  if (descendants.length === 0) return []
  return await tx.file.findMany({
    where: { userId, status: 'active', deletedAt: null, folderId: { in: descendants } }, select: sourceSelect,
  })
}

// WHY: A prior skip holds the unique file/version slot. Only a new manual request can reopen it.
async function retrySkipped(tx: Prisma.TransactionClient, data: Prisma.CompressionJobCreateManyInput) {
  const { fileId, sourceVersion, userId, mode, mimeType } = data
  const result = await tx.compressionJob.updateMany({
    where: { userId, fileId, sourceVersion, status: 'skipped', leaseHash: null, objectId: null },
    data: { ...resetAttempt, ...attemptTiming(true), mode, workerPlan: data.workerPlan ?? null, mimeType, status: 'queued', attempt: 0, availableAt: new Date(), errorCode: null },
  })
  return result.count === 1
}

async function redirectQueued(tx: Prisma.TransactionClient, { selection, data }: {
  selection: ManualSelection; data: Prisma.CompressionJobCreateManyInput
}) {
  if (!selection.override) return false
  const { count } = await tx.compressionJob.updateMany({ where: { userId: data.userId, fileId: data.fileId,
    sourceVersion: data.sourceVersion, status: 'queued', mode: data.mode, leaseHash: null }, data: { workerPlan: data.workerPlan } })
  return count === 1
}

async function queueCandidate(tx: Prisma.TransactionClient, { candidate, selection }: {
  candidate: CompressionFile; selection: ManualSelection
}): Promise<boolean> {
  if (!eligibleTask(candidate)) return false
  const file = await lockSource(tx, { userId: selection.userId, fileId: candidate.id })
  if (!file) return false
  const task = eligibleTask(file)
  if (!task) return false
  if (selection.override && !selection.override.tasks.includes(task)) return false
  await requestVerification(tx, { userId: file.userId, fileIds: [file.id] })
  const data = jobData(file, { task, mode: selection.expectedMode, workerPlan: selection.workerPlan })
  const { count } = await tx.compressionJob.createMany({ data: [data], skipDuplicates: true })
  const reopened = !count && await retrySkipped(tx, data)
  // WHY: An explicit request also promotes an already queued automatic job.
  await tx.$executeRaw`UPDATE compression_jobs SET priority = 4
    WHERE userId = ${file.userId} AND fileId = ${file.id}
      AND sourceVersion = ${data.sourceVersion} AND status = 'queued' AND priority < 4`
  if (!count && !reopened) return await redirectQueued(tx, { selection, data })
  await delayAi({ tx, userId: file.userId, fileId: file.id })
  return true
}

function plannedSelection(selection: ManualSelection, policy: { workerPlan: string | null; routing: string | null } | null) {
  const { override } = selection
  if (!override) return { ...selection, workerPlan: policy?.workerPlan }
  const routing = resolveRouting(parseRouting(policy?.routing))
  const tasks = override.tasks.filter(task => externalMayClaim(task === 'video.compress' ? routing['video.compress'] : routing['image.compress'],
    override.choice.workerId))
  return { ...selection, override: { ...override, tasks }, workerPlan: JSON.stringify({ pinned: true, preferences: [override.choice] }) }
}

async function queueSelection(tx: Prisma.TransactionClient, selection: ManualSelection): Promise<QueueCounts> {
  const { userId, fileIds, expectedMode } = selection
  const user = await tx.user.findUnique({ where: { id: userId }, select: { status: true } })
  if (user?.status !== 'active') return { queued: 0, skipped: 0 }
  const policy = await tx.compressionPolicy.findUnique({ where: { userId } })
  if (modeOf(policy?.mode) !== expectedMode) return { queued: 0, skipped: 0 }

  const planned = plannedSelection(selection, policy)
  const candidates = await explicitCandidates(tx, selection)
  const missing = fileIds.length - candidates.size
  for (const row of await folderCandidates(tx, selection)) {
    if (isOwnedActiveFile(row, userId) && !candidates.has(row.id)) candidates.set(row.id, row)
  }
  let queued = 0
  for (const candidate of candidates.values()) {
    if (await queueCandidate(tx, { candidate, selection: planned })) queued++
  }
  return { queued, skipped: missing + candidates.size - queued }
}

function matchesRecoverySource(file: CompressionFile | null, job: { task: string; originalBytes: bigint; version: string }) {
  return file && eligibleTask(file) === job.task && file.sizeBytes === job.originalBytes && sourceVersion(file) === job.version
}

// WHY: Preserve the original worker choice and never create work for changed or completed files.
export async function reopenConfirmedJob(snapshot: { id: string; updatedAt: Date; userId: string; fileId: string; sourceVersion: string; errorCode: string | null; mode: string }) {
  return await workerTransaction(async tx => {
    const where = { ...snapshot, status: 'skipped', leaseHash: null, validationLeaseHash: null, objectId: null }
    const job = await tx.compressionJob.findFirst({ where })
    if (!job) return false
    const { userId, fileId, sourceVersion: version, mode, task, originalBytes } = job
    await lockSource(tx, { userId, fileId })
    const file = await tx.file.findFirst({ where: { id: fileId, userId, status: 'active', deletedAt: null,
      provider: 's3', pendingSha256: null, connectedAccount: { userId, provider: 's3', status: 'connected' },
      user: { status: 'active' } } })
    if (!file || !/^[a-f0-9]{64}$/.test(file.contentSha256 ?? '')) return false
    if (!matchesRecoverySource(file, { task, originalBytes, version })) return false
    const policy = await tx.compressionPolicy.findUnique({ where: { userId } })
    if (modeOf(policy?.mode) !== mode) return false
    const { count } = await tx.compressionJob.updateMany({
      where: { ...where, userId, fileId, mode, sourceVersion: version, updatedAt: job.updatedAt },
      data: { ...resetAttempt, ...attemptTiming(true), status: 'queued', attempt: 0, availableAt: new Date(), errorCode: null },
    })
    if (!count) return false
    await enqueueRecoveryInTransaction(tx, { file, enabled: recoveryEnabled(), priority: RECOVERY_BACKFILL_PRIORITY })
    await delayAi({ tx, userId, fileId })
    return true
  })
}
