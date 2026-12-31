import { z } from 'zod'
import { requestVerification } from '../uploads/verification-admission.js'
import type { ArchiveJob, File, Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { sourceVersion } from '../media/version.js'
import { workerTransaction } from '../workers/runtime.js'
import { ARCHIVE_OVERHEAD_BYTES, MAX_ARCHIVE_BYTES } from './zip-format.js'

export const maxArchiveBytes = MAX_ARCHIVE_BYTES
export const archiveOverhead = BigInt(ARCHIVE_OVERHEAD_BYTES)
const maxInputBytes = BigInt(maxArchiveBytes) - archiveOverhead
const lifetimeMs = 3_600_000
const maxOutstandingArchives = 8
const maxOutstandingBytes = 8_589_934_592n
const sourceSnapshot = z.strictObject({ id: z.string(), version: z.string(), name: z.string(), digest: z.string().nullable() })
const snapshot = z.array(sourceSnapshot).min(1)
type ArchiveSelection = Pick<ArchiveJob, 'userId' | 'sources'>
export const declaration = z.strictObject({ bytes: z.number().int().positive().max(maxArchiveBytes), digest: z.string().regex(/^[a-f0-9]{64}$/) })

export function unavailable(): never {
  throw new HttpError(HTTP.CONFLICT, 'ARCHIVE_UNAVAILABLE', 'Archive expired or source changed.')
}

function eligible(userId: string) {
  return { userId, status: 'active', deletedAt: null, user: { status: 'active' }, connectedAccount: { userId, status: 'connected' } }
}

export async function enqueueArchive(userId: string, fileIds: string[]) {
  return await workerTransaction(tx => createArchive(tx, { userId, ids: [...new Set(fileIds)] }))
}

export async function cancelArchive(userId: string, archiveId: string) {
  const now = new Date()
  // WHY: Fence publication immediately without shortening an earlier signed PUT's write horizon.
  const cancelled = await prisma.archiveJob.updateMany({
    where: { id: archiveId, userId, expiresAt: { gt: now }, status: { in: ['queued', 'running'] } },
    data: { status: 'failed', leaseHash: null, expiresAt: now, availableAt: now },
  })
  if (cancelled.count) return
  const current = await prisma.archiveJob.findFirst({ where: { id: archiveId, userId }, select: { status: true } })
  // WHY: Cancellation sets expiresAt to now. A retry can acknowledge the same fenced row until cleanup removes it.
  if (current?.status === 'failed') return
  unavailable()
}

function sameSources(job: ArchiveJob, sources: z.infer<typeof snapshot>) {
  const saved = snapshot.safeParse(job.sources)
  return saved.success && saved.data.length === sources.length && saved.data.every((source, index) => {
    const current = sources.at(index)
    return current !== undefined && source.id === current.id && source.name === current.name &&
      source.version === current.version && (source.digest === null || source.digest === current.digest)
  })
}

async function createArchive(tx: Prisma.TransactionClient, { userId, ids }: { userId: string; ids: string[] }) {
  // WHY: Serialize same-owner admission and lost-response retries before reading the queue.
  const owners = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM users WHERE id = ${userId} AND status = 'active' FOR UPDATE`
  if (!owners.length) unavailable()
  const files = await tx.file.findMany({ where: { ...eligible(userId), id: { in: ids } }, orderBy: { id: 'asc' } })
  const first = files.at(0)
  if (!first || files.length !== ids.length) throw new HttpError(HTTP.NOT_FOUND, 'FILES_NOT_FOUND', 'Files unavailable.')
  if (files.some(file => file.provider !== 's3')) throw new HttpError(HTTP.BAD_REQUEST, 'UPLOAD_PROVIDER_UNSUPPORTED', 'Direct S3 required.')
  const totalBytes = files.reduce((total, file) => total + file.sizeBytes, BigInt(0))
  if (totalBytes > maxInputBytes) throw new HttpError(HTTP.CONTENT_TOO_LARGE, 'ARCHIVE_TOO_LARGE', 'Select fewer files for this archive.')
  const sources = files.map(file => ({ id: file.id, name: file.name, version: sourceVersion(file), digest: file.contentSha256 }))
  const accountId = first.connectedAccountId
  const outstanding = await tx.archiveJob.findMany({ where: { userId, accountId }, take: maxOutstandingArchives,
    orderBy: [{ expiresAt: 'desc' }, { id: 'asc' }] })
  const now = new Date()
  const existing = outstanding.find(job => job.expiresAt > now &&
    ['queued', 'running', 'ready'].includes(job.status) && sameSources(job, sources))
  if (existing) return existing
  // WHY: Count the journal until cleanup, even for failed or expired signed writes.
  if (outstanding.length >= maxOutstandingArchives || outstanding.reduce((sum, job) =>
    sum + (job.outputBytes ?? job.totalBytes + archiveOverhead), totalBytes + archiveOverhead) > maxOutstandingBytes) {
    throw new HttpError(HTTP.TOO_MANY_REQUESTS, 'ARCHIVE_QUEUE_FULL', 'This storage account has too many outstanding archives. Try again later.')
  }
  await requestVerification(tx, { userId, fileIds: ids })
  return await tx.archiveJob.create({ data: { userId, sources, accountId, totalBytes,
    expiresAt: new Date(now.getTime() + lifetimeMs) } })
}

export async function archiveSources(job: ArchiveSelection) {
  const sources = snapshot.parse(job.sources)
  const files = await prisma.file.findMany({ where: { ...eligible(job.userId), provider: 's3', id: { in: sources.map(source => source.id) } } })
  const byId = new Map(files.map(file => [file.id, file]))
  return sources.map(source => currentSource(source, byId.get(source.id)))
}

export async function archiveSource(job: ArchiveSelection, index: number) {
  if (!Array.isArray(job.sources) || index < 0 || index >= job.sources.length) unavailable()
  const source = sourceSnapshot.parse(job.sources.at(index))
  const file = await prisma.file.findFirst({ where: { ...eligible(job.userId), provider: 's3', id: source.id } })
  return currentSource(source, file)
}

function currentSource(source: z.infer<typeof sourceSnapshot>, file: File | null | undefined) {
  if (!file || source.version !== sourceVersion(file) || source.name !== file.name ||
    (source.digest !== null && source.digest !== file.contentSha256)) unavailable()
  return file
}

export function destination(job: ArchiveJob, files: File[]) {
  const first = files.at(0)
  if (!first || first.connectedAccountId !== job.accountId) unavailable()
  return first
}

export function archiveArtifact(job: ArchiveJob) {
  const { digest, bytes } = declaration.parse({ digest: job.digest, bytes: Number(job.outputBytes) })
  return { key: `.9drive-private/archives/${job.id}/${digest}.zip`, mime: 'application/zip', bytes, digest }
}
