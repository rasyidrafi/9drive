import type { File, Prisma } from '@prisma/client'
import { imageFormats, videoFormats } from '../media/profile.js'
import { sourceVersion } from '../media/version.js'
import { workerTransaction } from '../workers/runtime.js'
import { delayAi } from './dependencies.js'

import type { CompressionTask } from './policy.js'
export type CompressionMode = 'review' | 'replace'

const imageMimeTypes = new Set<string>(imageFormats)
const videoMimeTypes = new Set<string>(videoFormats)
const mib = 1024n * 1024n
const defaults = { automatic: false, mode: 'review' as CompressionMode, imageMiB: 5, videoMiB: 100 }

type CompressionFile = Pick<File,
  'id' | 'userId' | 'provider' | 'connectedAccountId' | 'providerFileId' | 'checksum' |
  'mimeType' | 'sizeBytes' | 'status' | 'deletedAt' | 'compressedVersion'>

const sourceSelect = {
  id: true, userId: true, provider: true, connectedAccountId: true, providerFileId: true,
  checksum: true, mimeType: true, sizeBytes: true, status: true, deletedAt: true, compressedVersion: true,
} satisfies Prisma.FileSelect

export function compressionTaskFor(mime: string): CompressionTask | null {
  const type = mime.toLowerCase()
  if (imageMimeTypes.has(type)) return 'image.compress'
  if (videoMimeTypes.has(type)) return 'video.compress'
  return null
}

function modeOf(value: unknown): CompressionMode {
  return value === 'replace' ? 'replace' : defaults.mode
}

function eligibleTask(file: CompressionFile): CompressionTask | null {
  if (file.status !== 'active' || file.deletedAt != null || file.sizeBytes <= 0n) return null
  // Drive replacement requires conditional writes, which are not verifiable yet.
  if (file.provider === 'google_drive' && process.env.COMPRESSION_DRIVE_CONDITIONAL_WRITES !== 'true') return null
  const task = compressionTaskFor(file.mimeType)
  if (!task || file.compressedVersion === sourceVersion(file)) return null
  return task
}

function jobData(file: CompressionFile, task: CompressionTask, mode: CompressionMode): Prisma.CompressionJobCreateManyInput {
  return {
    fileId: file.id,
    userId: file.userId,
    sourceVersion: sourceVersion(file),
    task,
    mode,
    status: 'queued',
    originalBytes: file.sizeBytes,
    mimeType: file.mimeType.toLowerCase(),
  }
}

// Lock and reread the current file row before inserting a job. Publication,
// provider sync and replacement also lock this row, so the identity cannot
// change under the insert.
async function lockSource(tx: Prisma.TransactionClient, userId: string, fileId: string): Promise<CompressionFile | null> {
  const rows = await tx.$queryRaw<CompressionFile[]>`
    SELECT id, user_id AS userId, provider, connected_account_id AS connectedAccountId,
      provider_file_id AS providerFileId, checksum, mime_type AS mimeType,
      size_bytes AS sizeBytes, status, deleted_at AS deletedAt, compressedVersion
    FROM files
    WHERE id = ${fileId} AND user_id = ${userId} AND status = 'active' AND deleted_at IS NULL
    FOR UPDATE
  `
  return rows[0] ?? null
}

// Called only from upload publication transactions. Provider sync, existing
// files and worker output replacements deliberately never call this path.
export async function enqueueAutomaticInTransaction(tx: Prisma.TransactionClient, file: CompressionFile): Promise<number> {
  if (!eligibleTask(file)) return 0

  const policy = await tx.compressionPolicy.findUnique({ where: { userId: file.userId } })
  if (!policy?.automatic) return 0

  const user = await tx.user.findUnique({ where: { id: file.userId }, select: { status: true } })
  if (!user || user.status !== 'active') return 0

  const current = await lockSource(tx, file.userId, file.id)
  if (!current) return 0
  const task = eligibleTask(current)
  if (!task) return 0
  const limitMiB = task === 'image.compress' ? policy.imageMiB : policy.videoMiB
  // Strictly above the configured threshold. Manual requests bypass this.
  if (current.sizeBytes <= BigInt(limitMiB) * mib) return 0

  const { count } = await tx.compressionJob.createMany({
    data: [jobData(current, task, modeOf(policy.mode))],
    skipDuplicates: true,
  })
  if (count) await delayAi(tx, current.userId, current.id)
  return count
}

