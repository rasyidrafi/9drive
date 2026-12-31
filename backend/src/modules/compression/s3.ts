import { outputExtension } from './policy.js'
import { DirectStorageUnsupported } from '../s3/direct-requirements.js'
import { AbortMultipartUploadCommand, CreateMultipartUploadCommand, DeleteObjectCommand, GetBucketVersioningCommand } from '@aws-sdk/client-s3'
import { randomUUID } from 'node:crypto'
import { HTTP } from '../../utils/http-status.js'
import { buildS3ObjectKey, getS3ConfigForAccount } from '../s3/s3.service.js'
import type { ObjectInfo, ObjectVersion, PromoteObject, Session, StartUpload, StorageContext } from './provider.js'
import { assertSuccess, headObject, isNoSuchUpload, isNotFound, type InspectTarget, type ObjectReadOptions, responseStatus, withS3 } from './s3-object.js'

const ZERO_BYTES = 0n

export async function planId(file: StorageContext, mime: string): Promise<string> {
  if (mime === '') throw new Error('A compression output MIME type is required.')
  const config = await getS3ConfigForAccount(file.connectedAccountId, file.userId)
  const nonce = randomUUID()
  const key = buildS3ObjectKey(config, { userId: file.userId, fileId: file.id, fileName: `.compression-${nonce}.${outputExtension(mime)}` })
  if (!key.includes(nonce)) throw new Error('Insufficient S3 key space for a unique staging object.')
  return key
}

export async function begin(file: StorageContext, { id, size, mime }: StartUpload): Promise<Session> {
  if (id === '') throw new Error('A planned S3 object key is required.')
  if (size <= ZERO_BYTES) throw new Error('A compression output must have a positive size.')
  if (mime === '') throw new Error('A compression output MIME type is required.')
  return await withS3(file, async ({ bucket, client }) => {
    const result = await client.send(new CreateMultipartUploadCommand({ Bucket: bucket, Key: id, ContentType: mime }))
    assertSuccess(result, 'The S3 multipart upload could not be started.')
    if (result.UploadId === undefined || result.UploadId === '') throw new Error('S3 did not return a multipart upload ID.')
    return { id, upload: result.UploadId, offset: '0', parts: [] }
  })
}

export async function abort(file: StorageContext, state: Session): Promise<void> {
  if (state.upload === '') return
  await withS3(file, async ({ bucket, client }) => {
    try {
      const response = await client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: state.id, UploadId: state.upload }))
      if (responseStatus(response) === HTTP.NOT_FOUND) return
      assertSuccess(response, 'The S3 multipart upload could not be aborted.')
    } catch (error) {
      if (isNoSuchUpload(error) || isNotFound(error)) return
      throw error
    }
  })
}

export async function inspect(file: StorageContext, target: InspectTarget): Promise<ObjectInfo | null> {
  const options: ObjectReadOptions = typeof target === 'string' ? {} : target
  const id = typeof target === 'string' ? target : target.id
  options.signal?.throwIfAborted()
  return await withS3(file, async ({ bucket, client }) => {
    options.signal?.throwIfAborted()
    return await headObject(client, { bucket, key: id, ...options })
  })
}

// WHY: An unqualified S3 delete leaves old bytes behind when bucket versioning is active.
export async function requireUnversioned(file: StorageContext): Promise<void> {
  await withS3(file, async ({ bucket, client }) => {
    const result = await client.send(new GetBucketVersioningCommand({ Bucket: bucket })).catch((error: unknown) => {
      if (error instanceof Error && ['AccessDenied', 'NotImplemented', 'MethodNotAllowed'].includes(error.name)) throw new DirectStorageUnsupported()
      throw error
    })
    if (result.Status !== undefined) throw new DirectStorageUnsupported()
  })
}

export async function remove(file: StorageContext, { id, etag }: ObjectVersion): Promise<void> {
  if (typeof etag !== 'string' || etag === '') throw new Error('A conditional S3 delete requires an ETag.')
  await deleteConditional(file, { Key: id, IfMatch: etag })
}

export async function removeDated(file: StorageContext, { id, modifiedMs, size }: { id: string; modifiedMs: number; size: bigint }) {
  await deleteConditional(file, { Key: id, IfMatchLastModifiedTime: new Date(modifiedMs), IfMatchSize: Number(size) })
}

type DeleteCondition = { Key: string } & ({ IfMatch: string } | { IfMatchLastModifiedTime: Date; IfMatchSize: number })

async function deleteConditional(file: StorageContext, condition: DeleteCondition) {
  await withS3(file, async ({ bucket, client }) => {
    try {
      const response = await client.send(new DeleteObjectCommand({ Bucket: bucket, ...condition }))
      if (responseStatus(response) === HTTP.NOT_FOUND) return
      assertSuccess(response, 'The S3 object could not be deleted.')
    } catch (error) {
      if (isNotFound(error)) return
      throw error
    }
  })
}

export async function promote(_file: StorageContext, _options: PromoteObject): Promise<void> {
  // DESIGN: S3 keys are immutable; publication commits the existing output key in the database.
}
