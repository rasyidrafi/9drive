import { createHash } from 'node:crypto'
import { GetObjectCommand } from '@aws-sdk/client-s3'
import type { ConnectedAccount, File } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HTTP } from '../../utils/http-status.js'
import { normalizeHeaders } from '../files/stream-google-file.js'
import { getAuthedGoogleClient } from '../google/google.service.js'
import { abortable } from '../media-frames/abortable.js'
import type { ReadRange } from '../media-frames/sample.js'
import { createS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'
import {
  MAX_STILL_BYTES,
  tooLarge,
  unavailable,
  unsupported,
} from './still-preview-render.js'

export type FileWithAccount = File & { connectedAccount: ConnectedAccount }
export { MAX_STILL_BYTES, tooLarge, unavailable, unsupported }
const INITIAL_BUFFER_BYTES = 65_536

type PreviewFileRow = File & { connectedAccount: ConnectedAccount | null | undefined }
type PreviewFileSnapshot = Pick<
  File,
  | 'id'
  | 'userId'
  | 'connectedAccountId'
  | 'provider'
  | 'providerFileId'
  | 'checksum'
  | 'compressedVersion'
  | 'updatedAt'
  | 'mimeType'
  | 'sizeBytes'
>

function hasConnectedAccount(row: PreviewFileRow): boolean {
  return (
    row.connectedAccount != null &&
    row.connectedAccount.id === row.connectedAccountId &&
    row.connectedAccount.userId === row.userId &&
    row.connectedAccount.status === 'connected'
  )
}

function isActivePreviewFile(row: PreviewFileRow): boolean {
  return row.status === 'active' && row.deletedAt === null && hasConnectedAccount(row)
}

function samePreviewSource(first: PreviewFileSnapshot, second: PreviewFileSnapshot): boolean {
  return (
    first.id === second.id &&
    first.userId === second.userId &&
    first.connectedAccountId === second.connectedAccountId &&
    first.provider === second.provider &&
    first.providerFileId === second.providerFileId &&
    first.checksum === second.checksum &&
    first.compressedVersion === second.compressedVersion &&
    first.updatedAt.getTime() === second.updatedAt.getTime() &&
    first.mimeType.toLowerCase() === second.mimeType.toLowerCase() &&
    String(first.sizeBytes) === String(second.sizeBytes)
  )
}

// WHY: Remote processing can take longer than a lease or file lifetime; recheck the live row.
export async function previewSourceUnchanged(file: FileWithAccount): Promise<boolean> {
  if (!isActivePreviewFile(file)) return false
  const current = await prisma.file.findFirst({
    where: { id: file.id, userId: file.userId, status: 'active', deletedAt: null },
    include: { connectedAccount: true },
  })
  return current != null && isActivePreviewFile(current) && samePreviewSource(file, current)
}

async function collectBounded(body: AsyncIterable<Uint8Array>, cap: number): Promise<Buffer> {
  // WHY: Geometric growth bounds memory even when a provider sends many tiny chunks.
  let buffer = Buffer.alloc(0)
  let size = 0
  for await (const chunk of body) {
    const nextSize = size + chunk.length
    if (nextSize > cap) throw tooLarge()
    if (nextSize > buffer.length) {
      const next = Buffer.allocUnsafe(
        Math.min(cap, Math.max(INITIAL_BUFFER_BYTES, buffer.length * 2, nextSize)),
      )
      buffer.copy(next, 0, 0, size)
      buffer = next
    }
    buffer.set(chunk, size)
    size = nextSize
  }
  return buffer.subarray(0, size)
}

type RangeRequest = { range: string; signal: AbortSignal }

function readS3Status(metadata: { httpStatusCode?: number } | undefined) {
  return metadata?.httpStatusCode
}

async function fetchS3Range(file: FileWithAccount, { range, signal }: RangeRequest) {
  const config = await abortable(signal, () =>
    getS3ConfigForAccount(file.connectedAccountId, file.userId),
  )
  const client = createS3Client(config, { maxAttempts: 1 })
  const destroy = () => {
    try {
      client.destroy()
    } catch {
      /* WHY: Cleanup must not replace the download error. */
    }
  }
  try {
    const response = await client.send(
      new GetObjectCommand({
        Bucket: config.bucket,
        Key: file.providerFileId,
        Range: range,
      }),
      { abortSignal: signal },
    )
    if (!response.Body) throw new Error('Missing media body')
    const web = response.Body.transformToWebStream()
    return {
      stream: web as unknown as AsyncIterable<Uint8Array>,
      destroy: () => {
        void web.cancel().catch(() => undefined)
        destroy()
      },
      status: readS3Status(response.$metadata),
      range: response.ContentRange,
      length: response.ContentLength?.toString(),
      encoding: response.ContentEncoding,
      etag: response.ETag,
    }
  } catch (error) {
    destroy()
    throw error
  }
}

async function fetchRange(file: FileWithAccount, request: RangeRequest) {
  if (file.provider === 's3') return await fetchS3Range(file, request)
  if (file.provider !== 'google_drive') throw unavailable()
  const { range, signal } = request
  const auth = await abortable(signal, () => getAuthedGoogleClient(file.connectedAccount))
  const headers = normalizeHeaders(await abortable(signal, () => auth.getRequestHeaders()))
  const response = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.providerFileId)}?alt=media`,
    {
      headers: { ...headers, Range: range, 'Accept-Encoding': 'identity' },
      signal,
    },
  )
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error('Media download failed')
  }
  const body = response.body
  return {
    stream: body,
    destroy: () => {
      void body.cancel().catch(() => undefined)
    },
    status: response.status,
    range: response.headers.get('content-range'),
    length: response.headers.get('content-length'),
    encoding: response.headers.get('content-encoding'),
    etag: response.headers.get('etag'),
  }
}

export class RangeUnsupported extends Error {}

type Origin = Awaited<ReturnType<typeof fetchRange>>

function isIdentityEncoding(encoding: Origin['encoding']) {
  return encoding == null || encoding === '' || encoding.toLowerCase() === 'identity'
}

function validateRange(
  origin: Origin,
  { size, video, expected }: { size: number; video: boolean; expected: string },
) {
  if (!isIdentityEncoding(origin.encoding)) throw unavailable()
  if (origin.length != null && origin.length !== String(size)) throw unavailable()
  if (
    (video || origin.status === HTTP.PARTIAL_CONTENT || origin.range != null) &&
    (origin.status !== HTTP.PARTIAL_CONTENT || origin.range !== expected)
  )
    throw unavailable()
}

function verifyChecksum(bytes: Buffer, checksum: File['checksum']) {
  if (
    checksum != null &&
    /^[a-f\d]{32}$/i.test(checksum) &&
    createHash('md5').update(bytes).digest('hex') !== checksum.toLowerCase()
  )
    throw unavailable()
}

export function sourceReader({
  file,
  video,
}: {
  file: FileWithAccount
  video: boolean
}): ReadRange {
  let validator: string | undefined

  function verifyRevision(etag: Origin['etag']) {
    if (etag == null || etag === '' || etag.startsWith('W/')) throw new RangeUnsupported()
    validator ??= etag
    if (validator !== etag) throw unavailable()
  }

  return async ({ start, end, total, signal }) => {
    const origin = await fetchRange(file, { range: `bytes=${start}-${end}`, signal })
    try {
      const size = end - start + 1
      if (video && origin.status === HTTP.OK) throw new RangeUnsupported()
      validateRange(origin, { size, video, expected: `bytes ${start}-${end}/${total}` })
      // WHY: A video seek must not mix revisions; complete reads need no cross-request validator.
      if (video && size !== total) verifyRevision(origin.etag)
      const bytes = await collectBounded(origin.stream, video ? size : MAX_STILL_BYTES)
      if (bytes.length !== size) throw video ? unavailable() : unsupported()
      if (size === total) verifyChecksum(bytes, file.checksum)
      return bytes
    } finally {
      origin.destroy()
    }
  }
}
