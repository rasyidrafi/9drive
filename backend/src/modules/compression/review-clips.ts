import { createHash } from 'node:crypto'
import { GetObjectCommand, UploadPartCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import type { CompressionJob, CompressionObject, Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { decryptText, encryptText } from '../../utils/crypto.js'
import { workerTransaction } from '../workers/runtime.js'
import { complete } from './s3-multipart.js'
import { withS3 } from './s3-object.js'
import { conflict, current, inspectVersion, provider, type Job } from './provider.js'
import { hasValue, leaseWhere, reserveSpace } from './transfer.js'
import { uploadedPart } from '../s3/uploaded-part.js'
// WHY: The byte bound is shared with the worker client pre-flight check (compressor/client-protocol re-exports these from failure-codes).
export const clipLimit = 4_194_304
const CLIP_MIN_BYTES = 32
const FTYP_OFFSET = 4
const FTYP = 'ftyp'

export function isClipBytes(bytes: unknown): bytes is Buffer {
  return Buffer.isBuffer(bytes) && bytes.length >= CLIP_MIN_BYTES && bytes.length <= clipLimit &&
    bytes.toString('latin1', FTYP_OFFSET, FTYP_OFFSET + FTYP.length) === FTYP
}
export const clipMime = 'video/mp4'
const KEY_LENGTH = 36
const RETRY_MS = 120_000
const SIGN_SECONDS = 90
const SECOND_MS = 1_000
const FTYP_BYTES = 4
const FIRST_BOX = 4
const FIRST_PART = 1
export type ClipSide = 'original' | 'output'

// WHY: A fresh output key isolates each attempt, even when a job is retried under the same ID.
function clipId(job: CompressionJob, side: ClipSide) {
  return createHash('sha256').update(JSON.stringify([job.userId, job.id, job.objectId, side])).digest('hex').slice(0, KEY_LENGTH)
}

// WHY: The maintenance sweep must not delete a clip while its review is live; the clip object is unreferenced by design.
export function keepClip(row: CompressionObject, job: CompressionJob | null) {
  if (!job || !hasValue(job.objectId) || !['leased', 'review', 'validating'].includes(job.status)) return false
  return row.id === clipId(job, 'original') || row.id === clipId(job, 'output')
}

export async function discardClips(tx: Prisma.TransactionClient, job: CompressionJob) {
  if (job.task !== 'video.compress') return
  await tx.compressionObject.updateMany({ where: { jobId: job.id, userId: job.userId, state: 'clip',
    id: { in: [clipId(job, 'original'), clipId(job, 'output')] } }, data: { state: 'discard', nextCheck: new Date() } })
}

function leaseClip(job: Job) {
  if (job.status !== 'leased' || job.task !== 'video.compress' || !hasValue(job.objectId)) conflict()
}

type ClipSession = { id: string; upload: string; offset: string; parts: string[] }

function clipSession(row: CompressionObject): ClipSession {
  if (!hasValue(row.session)) conflict()
  const state: unknown = JSON.parse(decryptText(row.session))
  if (typeof state !== 'object' || state === null) conflict()
  const { id, upload, offset, parts } = state as ClipSession
  if (typeof id !== 'string' || id !== row.objectId || typeof upload !== 'string' || upload === '' ||
      typeof offset !== 'string' || !Array.isArray(parts)) conflict()
  return { id, upload, offset, parts }
}

export async function planClip(job: Job, { side, sizeBytes }: { side: ClipSide; sizeBytes: bigint }) {
  if (sizeBytes < BigInt(CLIP_MIN_BYTES) || sizeBytes > BigInt(clipLimit)) conflict()
  leaseClip(job)
  const store = current(job)
  const objectId = await store.planId(job.file, clipMime)
  if (!objectId || objectId === job.file.providerFileId || objectId === job.objectId) conflict()
  const accountId = job.file.connectedAccountId
  const size = sizeBytes
  const row = await workerTransaction(async tx => {
    await reserveSpace(tx, { accountId, size })
    if (!await tx.compressionJob.findFirst({ where: leaseWhere(job) })) conflict()
    return await tx.compressionObject.upsert({
      where: { id: clipId(job, side) },
      create: { id: clipId(job, side), jobId: job.id, userId: job.userId, accountId,
        objectId, bytes: size, state: 'clip', nextCheck: new Date(Date.now() + RETRY_MS) },
      update: { objectId, bytes: size, etag: null, session: null, state: 'clip', nextCheck: new Date(Date.now() + RETRY_MS) },
    })
  })
  const state = await store.begin(job.file, { id: row.objectId, size, mime: clipMime })
  const saved = await prisma.compressionObject.updateMany({
    where: { id: row.id, state: 'clip', objectId: row.objectId },
    data: { session: encryptText(JSON.stringify(state)) } })
  if (!saved.count) { await store.abort(job.file, state); conflict() }
  return { ticket: await signPart(job, { state, size }) }
}

async function signPart(job: Job, options: { state: { id: string; upload: string }; size: bigint }) {
  const { state, size } = options
  const remaining = (job.leaseExpiresAt?.getTime() ?? 0) - Date.now()
  if (remaining < SECOND_MS) conflict()
  return await withS3(job.file, async ({ client, bucket }) => await getSignedUrl(client,
    new UploadPartCommand({ Bucket: bucket, Key: state.id, UploadId: state.upload, PartNumber: FIRST_PART, ContentLength: Number(size) }),
    { expiresIn: Math.min(SIGN_SECONDS, Math.floor(remaining / SECOND_MS)), signableHeaders: new Set(['content-length']) }))
}

export async function ackClip(job: Job, side: ClipSide) {
  leaseClip(job)
  const row = await clipRow(job, { side, state: 'clip' })
  const state = clipSession(row)
  const info = await withS3(job.file, async ({ client, bucket }) => {
    const uploaded = await uploadedPart(client, { target: { Bucket: bucket, Key: state.id, UploadId: state.upload }, number: FIRST_PART })
    if (uploaded?.ETag === undefined || uploaded.ETag === '' || uploaded.Size !== Number(row.bytes)) conflict()
    await complete(client, { target: { bucket, key: state.id }, total: row.bytes, state, mime: clipMime, parts: [uploaded.ETag] })
    // WHY: The API never sees clip bytes on the direct PUT path, so verify the MP4 signature from the stored object before serving it.
    const head = await client.send(new GetObjectCommand({ Bucket: bucket, Key: state.id, Range: `bytes=0-${FIRST_BOX + FTYP_BYTES}` }))
    const probe = head.Body ? Buffer.from(await head.Body.transformToByteArray()) : null
    if (probe?.toString('latin1', FIRST_BOX, FIRST_BOX + 'ftyp'.length) !== 'ftyp') conflict()
    return await provider(job.file).inspect(job.file, state.id)
  })
  if (!info || info.size !== row.bytes || !hasValue(info.etag)) conflict()
  await prisma.compressionObject.updateMany({ where: { id: row.id, state: 'clip', objectId: row.objectId },
    data: { session: null, etag: info.etag } })
  return { ok: true as const }
}

async function clipRow(job: Job, options: { side: ClipSide; state: string }) {
  const row = await prisma.compressionObject.findFirst({ where: { id: clipId(job, options.side), accountId: job.file.connectedAccountId,
    jobId: job.id, userId: job.userId, state: options.state } })
  if (!row) conflict()
  return row
}

export async function readClip(job: Job, side: ClipSide) {
  const row = await clipRow(job, { side, state: 'clip' })
  if (!hasValue(row.etag) || row.objectId === job.file.providerFileId ||
    (hasValue(job.objectId) && row.objectId === job.objectId)) conflict()
  const live = await inspectVersion(job.file, { id: row.objectId, etag: row.etag, size: row.bytes })
  if (!live || live.size !== row.bytes || live.etag !== row.etag || live.mimeType !== clipMime) conflict()
  return { id: row.objectId, etag: row.etag, size: row.bytes, mimeType: clipMime, versionId: live.versionId }
}

export async function verifiedClip(job: Job, side: ClipSide) {
  try {
    return await readClip(job, side)
  } catch {
    return null
  }
}
