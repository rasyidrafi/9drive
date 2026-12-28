import { HTTP } from '../../utils/http-status.js'
import type { CompressionJob, CompressionObject, Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { decryptText, encryptText } from '../../utils/crypto.js'
import { HttpError } from '../../utils/http-error.js'
import { tokenHash, workerTransaction } from '../workers/runtime.js'
import { s3SpaceHolds } from '../uploads/s3-multipart.js'
import { current, conflict, inspectSource, inspectOutput, type Session, type Job } from './provider.js'
import { acceptsOutput, chunkSize, reviewPeriod, savesEnough } from './policy.js'
import { validate, type Asset } from './validate.js'

const EMPTY_BYTES = 0n
const INCLUSIVE_RANGE_ADJUSTMENT = 1n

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
  if (job.status !== 'leased' || !hasValue(job.sourceEtag) || !savesEnough(job.originalBytes, size) ||
    !acceptsOutput(job.task, mime)) conflict()
}

async function resumeUpload(job: Job, { size, mime, sha256 }: OutputDeclaration) {
  if (job.outputBytes !== size || job.sha256 !== sha256 || job.outputMime !== mime) conflict()
  return session(await staged(job)).offset
}

export async function openUpload(job: Job, declaration: OutputDeclaration) {
  checkDeclaration(job, declaration)
  if (hasValue(job.objectId)) return await resumeUpload(job, declaration)
  const { size, mime } = declaration
  const store = current(job)
  const objectId = await store.planId(job.file, mime)
  if (!objectId || objectId === job.file.providerFileId) conflict()
  const row = await reserveOutput(job, { ...declaration, objectId })
  const state = await store.begin(job.file, { id: objectId, size, mime })
  const saved = await prisma.compressionObject.updateMany({ where: { id: row.id, state: 'uploading', session: null },
    data: { session: encryptText(JSON.stringify(state)) } })
  if (!saved.count) { await store.abort(job.file, state); conflict() }
  return state.offset
}

async function reserveOutput(job: Job, { objectId, size, mime, sha256 }: OutputDeclaration & { objectId: string }) {
  const accountId = job.file.connectedAccountId
  return await workerTransaction(async tx => {
    await tx.$queryRaw`SELECT id FROM storage_accounts WHERE connected_account_id = ${accountId} FOR UPDATE`
    const storage = await tx.storageAccount.findUnique({ where: { connectedAccountId: accountId } })
    const held = await tx.compressionObject.aggregate({ where: { accountId, state: { in: ['uploading', 'staged', 'promote'] } }, _sum: { bytes: true } })
    const uploads = await tx.uploadSession.aggregate({ where: { targetConnectedAccountId: accountId, ...s3SpaceHolds() }, _sum: { sizeBytes: true } })
    if (!storage || (storage.totalBytes !== null && (storage.availableBytes === null ||
      storage.availableBytes < size + (held._sum.bytes ?? EMPTY_BYTES) + (uploads._sum.sizeBytes ?? EMPTY_BYTES)))) {
      throw new HttpError(HTTP.CONFLICT, 'INSUFFICIENT_STORAGE', 'Not enough temporary storage.')
    }
    const changed = await tx.compressionJob.updateMany({ where: leaseWhere(job), data: { objectId, outputBytes: size, outputMime: mime, sha256 } })
    if (!changed.count) conflict()
    return await tx.compressionObject.create({ data: { accountId, jobId: job.id, userId: job.userId, objectId, bytes: size, state: 'uploading' } })
  })
}

function validChunk(chunk: Buffer, { range, start, total }: { range: string; start: bigint; total: bigint }): boolean {
  if (chunk.length === 0 || chunk.length > chunkSize) return false
  const length = BigInt(chunk.length)
  const inclusiveEnd = start + length - INCLUSIVE_RANGE_ADJUSTMENT
  const remaining = total - start
  return range === `bytes ${start}-${inclusiveEnd}/${total}` &&
    length === (remaining > BigInt(chunkSize) ? BigInt(chunkSize) : remaining)
}

