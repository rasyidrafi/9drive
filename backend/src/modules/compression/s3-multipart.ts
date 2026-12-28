import {
  CompleteMultipartUploadCommand,
  UploadPartCommand,
  type S3Client,
} from '@aws-sdk/client-s3'
import type { Session, StorageContext } from './provider.js'
import {
  assertSuccess,
  headObject,
  isNoSuchUpload,
  isNotFound,
  withS3,
  type S3Target,
} from './s3-object.js'

const BYTES_PER_KIBIBYTE = 1024n
const CHUNK_SIZE_MEBIBYTES = 16n
const CHUNK_SIZE = CHUNK_SIZE_MEBIBYTES * BYTES_PER_KIBIBYTE * BYTES_PER_KIBIBYTE
const MAX_PARTS = 10_000n
const ZERO_BYTES = 0n

type AppendOptions = {
  file: StorageContext
  state: Session
  chunk: Buffer
  total: bigint
  mime: string
}
type Part = { offset: bigint; number: number; last: boolean }
type Completion = { target: S3Target; state: Session; total: bigint; mime: string }
type Upload = Omit<AppendOptions, 'file'> & { target: S3Target; part: Part }

function checkedOffset({ state, chunk, total, mime }: AppendOptions): bigint {
  if (!Buffer.isBuffer(chunk)) throw new Error('Compression chunks must be Buffers.')
  if (mime === '') throw new Error('A compression output MIME type is required.')
  if (total <= ZERO_BYTES) throw new Error('A compression output must have a positive size.')
  if (total > CHUNK_SIZE * MAX_PARTS)
    throw new Error('The compression output exceeds the S3 multipart part limit.')
  if (state.id === '' || state.upload === '')
    throw new Error('The compression upload session is incomplete.')
  if (!Array.isArray(state.parts))
    throw new Error('The compression upload session has no part list.')
  if (!/^\d+$/.test(state.offset)) throw new Error('The compression upload offset is invalid.')
  const offset = BigInt(state.offset)
  if (offset > total) throw new Error('The compression upload offset exceeds the total size.')
  return offset
}

function checkedPart({ state, chunk, total }: AppendOptions, offset: bigint): Part {
  if (offset % CHUNK_SIZE !== ZERO_BYTES)
    throw new Error('The compression upload offset is not aligned to the chunk size.')
  const number = Number(offset / CHUNK_SIZE) + 1
  if (BigInt(number) > MAX_PARTS)
    throw new Error('The compression output exceeds the S3 multipart part limit.')
  if (state.parts.length !== number - 1)
    throw new Error('The compression upload part list does not match the offset.')
  const remaining = total - offset
  const expectedLength = remaining < CHUNK_SIZE ? remaining : CHUNK_SIZE
  if (BigInt(chunk.length) !== expectedLength) {
    throw new Error(
      `Compression chunks must be 16 MiB (${CHUNK_SIZE} bytes) except the last chunk.`,
    )
  }
  return { offset, number, last: offset + BigInt(chunk.length) === total }
}

async function completedObject(client: S3Client, { target, total, mime }: Completion) {
  try {
    const info = await headObject(client, target)
    if (info === null || info.size !== total) return null
    if (info.mimeType !== '' && info.mimeType !== mime) return null
    return info
  } catch {
    // WHY: Retain the original error when reconciliation is unavailable.
    return null
  }
}

async function putPart(client: S3Client, { target, state, chunk, part }: Upload): Promise<string> {
  const result = await client.send(
    new UploadPartCommand({
      Bucket: target.bucket,
      Key: target.key,
      UploadId: state.upload,
      PartNumber: part.number,
      Body: chunk,
      ContentLength: chunk.length,
    }),
  )
  assertSuccess(result, 'The compression part could not be uploaded.')
  if (result.ETag === undefined || result.ETag === '')
    throw new Error('S3 returned an uploaded part without an ETag.')
  return result.ETag
}

export async function complete(client: S3Client, options: Completion & { parts: string[] }): Promise<void> {
  const { target, state, parts } = options
  try {
    const result = await client.send(
      new CompleteMultipartUploadCommand({
        Bucket: target.bucket,
        Key: target.key,
        UploadId: state.upload,
        IfNoneMatch: '*',
        MultipartUpload: { Parts: parts.map((ETag, index) => ({ ETag, PartNumber: index + 1 })) },
      }),
    )
    assertSuccess(result, 'The compression upload could not be completed.')
  } catch (error) {
    if ((await completedObject(client, options)) === null) throw error
  }
}

async function uploadPart(client: S3Client, options: Upload): Promise<Session> {
  const { state, chunk, total, part } = options
  let etag: string
  try {
    etag = await putPart(client, options)
  } catch (error) {
    if (isNoSuchUpload(error) || isNotFound(error)) {
      const reconciled = await completedObject(client, options)
      if (reconciled !== null)
        return { ...state, offset: String(total), parts: [...state.parts, reconciled.etag] }
    }
    throw error
  }
  const parts = [...state.parts, etag]
  if (part.last) await complete(client, { ...options, parts })
  return { ...state, offset: String(part.offset + BigInt(chunk.length)), parts }
}

export async function appendPart(options: AppendOptions): Promise<Session> {
  const { file, state, chunk, total, mime } = options
  const offset = checkedOffset(options)
  if (offset === total) return { ...state, parts: [...state.parts] }
  const part = checkedPart(options, offset)
  return await withS3(file, ({ bucket, client }) =>
    uploadPart(client, {
      state,
      chunk,
      total,
      mime,
      part,
      target: { bucket, key: state.id },
    }),
  )
}