// Manual requests are recursive over owned, non-deleted folders and never apply
// the automatic size thresholds. expectedMode is the snapshotted policy mode;
// a concurrent policy-mode change skips the whole request instead of mixing
// snapshots. Existing jobs and compressed versions are never overwritten.
export async function queueManual(
  userId: string,
  fileIds: string[],
  folderIds: string[],
  expectedMode: CompressionMode,
): Promise<{ queued: number; skipped: number }> {
  if (expectedMode !== 'review' && expectedMode !== 'replace') {
    throw new Error('Compression mode must be review or replace.')
  }
  const wantedFiles = [...new Set(fileIds)]
  const wantedFolders = [...new Set(folderIds)]
  if (wantedFiles.length === 0 && wantedFolders.length === 0) return { queued: 0, skipped: 0 }

  return workerTransaction(async tx => {
    const user = await tx.user.findUnique({ where: { id: userId }, select: { status: true } })
    if (!user || user.status !== 'active') return { queued: 0, skipped: 0 }
    const policy = await tx.compressionPolicy.findUnique({ where: { userId } })
    if (modeOf(policy?.mode) !== expectedMode) return { queued: 0, skipped: 0 }

    let skipped = 0
    const candidates = new Map<string, CompressionFile>()

    if (wantedFiles.length > 0) {
      const rows = await tx.file.findMany({
        where: { userId, id: { in: wantedFiles } },
        select: sourceSelect,
      })
      const byId = new Map(rows.map(row => [row.id, row]))
      for (const id of wantedFiles) {
        const row = byId.get(id)
        if (!row || row.userId !== userId || row.status !== 'active' || row.deletedAt != null) {
          skipped++
          continue
        }
        candidates.set(row.id, row)
      }
    }

    if (wantedFolders.length > 0) {
      const folders = await tx.folder.findMany({
        where: { userId, deletedAt: null },
        select: { id: true, parentId: true },
      })
      const owned = new Set(folders.map(folder => folder.id))
      const children = new Map<string, string[]>()
      for (const folder of folders) {
        if (!folder.parentId) continue
        const siblings = children.get(folder.parentId)
        if (siblings) siblings.push(folder.id)
        else children.set(folder.parentId, [folder.id])
      }
      const queue = wantedFolders.filter(id => owned.has(id))
      const descendants = new Set(queue)
      for (let index = 0; index < queue.length; index++) {
        for (const child of children.get(queue[index]) ?? []) {
          if (descendants.has(child)) continue
          descendants.add(child)
          queue.push(child)
        }
      }
      if (descendants.size > 0) {
        const rows = await tx.file.findMany({
          where: { userId, status: 'active', deletedAt: null, folderId: { in: [...descendants] } },
          select: sourceSelect,
        })
        for (const row of rows) {
          if (row.userId !== userId || row.status !== 'active' || row.deletedAt != null) continue
          if (!candidates.has(row.id)) candidates.set(row.id, row)
        }
      }
    }

    let queued = 0
    for (const candidate of candidates.values()) {
      if (!eligibleTask(candidate)) {
        skipped++
        continue
      }
      const file = await lockSource(tx, userId, candidate.id)
      if (!file) {
        skipped++
        continue
      }
      const task = eligibleTask(file)
      if (!task) {
        skipped++
        continue
      }
      const { count } = await tx.compressionJob.createMany({
        data: [jobData(file, task, expectedMode)],
        skipDuplicates: true,
      })
      if (count) {
        queued++
        await delayAi(tx, file.userId, file.id)
      } else {
        skipped++
      }
    }
    return { queued, skipped }
  })
}