export async function appendChunk(job: Job, { range, chunk }: { range: string; chunk: unknown }) {
  const row = await staged(job)
  const state = session(row)
  const start = BigInt(state.offset)
  const total = row.bytes
  if (!hasValue(job.outputMime) || !Buffer.isBuffer(chunk) || !validChunk(chunk, { range, start, total })) conflict()
  const next = await current(job).append(job.file, { state, chunk, total, mime: job.outputMime })
  if (next.id !== row.objectId || BigInt(next.offset) < start || BigInt(next.offset) > start + BigInt(chunk.length)) conflict()
  return await persistPart(job, { row, next })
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
  if (!hasValue(job.sha256) || !hasValue(job.sourceEtag) || job.outputBytes === null || !savesEnough(job.originalBytes, job.outputBytes) ||
    BigInt(session(row).offset) !== job.outputBytes) conflict()
  return job.sha256
}

// WHY: Release the lease atomically with either the validation queue or the trusted review record.
export async function handoff(job: Job, { normalized, trusted }: { normalized: boolean; trusted?: boolean }) {
  const row = await staged(job)
  completedDigest(job, row)
  if (trusted) {
    if (job.status !== 'leased' || !hasValue(row.etag) || row.bytes !== job.outputBytes) conflict()
    return await stageForReview(job, { row, etag: row.etag, where: leaseWhere(job), trusted: { normalized } })
  }
  const result = await prisma.compressionJob.updateMany({ where: leaseWhere(job), data: {
    status: 'validating', processingFinishedAt: new Date(), normalized,
    ...(normalized ? { mode: 'review' } : {}),
    leaseExpiresAt: null,
  } })
  if (!result.count) conflict()
}

export function validationWhere(job: Job, lease: string): Prisma.CompressionJobWhereInput {
  if (!hasValue(job.objectId)) conflict()
  return { id: job.id, status: job.status, validationLeaseHash: tokenHash(lease),
    validationLeaseExpiresAt: { gt: new Date() }, objectId: job.objectId }
}

// DESIGN: The validation lease fences the trusted worker; the compression worker is already gone.
export async function validateAndStage(job: Job, { lease, signal }: { lease: string; signal: AbortSignal }) {
  const row = await staged(job)
  const sha256 = completedDigest(job, row)
  const store = current(job)
  const original = await inspectSource(job)
  const output = await inspectOutput(job)
  if (row.etag !== output.etag) conflict()
  const asset = (info: typeof output, mimeType: string): Asset => ({ size: info.size, mimeType,
    open: (start, end) => store.read(job.file, { id: info.id, start, end, etag: info.etag }) })
  await validate({ source: asset(original, job.mimeType), output: asset(output, output.mimeType),
    expectedHash: sha256, signal, normalized: job.normalized })
  signal.throwIfAborted()
  const live = await prisma.compressionJob.findUnique({ where: { id: job.id }, include: { file: { include: { connectedAccount: true } } } })
  if (!live) conflict()
  if ((await inspectSource(live)).etag !== original.etag || (await inspectOutput(live)).etag !== output.etag) conflict()
  if (live.status !== 'validating' || live.objectId !== row.objectId) conflict()
  await stageForReview(live, { row, etag: output.etag, where: validationWhere(live, lease) })
}

async function stageForReview(live: Job, { row, etag, where, trusted }: {
  row: CompressionObject; etag: string; where: Prisma.CompressionJobWhereInput; trusted?: { normalized: boolean }
}) {
  await workerTransaction(async tx => {
    const changed = await tx.compressionJob.updateMany({ where: { ...where,
      file: { userId: live.userId, status: 'active', deletedAt: null, user: { status: 'active' } },
    }, data: { status: 'review',
      ...(trusted ? { normalized: trusted.normalized, mode: 'review', processingFinishedAt: new Date() } : {}),
      leaseExpiresAt: null, validationLeaseHash: null, validationLeaseExpiresAt: null,
      outputEtag: etag, expiresAt: new Date(Date.now() + reviewPeriod) } })
    if (!changed.count) conflict()
    const saved = await tx.compressionObject.updateMany({ where: { id: row.id, state: 'uploading', session: row.session },
      data: { state: 'staged', session: null, etag } })
    if (!saved.count) conflict()
  })
}
