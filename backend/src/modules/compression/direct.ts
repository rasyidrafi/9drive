import { GetObjectCommand, ListPartsCommand, UploadPartCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { sourceCondition } from '../s3/source-condition.js'
import { signedStorageUrl } from '../s3/direct-requirements.js'
import { HTTP } from '../../utils/http-status.js'
import { chunkSize } from './policy.js'
import { conflict, current, inspectOutput, inspectSource, type Job } from './provider.js'
import { complete } from './s3-multipart.js'
import { withS3 } from './s3-object.js'
import { completedDigest, leaseWhere, persistPart, session, staged } from './transfer.js'

const MAX_SECONDS = 90
const SECOND_MS = 1000
const MAX_PARTS = 10_000
const offset = z.string().regex(/^(0|[1-9]\d{0,17})$/)
export const directRequest = z.union([
  z.strictObject({ action: z.literal('input') }),
  z.strictObject({ action: z.literal('verify') }),
  z.strictObject({ action: z.enum(['part', 'ack']), offset }),
])
type DirectRequest = z.infer<typeof directRequest>
function unavailable(): never {
  throw new HttpError(HTTP.SERVICE_UNAVAILABLE, 'COMPRESSION_DIRECT_UNAVAILABLE', 'Direct S3 transfer is unavailable.')
}

function signingWindow(job: Job) {
  const signingDate = new Date()
  const remaining = (job.leaseExpiresAt?.getTime() ?? 0) - signingDate.getTime()
  if (remaining < SECOND_MS) conflict()
  return { signingDate, expiresIn: Math.min(MAX_SECONDS, Math.floor(remaining / SECOND_MS)) }
}

function approved(signed: string, required: string) {
  const url = signedStorageUrl(signed)
  const headers = url.searchParams.get('X-Amz-SignedHeaders')?.split(';')
  return headers?.includes(required)
}

async function directInput(job: Job) {
  const info = await inspectSource(job)
  const condition = sourceCondition(info.etag)
  const url = await withS3(job.file, async ({ client, bucket }) => await getSignedUrl(client,
    new GetObjectCommand({ Bucket: bucket, Key: info.id, VersionId: info.versionId, ...condition.command }),
    { ...signingWindow(job), signableHeaders: new Set([condition.header]) },
  )).catch(() => null)
  if (url === null || !approved(url, condition.header)) return unavailable()
  const changed = await prisma.compressionJob.updateMany({
    where: { ...leaseWhere(job), sourceEtag: job.sourceEtag }, data: { sourceEtag: info.etag },
  })
  if (!changed.count) conflict()
  return { url, ...condition.ticket }
}

export async function directTransfer(job: Job, request: DirectRequest) {
  if (job.status !== 'leased') conflict()
  if (job.file.provider !== 's3') return unavailable()
  current(job)
  if (request.action === 'input') return await directInput(job)
  if (request.action === 'verify') return await directVerification(job)
  return await directPart(job, request)
}

async function directVerification(job: Job) {
  const row = await staged(job)
  const sha256 = completedDigest(job, row)
  const output = await inspectOutput(job)
  if (row.etag === null || row.etag === '' || row.etag !== output.etag || output.size !== row.bytes || row.bytes !== job.outputBytes ||
    output.id !== row.objectId || output.id === job.file.providerFileId) conflict()
  const url = await withS3(job.file, async ({ client, bucket }) => await getSignedUrl(client,
    new GetObjectCommand({ Bucket: bucket, Key: output.id, VersionId: output.versionId, IfMatch: output.etag }),
    { ...signingWindow(job), signableHeaders: new Set(['if-match']) },
  )).catch(() => null)
  if (url === null || !approved(url, 'if-match')) return unavailable()
  return { url, etag: output.etag, sizeBytes: String(row.bytes), sha256 }
}

async function directPart(job: Job, request: Extract<DirectRequest, { offset: string }>) {
  const row = await staged(job)
  const state = session(row)
  const start = BigInt(state.offset)
  const mime = job.outputMime
  const number = state.parts.length + 1
  if (mime === null || !state.upload || state.id === job.file.providerFileId || row.bytes !== job.outputBytes ||
    request.offset !== state.offset || start !== BigInt(state.parts.length * chunkSize) ||
    start >= row.bytes || number > MAX_PARTS) conflict()
  const length = Math.min(chunkSize, Number(row.bytes - start))
  const next = start + BigInt(length)
  return await withS3(job.file, async ({ client, bucket }) => {
    const part = { Bucket: bucket, Key: state.id, UploadId: state.upload }
    const url = await getSignedUrl(client,
      new UploadPartCommand({ ...part, PartNumber: number, ContentLength: length }),
      { ...signingWindow(job), signableHeaders: new Set(['content-length']) },
    ).catch(() => null)
    if (url === null || !approved(url, 'content-length')) return unavailable()
    if (request.action === 'part') return { url }
    // WHY: Only S3 can acknowledge bytes. Never advance the journal from a worker-supplied ETag.
    const listed = await client.send(new ListPartsCommand({ ...part, PartNumberMarker: String(number - 1), MaxParts: 1 })).catch(() => null)
    const uploaded = listed?.Parts?.at(0)
    if (!matchesPart(uploaded, { number, length })) return unavailable()
    const parts = [...state.parts, uploaded.ETag]
    if (next === row.bytes) await complete(client, {
      target: { bucket, key: state.id }, total: row.bytes, state, parts, mime,
    })
    return { offset: await persistPart(job, { row, next: { ...state, parts, offset: String(next) } }) }
  })
}

function matchesPart(part: { ETag?: string; PartNumber?: number; Size?: number } | undefined,
  expected: { number: number; length: number }): part is { ETag: string } {
  return part !== undefined && typeof part.ETag === 'string' && part.ETag !== '' &&
    part.PartNumber === expected.number && part.Size === expected.length
}
