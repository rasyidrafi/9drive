import { z } from 'zod'
import { requestVerification } from '../uploads/verification-admission.js'
import type { ArchiveJob, File, Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { sourceVersion } from '../media/version.js'

export const maxArchiveBytes = 4_294_967_295
const maxInputBytes = 4_293_918_719n
const lifetimeMs = 3_600_000
const snapshot = z.array(z.strictObject({ id: z.string(), version: z.string(), name: z.string(), digest: z.string().nullable() })).min(1)
export const declaration = z.strictObject({ bytes: z.number().int().positive().max(maxArchiveBytes), digest: z.string().regex(/^[a-f0-9]{64}$/) })

export function unavailable(): never {
  throw new HttpError(HTTP.CONFLICT, 'ARCHIVE_UNAVAILABLE', 'Archive expired or source changed.')
}

function eligible(userId: string) {
  return { userId, status: 'active', deletedAt: null, user: { status: 'active' }, connectedAccount: { userId, status: 'connected' } }
}

export async function enqueueArchive(userId: string, fileIds: string[]) {
  return await prisma.$transaction(tx => createArchive(tx, { userId, ids: [...new Set(fileIds)] }))
}

async function createArchive(tx: Prisma.TransactionClient, { userId, ids }: { userId: string; ids: string[] }) {
  const files = await tx.file.findMany({ where: { ...eligible(userId), id: { in: ids } }, orderBy: { id: 'asc' } })
  const first = files.at(0)
  if (!first || files.length !== ids.length) throw new HttpError(HTTP.NOT_FOUND, 'FILES_NOT_FOUND', 'Files unavailable.')
  if (files.some(file => file.provider !== 's3')) throw new HttpError(HTTP.BAD_REQUEST, 'UPLOAD_PROVIDER_UNSUPPORTED', 'Direct S3 required.')
  const totalBytes = files.reduce((total, file) => total + file.sizeBytes, BigInt(0))
  if (totalBytes > maxInputBytes) throw new HttpError(HTTP.CONTENT_TOO_LARGE, 'ARCHIVE_TOO_LARGE', 'Select fewer files for this archive.')
  const sources = files.map(file => ({ id: file.id, name: file.name, version: sourceVersion(file), digest: file.contentSha256 }))
  await requestVerification(tx, { userId, fileIds: ids })
  return await tx.archiveJob.create({ data: { userId, sources, accountId: first.connectedAccountId, totalBytes,
    expiresAt: new Date(Date.now() + lifetimeMs) } })
}

export async function archiveSources(job: ArchiveJob) {
  const sources = snapshot.parse(job.sources)
  const files = await prisma.file.findMany({ where: { ...eligible(job.userId), provider: 's3', id: { in: sources.map(source => source.id) } } })
  const byId = new Map(files.map(file => [file.id, file]))
  return sources.map(source => {
    const file = byId.get(source.id)
    if (!file || source.version !== sourceVersion(file) || source.name !== file.name ||
      (source.digest !== null && source.digest !== file.contentSha256)) unavailable()
    return file
  })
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
