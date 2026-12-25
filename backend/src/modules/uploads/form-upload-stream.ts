import { Readable, Transform, type TransformCallback } from 'node:stream'
import { finished } from 'node:stream/promises'
import { HttpError } from '../../utils/http-error.js'
import { uploadCaptureFields, uploadMimeType } from './upload-media.js'

// Retain the existing inline capture-date extraction for small files. Larger
// files are streamed, never spooled to disk. The route serializes files within
// a request so a batch cannot multiply this buffer by the number of files.
const INLINE_LIMIT = 16n * 1024n * 1024n

function sizeError(actual: bigint, expected: bigint, max: bigint) {
  if (actual > max) return new HttpError(400, 'UPLOAD_TOO_LARGE', 'File exceeds max upload size.')
  if (actual !== expected) return new HttpError(400, 'UPLOAD_SIZE_MISMATCH', 'Streamed byte count did not match declared size.')
  return undefined
}

async function prefix(stream: Readable): Promise<Buffer> {
  if (stream.destroyed && !stream.readableEnded) throw new Error('Upload file stream closed prematurely.')
  if (stream.readableEnded) return Buffer.alloc(0)
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      stream.off('readable', onReadable)
      stream.off('end', onEnd)
      stream.off('error', onError)
      stream.off('close', onClose)
    }
    const onReadable = () => {
      const bytes: Buffer | null = stream.read(16)
      if (bytes !== null) { cleanup(); resolve(bytes) }
    }
    const onEnd = () => { cleanup(); resolve(Buffer.alloc(0)) }
    const onError = (error: Error) => { cleanup(); reject(error) }
    const onClose = () => { cleanup(); reject(new Error('Upload file stream closed prematurely.')) }
    stream.on('readable', onReadable)
    stream.once('end', onEnd)
    stream.once('error', onError)
    stream.once('close', onClose)
    onReadable()
  })
}

class ExactSizeStream extends Transform {
  private bytes = 0n
  private lastByte?: Buffer
  validated = false
  validationError?: Error

  constructor(private readonly expected: bigint, private readonly max: bigint) { super() }

  _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
    const before = this.bytes
    this.bytes += BigInt(chunk.length)
    // Do not allow a provider to receive the entire declared body until the
    // multipart boundary has proved that there are no extra bytes.
    const safeBytes = this.expected - 1n - before
    if (safeBytes > 0n) this.push(chunk.subarray(0, Number(safeBytes < BigInt(chunk.length) ? safeBytes : BigInt(chunk.length))))
    const lastIndex = this.expected - 1n - before
    if (lastIndex >= 0n && lastIndex < BigInt(chunk.length)) this.lastByte = Buffer.from([chunk[Number(lastIndex)]])
    callback()
  }

  _flush(callback: TransformCallback) {
    this.validationError = sizeError(this.bytes, this.expected, this.max)
    if (this.validationError) return callback(this.validationError)
    this.validated = true
    this.push(this.lastByte!)
    callback()
  }
}

export type FormUploadBody = {
  body: Readable
  mimeType: string
  captureFields: Awaited<ReturnType<typeof uploadCaptureFields>>
  validationError(): Error | undefined
  assertValidated(): void
  stop(): void
}

export async function prepareFormUpload(stream: Readable, expected: bigint, max: bigint, declaredMimeType: string): Promise<FormUploadBody> {
  if (expected <= INLINE_LIMIT) {
    let bytes = 0n
    const chunks: Buffer[] = []
    for await (const chunk of stream) {
      bytes += BigInt(chunk.length)
      if (bytes <= expected) chunks.push(chunk)
      else chunks.length = 0 // Never buffer an undeclared, potentially huge body.
    }
    const error = sizeError(bytes, expected, max)
    if (error) throw error
    const buffer = Buffer.concat(chunks, Number(bytes))
    const mimeType = uploadMimeType(declaredMimeType, buffer)
    const body = Readable.from(buffer)
    return {
      body, mimeType, captureFields: await uploadCaptureFields(mimeType, buffer),
      validationError: () => undefined,
      assertValidated: () => { if (!body.readableEnded) throw new Error('Storage provider did not consume the upload.') },
      stop: () => body.destroy(),
    }
  }

  const head = await prefix(stream)
  if (!head.length) throw sizeError(0n, expected, max)!
  stream.unshift(head)
  const body = new ExactSizeStream(expected, max)
  const onSourceError = (error: Error) => body.destroy(error)
  stream.once('error', onSourceError)
  body.once('close', () => {
    stream.unpipe(body)
    stream.off('error', onSourceError)
    if (!stream.destroyed && !stream.readableEnded) stream.resume()
  })
  // Observe errors even if a provider rejects before it starts reading.
  void finished(body).catch(() => undefined)
  stream.pipe(body)
  return {
    body, mimeType: uploadMimeType(declaredMimeType, head), captureFields: {},
    validationError: () => body.validationError,
    assertValidated: () => {
      if (body.validationError) throw body.validationError
      if (!body.validated || !body.readableEnded) throw new Error('Storage provider did not consume the upload.')
    },
    stop: () => body.destroy(),
  }
}
