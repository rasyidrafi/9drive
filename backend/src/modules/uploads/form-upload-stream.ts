import { HTTP } from '../../utils/http-status.js'
import { Readable, Transform, type TransformCallback } from 'node:stream'
import { finished } from 'node:stream/promises'
import { threeArgumentCallback } from '../../utils/positional-callback.js'
import { HttpError } from '../../utils/http-error.js'
import { uploadCaptureFields, uploadMimeType } from './upload-media.js'

// DESIGN: Inline capture metadata is bounded per request because the route serializes files.
const INLINE_LIMIT_BYTES = 16_777_216n
const FORMAT_PREFIX_BYTES = 16

type SizeLimits = { expected: bigint; max: bigint }
type FormUploadOptions = SizeLimits & { stream: Readable; declaredMimeType: string }

function sizeError(actual: bigint, { expected, max }: SizeLimits) {
  if (actual > max) return new HttpError(HTTP.BAD_REQUEST, 'UPLOAD_TOO_LARGE', 'File exceeds max upload size.')
  if (actual !== expected) return new HttpError(HTTP.BAD_REQUEST, 'UPLOAD_SIZE_MISMATCH', 'Streamed byte count did not match declared size.')
  return undefined
}

function prefix(stream: Readable): Promise<Buffer> {
  if (stream.destroyed && !stream.readableEnded) throw new Error('Upload file stream closed prematurely.')
  if (stream.readableEnded) return Promise.resolve(Buffer.alloc(0))
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      stream.off('readable', onReadable)
      stream.off('end', onEnd)
      stream.off('error', onError)
      stream.off('close', onClose)
    }
    const onReadable = () => {
      const bytes: unknown = stream.read(FORMAT_PREFIX_BYTES)
      if (bytes === null) return
      cleanup()
      if (Buffer.isBuffer(bytes)) resolve(bytes)
      else reject(new Error('Expected a binary upload stream.'))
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
  private bytes = BigInt(0)
  private lastByte?: Buffer
  validated = false
  validationError?: Error

  constructor(private readonly limits: SizeLimits) { super() }

  override _transform = threeArgumentCallback(([chunk, , callback]: [Buffer, BufferEncoding, TransformCallback]) => {
    const before = this.bytes
    this.bytes += BigInt(chunk.length)
    // WHY: Withhold the final byte until the multipart boundary proves the declared length.
    const lastIndex = this.limits.expected - BigInt(1) - before
    const chunkSize = BigInt(chunk.length)
    if (lastIndex > BigInt(0)) this.push(chunk.subarray(0, Number(lastIndex < chunkSize ? lastIndex : chunkSize)))
    if (lastIndex >= BigInt(0) && lastIndex < chunkSize) this.lastByte = Buffer.from([chunk[Number(lastIndex)]])
    callback()
  })

  _flush(callback: TransformCallback) {
    this.validationError = sizeError(this.bytes, this.limits)
    if (this.validationError) return callback(this.validationError)
    this.validated = true
    if (this.lastByte) this.push(this.lastByte)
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

async function collectInlineUpload(stream: Readable, limits: SizeLimits) {
  let bytes = BigInt(0)
  const chunks: Buffer[] = []
  for await (const chunk of stream as AsyncIterable<unknown>) {
    if (!Buffer.isBuffer(chunk)) throw new Error('Expected a binary upload stream.')
    bytes += BigInt(chunk.length)
    // WHY: Keep counting to report the size error without buffering excess bytes.
    if (bytes <= limits.expected) chunks.push(chunk)
    else chunks.length = 0
  }
  const error = sizeError(bytes, limits)
  if (error) throw error
  return Buffer.concat(chunks, Number(bytes))
}

async function prepareStreamedUpload({ stream, expected, max, declaredMimeType }: FormUploadOptions): Promise<FormUploadBody> {
  const head = await prefix(stream)
  if (!head.length) throw new HttpError(HTTP.BAD_REQUEST, 'UPLOAD_SIZE_MISMATCH', 'Streamed byte count did not match declared size.')
  stream.unshift(head)
  const body = new ExactSizeStream({ expected, max })
  const onSourceError = (error: Error) => body.destroy(error)
  stream.once('error', onSourceError)
  body.once('close', () => {
    stream.unpipe(body)
    stream.off('error', onSourceError)
    if (!stream.destroyed && !stream.readableEnded) stream.resume()
  })
  // WHY: Observe stream errors even if a provider rejects before reading.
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

export async function prepareFormUpload(options: FormUploadOptions): Promise<FormUploadBody> {
  const { stream, expected, max, declaredMimeType } = options
  if (expected > INLINE_LIMIT_BYTES) return await prepareStreamedUpload(options)
  const buffer = await collectInlineUpload(stream, { expected, max })
  const mimeType = uploadMimeType(declaredMimeType, buffer)
  const body = Readable.from(buffer)
  return {
    body, mimeType, captureFields: await uploadCaptureFields(mimeType, buffer),
    validationError: () => undefined,
    assertValidated: () => { if (!body.readableEnded) throw new Error('Storage provider did not consume the upload.') },
    stop: () => body.destroy(),
  }
}
