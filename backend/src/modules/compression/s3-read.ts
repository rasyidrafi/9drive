import { GetObjectCommand, type GetObjectCommandOutput } from '@aws-sdk/client-s3'
import { Readable } from 'node:stream'
import type { ReadableStream } from 'node:stream/web'
import type { StorageContext } from './provider.js'
import { acquireForFile, assertSuccess } from './s3-object.js'

const ZERO_BYTES = 0n
const ONE_BYTE = 1n

type Range = { start: bigint; end: bigint }
type ReadOptions = Range & { file: StorageContext; id: string; etag: string }

function toReadable(body: unknown): Readable | null {
  if (body instanceof Readable) return body
  if (body === undefined || body === null) return null
  if (typeof (body as { getReader?: unknown }).getReader === 'function') {
    return Readable.fromWeb(body as ReadableStream<Uint8Array>)
  }
  if (typeof (body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] === 'function') {
    return Readable.from(body as AsyncIterable<Uint8Array>)
  }
  if (body instanceof Uint8Array) return Readable.from([Buffer.from(body)])
  return null
}

function validateRange(response: GetObjectCommandOutput, { start, end }: Range): void {
  assertSuccess(response, 'The S3 object could not be read.')
  if (response.ContentRange !== undefined && response.ContentRange !== '') {
    const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(response.ContentRange)
    if (match === null || BigInt(match[1]) !== start || BigInt(match[2]) !== end) {
      throw new Error('S3 returned an unexpected byte range.')
    }
  }
  const length = response.ContentLength
  if (
    length !== undefined &&
    (!Number.isSafeInteger(length) || BigInt(length) !== end - start + ONE_BYTE)
  ) {
    throw new Error('S3 returned an unexpected content length.')
  }
}

function releaseWithBody(
  body: Readable,
  release: Awaited<ReturnType<typeof acquireForFile>>['release'],
): void {
  if (body.readableEnded) {
    release()
  } else if (body.destroyed) {
    release({ retire: true })
  } else {
    body.once('end', () => {
      release()
    })
    body.once('close', () => {
      release({ retire: !body.readableEnded })
    })
    body.once('error', () => {
      release({ retire: true })
    })
  }
}

function discardBody(body: Readable | null): void {
  // WHY: Cleanup errors must not replace the rejected read or emit unhandled errors.
  body?.once('error', () => undefined).destroy()
}

export async function readRange(options: ReadOptions): Promise<Readable> {
  const { file, id, start, end, etag } = options
  if (start < ZERO_BYTES || end < start) throw new Error('The requested S3 byte range is invalid.')
  if (typeof etag !== 'string' || etag === '')
    throw new Error('A conditional S3 read requires an ETag.')
  const { bucket, client, release } = await acquireForFile(file)
  let body: Readable | null = null
  try {
    const response = await client.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: id,
        Range: `bytes=${start}-${end}`,
        IfMatch: etag,
      }),
    )
    body = toReadable(response.Body)
    validateRange(response, options)
    if (body === null) throw new Error('S3 returned an empty or unreadable response body.')
    releaseWithBody(body, release)
    return body
  } catch (error) {
    discardBody(body)
    release({ retire: true })
    throw error
  }
}
