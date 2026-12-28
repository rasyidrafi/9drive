import { createHash } from 'node:crypto'
import type { CompressionJob, CompressionObject, Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { encryptText } from '../../utils/crypto.js'
import { workerTransaction } from '../workers/runtime.js'
import { conflict, current, type Job } from './provider.js'
import { hasValue, leaseWhere, reserveSpace } from './transfer.js'

export const clipLimit = 4_194_304
const MIME = 'video/mp4'
const KEY_LENGTH = 36
const BOX_HEADER = 4
const MIN_BYTES = 32
const RETRY_MS = 120_000
type ClipSide = 'original' | 'output'

// WHY: A fresh output key isolates each attempt, even when a job is retried under the same ID.
function clipId(job: CompressionJob, side: ClipSide) {
  return createHash('sha256').update(JSON.stringify([job.userId, job.id, job.objectId, side])).digest('hex').slice(0, KEY_LENGTH)
}

export function keepClip(row: CompressionObject, job: CompressionJob | null) {
  if (!job || !hasValue(job.objectId) || !['leased', 'review', 'validating'].includes(job.status)) return false
  return row.id === clipId(job, 'original') || row.id === clipId(job, 'output')
}

export async function discardClips(tx: Prisma.TransactionClient, job: CompressionJob) {
  if (job.task !== 'video.compress') return
  await tx.compressionObject.updateMany({ where: { jobId: job.id, userId: job.userId, state: 'clip',
    id: { in: [clipId(job, 'original'), clipId(job, 'output')] } }, data: { state: 'discard', nextCheck: new Date() } })
}

async function reserveClip(job: Job, options: { side: ClipSide; objectId: string; bytes: bigint }) {
  const accountId = job.file.connectedAccountId
  return await workerTransaction(async tx => {
    await reserveSpace(tx, { accountId, size: options.bytes })
    if (!await tx.compressionJob.findFirst({ where: leaseWhere(job) })) conflict()
    return await tx.compressionObject.create({ data: { id: clipId(job, options.side), jobId: job.id, userId: job.userId,
      accountId, objectId: options.objectId, bytes: options.bytes, state: 'clip', nextCheck: new Date(Date.now() + RETRY_MS) } })
  })
}

function validateClip(job: Job, bytes: unknown): asserts bytes is Buffer {
  if (job.status !== 'leased' || !hasValue(job.objectId) || job.task !== 'video.compress') conflict()
  if (!Buffer.isBuffer(bytes) || bytes.length < MIN_BYTES || bytes.length > clipLimit ||
      bytes.toString('latin1', BOX_HEADER, BOX_HEADER + 'ftyp'.length) !== 'ftyp') conflict()
}

export async function saveClip(job: Job, { side, bytes }: { side: ClipSide; bytes: unknown }) {
  validateClip(job, bytes)
  const store = current(job)
  const objectId = await store.planId(job.file, MIME)
  if (!objectId || objectId === job.file.providerFileId || objectId === job.objectId) conflict()
  const row = await reserveClip(job, { side, objectId, bytes: BigInt(bytes.length) })
  const state = await store.begin(job.file, { id: objectId, size: row.bytes, mime: MIME })
  const where = { id: row.id, state: 'clip' }
  const saved = await prisma.compressionObject.updateMany({ where, data: { session: encryptText(JSON.stringify(state)) } })
  if (!saved.count) { await store.abort(job.file, state); conflict() }
  await store.append(job.file, { state, chunk: bytes, total: row.bytes, mime: MIME })
  const info = await store.inspect(job.file, objectId)
  if (!info || info.size !== row.bytes || !hasValue(info.etag)) conflict()
  await prisma.compressionObject.update({ where: { id: row.id }, data: { session: null, etag: info.etag } })
}

export async function readClip(job: Job, side: ClipSide) {
  const row = await prisma.compressionObject.findFirst({ where: { id: clipId(job, side), accountId: job.file.connectedAccountId,
    jobId: job.id, userId: job.userId, state: 'clip' } })
  if (!row || !hasValue(row.etag) || row.objectId === job.objectId || row.objectId === job.file.providerFileId) conflict()
  return { id: row.objectId, etag: row.etag, size: row.bytes, mimeType: MIME, checksum: '' }
}
