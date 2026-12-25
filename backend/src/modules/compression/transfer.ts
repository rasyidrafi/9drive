import { release } from './attempt.js'
import type { CompressionJob, CompressionObject } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { decryptText, encryptText } from '../../utils/crypto.js'
import { HttpError } from '../../utils/http-error.js'
import { workerTransaction } from '../workers/runtime.js'
import { s3SpaceHolds } from '../uploads/s3-multipart.js'
import { current, conflict, inspectSource, inspectOutput, type Session, type Job } from './provider.js'
import { chunkSize, reviewPeriod, savesEnough } from './policy.js'
import { validate, type Asset } from './validate.js'

export function leaseWhere(job: CompressionJob) {
  if (!job.workerId || !job.leaseHash) conflict()
  return { id: job.id, status: job.status, leaseHash: job.leaseHash, workerId: job.workerId,
    leaseExpiresAt: { gt: new Date() }, objectId: job.objectId }
}
export function session(row: CompressionObject): Session {
  if (!row.session) conflict()
  const state: Session = JSON.parse(decryptText(row.session))
  if (state.id !== row.objectId) conflict()
  return state
}
async function staged(job: Job) {
  if (!job.objectId || job.status !== 'leased') conflict()
  const row = await prisma.compressionObject.findFirst({ where: { accountId: job.file.connectedAccountId,
    objectId: job.objectId, jobId: job.id, state: 'uploading' } })
  if (!row) conflict()
  return row
}
export async function openUpload(job: Job, size: bigint, mime: string, sha256: string) {
  if (job.status !== 'leased' || !job.sourceEtag || !savesEnough(job.originalBytes, size) ||
    mime !== (job.task === 'image.compress' ? 'image/webp' : 'video/mp4')) conflict()
  if (job.objectId) {
    if (job.outputBytes !== size || job.sha256 !== sha256 || job.outputMime !== mime) conflict()
    return session(await staged(job)).offset
  }
  const store = current(job)
  const accountId = job.file.connectedAccountId
  const objectId = await store.planId(job.file, mime)
  if (!objectId || objectId === job.file.providerFileId) conflict()
  const row = await workerTransaction(async tx => {
    await tx.$queryRaw`SELECT id FROM storage_accounts WHERE connected_account_id = ${accountId} FOR UPDATE`
    const storage = await tx.storageAccount.findUnique({ where: { connectedAccountId: accountId } })
    const held = await tx.compressionObject.aggregate({ where: { accountId, state: { in: ['uploading', 'staged', 'promote'] } }, _sum: { bytes: true } })
    const uploads = await tx.uploadSession.aggregate({ where: { targetConnectedAccountId: accountId, ...s3SpaceHolds() }, _sum: { sizeBytes: true } })
    if (!storage || (storage.totalBytes !== null && (storage.availableBytes === null ||
      storage.availableBytes < size + (held._sum.bytes ?? 0n) + (uploads._sum.sizeBytes ?? 0n)))) {
      throw new HttpError(409, 'INSUFFICIENT_STORAGE', 'Not enough temporary storage.')
    }
    const changed = await tx.compressionJob.updateMany({ where: leaseWhere(job), data: { objectId, outputBytes: size, outputMime: mime, sha256 } })
    if (!changed.count) conflict()
    return tx.compressionObject.create({ data: { accountId, jobId: job.id, userId: job.userId, objectId, bytes: size, state: 'uploading' } })
  })
  const state = await store.begin(job.file, objectId, size, mime)
  const saved = await prisma.compressionObject.updateMany({ where: { id: row.id, state: 'uploading', session: null },
    data: { session: encryptText(JSON.stringify(state)) } })
  if (!saved.count) { await store.abort(job.file, state); conflict() }
  return state.offset
}

export async function appendChunk(job: Job, range: string, chunk: Buffer) {
  const row = await staged(job)
  const state = session(row)
  const start = BigInt(state.offset)
  const total = row.bytes
  if (!Buffer.isBuffer(chunk) || !job.outputMime || !chunk.length || chunk.length > chunkSize ||
    range !== `bytes ${start}-${start + BigInt(chunk.length) - 1n}/${total}` ||
    BigInt(chunk.length) !== (total - start > BigInt(chunkSize) ? BigInt(chunkSize) : total - start)) conflict()
  const next = await current(job).append(job.file, state, chunk, total, job.outputMime)
  if (next.id !== row.objectId || BigInt(next.offset) < start || BigInt(next.offset) > start + BigInt(chunk.length)) conflict()
  const completed = BigInt(next.offset) === total ? await inspectOutput(job) : null
  await workerTransaction(async tx => {
    if (!await tx.compressionJob.findFirst({ where: leaseWhere(job) })) conflict()
    const saved = await tx.compressionObject.updateMany({ where: { id: row.id, state: 'uploading', session: row.session },
      data: { session: encryptText(JSON.stringify(next)), etag: completed?.etag } })
    if (!saved.count) conflict()
  })
  return next.offset
}

export async function finish(job: Job, signal: AbortSignal, recheck: () => Promise<Job>) {
  const row = await staged(job)
  if (!job.sha256 || !job.sourceEtag || !job.outputBytes || !savesEnough(job.originalBytes, job.outputBytes) ||
    BigInt(session(row).offset) !== job.outputBytes) conflict()
  const result = await prisma.compressionJob.updateMany({ where: leaseWhere(job), data: { status: 'validating' } })
  if (!result.count) conflict()
  const store = current(job)
  const original = await inspectSource(job)
  const output = await inspectOutput(job)
  if (row.etag !== output.etag) conflict()
  const asset = (info: typeof output, mimeType: string): Asset => ({ size: info.size, mimeType,
    open: (start, end) => store.read(job.file, info.id, start, end, info.etag) })
  await validate(asset(original, job.mimeType), asset(output, output.mimeType), job.sha256, signal)
  signal.throwIfAborted()
  const live = await recheck()
  if ((await inspectSource(live)).etag !== original.etag || (await inspectOutput(live)).etag !== output.etag) conflict()
  if (live.status !== 'validating' || live.objectId !== row.objectId) conflict()
  await workerTransaction(async tx => {
    const changed = await tx.compressionJob.updateMany({ where: leaseWhere(live), data: { status: 'review', ...release,
      outputEtag: output.etag, expiresAt: new Date(Date.now() + reviewPeriod) } })
    if (!changed.count) conflict()
    const saved = await tx.compressionObject.updateMany({ where: { id: row.id, state: 'uploading', session: row.session },
      data: { state: 'staged', session: null, etag: output.etag } })
    if (!saved.count) conflict()
  })
}
