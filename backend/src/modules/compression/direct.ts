import { GetObjectCommand, ListPartsCommand, UploadPartCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { chunkSize } from './policy.js'
import { conflict, current, inspectSource, type Job } from './provider.js'
import { complete } from './s3-multipart.js'
import { withS3 } from './s3-object.js'
import { leaseWhere, persistPart, session, staged } from './transfer.js'

const MAX_SECONDS = 90
const SECOND_MS = 1000
const MAX_PARTS = 10_000
const offset = z.string().regex(/^(0|[1-9]\d{0,17})$/)
export const directRequest = z.union([
  z.strictObject({ action: z.literal('input') }),
  z.strictObject({ action: z.enum(['part', 'ack']), offset }),
])
type DirectRequest = z.infer<typeof directRequest>
const relay = { direct: false } as const

function lifetime(job: Job) {
  const remaining = (job.leaseExpiresAt?.getTime() ?? 0) - Date.now()
  if (remaining < SECOND_MS) conflict()
  return Math.min(MAX_SECONDS, Math.floor(remaining / SECOND_MS))
}

function approved(signed: string, required: string) {
  const url = new URL(signed)
  const headers = url.searchParams.get('X-Amz-SignedHeaders')?.split(';')
  return url.protocol === 'https:' && !url.username && !url.password &&
    headers?.includes(required)
}

async function directInput(job: Job) {
  const info = await inspectSource(job)
  const expiresIn = lifetime(job)
  const url = await withS3(job.file, async ({ client, bucket }) => await getSignedUrl(client,
    new GetObjectCommand({ Bucket: bucket, Key: info.id, IfMatch: info.etag }),
    { expiresIn, signableHeaders: new Set(['if-match']) },
  )).catch(() => null)
  if (url === null || !approved(url, 'if-match')) return relay
  const changed = await prisma.compressionJob.updateMany({
    where: { ...leaseWhere(job), sourceEtag: job.sourceEtag }, data: { sourceEtag: info.etag },
  })
  if (!changed.count) conflict()
  return { url, etag: info.etag }
}

export async function directTransfer(job: Job, request: DirectRequest) {
  if (job.status !== 'leased') conflict()
  if (job.file.provider !== 's3') return relay
  current(job)
  if (request.action === 'input') return await directInput(job)
  return await directPart(job, request)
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
    const expiresIn = lifetime(job)
    const url = await getSignedUrl(client,
      new UploadPartCommand({ ...part, PartNumber: number, ContentLength: length }),
      { expiresIn, signableHeaders: new Set(['content-length']) },
    ).catch(() => null)
    if (url === null || !approved(url, 'content-length')) return relay
    if (request.action === 'part') return { url }
    // WHY: Only S3 can acknowledge bytes. Never advance the journal from a worker-supplied ETag.
    const listed = await client.send(new ListPartsCommand({ ...part, PartNumberMarker: String(number - 1), MaxParts: 1 })).catch(() => null)
    const uploaded = listed?.Parts?.at(0)
    if (!matchesPart(uploaded, { number, length })) return relay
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
