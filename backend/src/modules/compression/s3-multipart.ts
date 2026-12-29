import {
  CompleteMultipartUploadCommand,
  type S3Client,
} from '@aws-sdk/client-s3'
import type { Session, StorageContext } from './provider.js'
import {
  assertSuccess,
  headObject,
  type S3Target,
} from './s3-object.js'

type Completion = { target: S3Target; state: Session; total: bigint; mime: string }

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
