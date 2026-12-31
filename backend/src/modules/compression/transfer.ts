import { HTTP } from '../../utils/http-status.js'
import type { CompressionJob, CompressionObject, Prisma } from '@prisma/client'
import { compressionHolds } from '../s3/quota-holds.js'
import { prisma } from '../../config/prisma.js'
import { decryptText, encryptText } from '../../utils/crypto.js'
import { HttpError } from '../../utils/http-error.js'
import { workerTransaction } from '../workers/runtime.js'
import { s3SpaceHolds } from '../uploads/s3-multipart.js'
import { current, conflict, inspectOutput, type Session, type Job } from './provider.js'
import { acceptsOutput, acceptsOutputSize } from './policy.js'

const EMPTY_BYTES = 0n

export function leaseWhere(job: CompressionJob) {
  if (!hasValue(job.workerId) || !hasValue(job.leaseHash)) conflict()
  return { id: job.id, status: job.status, leaseHash: job.leaseHash, workerId: job.workerId,
    leaseExpiresAt: { gt: new Date() }, objectId: job.objectId }
}
export function hasValue(value: string | null | undefined): value is string {
  return value != null && value !== ''
}
export function session(row: CompressionObject): Session {
  if (!hasValue(row.session)) conflict()
  const state: unknown = JSON.parse(decryptText(row.session))
  if (typeof state !== 'object' || state === null) conflict()
  const { id, upload, offset, parts } = state as Record<string, unknown>
  if (typeof id !== 'string' || id !== row.objectId || typeof upload !== 'string' || typeof offset !== 'string' ||
      !Array.isArray(parts) || !parts.every((part: unknown): part is string => typeof part === 'string')) conflict()
  return { id, upload, offset, parts }
}
export async function staged(job: Job) {
  if (!hasValue(job.objectId) || (job.status !== 'leased' && job.status !== 'validating')) conflict()
  const row = await prisma.compressionObject.findFirst({ where: { accountId: job.file.connectedAccountId,
    objectId: job.objectId, jobId: job.id, state: 'uploading' } })
  if (!row) conflict()
  return row
}
type OutputDeclaration = { size: bigint; mime: string; sha256: string }

function checkDeclaration(job: Job, { size, mime }: OutputDeclaration): void {
  if (job.status !== 'leased' || !hasValue(job.sourceEtag) || !acceptsOutputSize({ task: job.task, input: job.originalBytes, output: size }) ||
    !acceptsOutput(job.task, mime)) conflict()
}

async function resumeUpload(job: Job, { size, mime, sha256 }: OutputDeclaration) {
  if (job.outputBytes !== size || job.sha256 !== sha256 || job.outputMime !== mime) conflict()
  // WHY: A preserved finishing retry reaches here with offset == total;
  // WHY: the multipart is already complete, so verification is the only
  // WHY: remaining step. completedDigest enforces the same invariant.
  return session(await staged(job)).offset
}

export async function openUpload(job: Job, declaration: OutputDeclaration) {
  checkDeclaration(job, declaration)
  const store = current(job)
  if (hasValue(job.objectId)) return await resumeUpload(job, declaration)
  const { size, mime } = declaration
  const objectId = await store.planId(job.file, mime)
  if (!objectId || objectId === job.file.providerFileId) conflict()
  const row = await reserveOutput(job, { ...declaration, objectId })
  const state = await store.begin(job.file, { id: objectId, size, mime })
  const saved = await prisma.compressionObject.updateMany({ where: { id: row.id, state: 'uploading', session: null },
    data: { session: encryptText(JSON.stringify(state)) } })
  if (!saved.count) { await store.abort(job.file, state); conflict() }
  return state.offset
}

export async function reserveSpace(tx: Prisma.TransactionClient, { accountId, size }: { accountId: string; size: bigint }) {
  await tx.$queryRaw`SELECT id FROM storage_accounts WHERE connected_account_id = ${accountId} FOR UPDATE`
  const storage = await tx.storageAccount.findUnique({ where: { connectedAccountId: accountId } })
  const held = await tx.compressionObject.aggregate({ where: { accountId, ...compressionHolds() }, _sum: { bytes: true } })
  const uploads = await tx.uploadSession.aggregate({ where: { targetConnectedAccountId: accountId, ...s3SpaceHolds() }, _sum: { sizeBytes: true } })
  if (!storage || (storage.totalBytes !== null && (storage.availableBytes === null ||
    storage.availableBytes < size + (held._sum.bytes ?? EMPTY_BYTES) + (uploads._sum.sizeBytes ?? EMPTY_BYTES)))) {
    throw new HttpError(HTTP.CONFLICT, 'INSUFFICIENT_STORAGE', 'Not enough temporary storage.')
  }
}

async function reserveOutput(job: Job, { objectId, size, mime, sha256 }: OutputDeclaration & { objectId: string }) {
  const accountId = job.file.connectedAccountId
  return await workerTransaction(async tx => {
    await reserveSpace(tx, { accountId, size })
    const changed = await tx.compressionJob.updateMany({ where: leaseWhere(job), data: { objectId, outputBytes: size, outputMime: mime, sha256 } })
    if (!changed.count) conflict()
    return await tx.compressionObject.create({ data: { accountId, jobId: job.id, userId: job.userId, objectId, bytes: size, state: 'uploading' } })
  })
}

export async function persistPart(job: Job, { row, next }: { row: CompressionObject; next: Session }) {
  const total = row.bytes
  const completed = BigInt(next.offset) === total ? await inspectOutput(job) : null
  await workerTransaction(async tx => {
    if (!await tx.compressionJob.findFirst({ where: leaseWhere(job) })) conflict()
    const saved = await tx.compressionObject.updateMany({ where: { id: row.id, state: 'uploading', session: row.session },
      data: { session: encryptText(JSON.stringify(next)), etag: completed?.etag } })
    if (!saved.count) conflict()
  })
  return next.offset
}

export function completedDigest(job: Job, row: CompressionObject): string {
  if (!hasValue(job.sha256) || !hasValue(job.sourceEtag) || job.outputBytes === null || !acceptsOutputSize({ task: job.task, input: job.originalBytes, output: job.outputBytes }) ||
    BigInt(session(row).offset) !== job.outputBytes) conflict()
  return job.sha256
}

// WHY: Fail-closed probe for endAttempt: true only when the journal row
// WHY: proves the multipart finished (offset == outputBytes, same invariant
// WHY: completedDigest enforces without relaxing it). Any read/parse error,
// WHY: missing declaration, or mismatch returns false so callers fall back to
// WHY: the ordinary reset+detach path.
export async function finishedUpload(job: CompressionJob): Promise<boolean> {
  try {
    if (!hasValue(job.objectId) || job.outputBytes === null || !hasValue(job.sha256)) return false
    if (job.status !== 'leased' && job.status !== 'validating') return false
    const row = await prisma.compressionObject.findFirst({ where: { objectId: job.objectId, jobId: job.id, state: 'uploading' } })
    if (!row) return false
    return BigInt(session(row).offset) === job.outputBytes
  } catch {
    return false
  }
}
