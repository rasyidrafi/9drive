import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand,
  ListPartsCommand, type Part, type S3Client, UploadPartCommand,
} from '@aws-sdk/client-s3'
import { recoveryDirectUrl } from './direct-url.js'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'

const partSize = 16_777_216
const maxParts = 10_000
const sha256 = /^[a-f0-9]{64}$/

type PartRequest = { number: number; bytes: number; digest: string; total: number; mime: string; outputDigest: string }
type FinishRequest = { bytes: number; digest: string; mime: string }

function validPartSize(request: PartRequest, maxBytes: number): boolean {
  const { total, number, bytes } = request
  return validTotal(total, maxBytes) &&
    Number.isSafeInteger(number) && number <= maxParts && Number.isSafeInteger(bytes) && bytes >= 1 &&
    bytes === Math.min(partSize, total - (number - 1) * partSize)
}

function validTotal(total: number, maxBytes: number): boolean {
  return Number.isSafeInteger(maxBytes) && maxBytes >= 1 && Number.isSafeInteger(total) && total >= 1 && total <= maxBytes && total <= maxParts * partSize
}

function validPartMetadata(request: PartRequest, first: PartRequest | undefined): boolean {
  return sha256.test(request.digest) && sha256.test(request.outputDigest) && typeof request.mime === 'string' && request.mime.length > 0 &&
    (first === undefined || (request.total === first.total && request.mime === first.mime && request.outputDigest === first.outputDigest))
}

function completedPart(uploaded: Part, expected: PartRequest | undefined) {
  if (expected === undefined) throw new Error('Multipart part mismatch')
  const checksum = Buffer.from(expected.digest, 'hex').toString('base64')
  if (uploaded.PartNumber !== expected.number || uploaded.Size !== expected.bytes ||
    (uploaded.ChecksumSHA256 !== undefined && uploaded.ChecksumSHA256 !== checksum) || uploaded.ETag === undefined || uploaded.ETag === '') throw new Error('Multipart part mismatch')
  return { PartNumber: expected.number, ETag: uploaded.ETag, ChecksumSHA256: uploaded.ChecksumSHA256 }
}

function validCompletion(request: FinishRequest, parts: PartRequest[]): boolean {
  const first = parts.at(0)
  return first !== undefined && request.bytes === first.total && request.digest === first.outputDigest &&
    request.mime === first.mime && parts.length === Math.ceil(first.total / partSize)
}

function requireSignedHeaders(url: string) {
  const signedHeaders = recoveryDirectUrl(url).searchParams.get('X-Amz-SignedHeaders')?.split(';') ?? []
  if (!signedHeaders.includes('content-length') || !signedHeaders.includes('x-amz-checksum-sha256')) throw new Error('Multipart headers are not signed')
}

function nextMarker(value: string | undefined, marker: string | undefined) {
  if (value === undefined || value === '' || value === marker) throw new Error('Invalid multipart pagination')
  return value
}

export function directMultipart(options: { client: S3Client; bucket: string; key: string; signal: AbortSignal; maxBytes: number }) {
  const { client, bucket, key, signal, maxBytes } = options
  const target = { Bucket: bucket, Key: key }
  const parts: PartRequest[] = []
  let uploadId: string | undefined
  let finished = false
  let cancelled = false
  let busy = false
  let pending: Promise<unknown> | undefined
  let aborting: Promise<void> | undefined

  function ensureActive() {
    if (cancelled || finished || signal.aborted) throw new Error('Multipart upload is not active')
  }

  async function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    ensureActive()
    if (busy) throw new Error('Multipart upload is busy')
    busy = true
    const operation = fn()
    pending = operation
    try { return await operation } finally { busy = false; pending = undefined }
  }

  async function part(request: PartRequest): Promise<{ url: string; headers: Record<string, string> }> {
    return await exclusive(async () => {
      const { number, bytes, digest, mime, outputDigest } = request
      if (!validPartSize(request, maxBytes) || number !== parts.length + 1 || !validPartMetadata(request, parts.at(0))) {
        throw new Error('Invalid multipart part')
      }
      if (uploadId === undefined) {
        const created = await client.send(new CreateMultipartUploadCommand({
          ...target, ContentType: mime, Metadata: { sha256: outputDigest }, ChecksumAlgorithm: 'SHA256',
        }), { abortSignal: signal })
        if (created.UploadId === undefined || created.UploadId === '') throw new Error('Missing multipart upload ID')
        uploadId = created.UploadId
      }
      ensureActive()
      const checksum = Buffer.from(digest, 'hex').toString('base64')
      const url = await getSignedUrl(client, new UploadPartCommand({
        ...target, UploadId: uploadId, PartNumber: number, ContentLength: bytes, ChecksumSHA256: checksum,
      }), { expiresIn: 40, signableHeaders: new Set(['content-length', 'x-amz-checksum-sha256']), unhoistableHeaders: new Set(['x-amz-checksum-sha256']) })
      ensureActive()
      requireSignedHeaders(url)
      parts.push({ ...request })
      return { url, headers: { 'content-length': String(bytes), 'x-amz-checksum-sha256': checksum } }
    })
  }

  async function finish(request: FinishRequest): Promise<void> {
    await exclusive(async () => {
      if (uploadId === undefined || !validCompletion(request, parts)) throw new Error('Invalid multipart completion')
      const completed: ReturnType<typeof completedPart>[] = []
      let marker: string | undefined
      for (;;) {
        const page = await client.send(new ListPartsCommand({ ...target, UploadId: uploadId, PartNumberMarker: marker }), { abortSignal: signal })
        ensureActive()
        for (const uploaded of page.Parts ?? []) {
          completed.push(completedPart(uploaded, parts.at(completed.length)))
        }
        if (page.IsTruncated !== true) break
        marker = nextMarker(page.NextPartNumberMarker, marker)
      }
      if (completed.length !== parts.length) throw new Error('Missing multipart parts')
      ensureActive()
      await client.send(new CompleteMultipartUploadCommand({
        ...target, UploadId: uploadId, MultipartUpload: { Parts: completed }, IfNoneMatch: '*',
      }), { abortSignal: signal })
      finished = true
    })
  }

  function abort(): Promise<void> {
    cancelled = true
    if (aborting !== undefined) return aborting
    aborting = (async () => {
      if (pending !== undefined) await pending.catch(() => undefined)
      if (!finished && uploadId !== undefined) {
        await client.send(new AbortMultipartUploadCommand({ ...target, UploadId: uploadId }))
        uploadId = undefined
      }
    })().finally(() => { aborting = undefined })
    return aborting
  }

  return { part, finish, abort }
}
