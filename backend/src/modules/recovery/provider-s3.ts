import { HeadObjectCommand, type HeadObjectCommandOutput } from '@aws-sdk/client-s3'
import { HTTP } from '../../utils/http-status.js'
import type { ObjectInfo, Source } from '../compression/provider.js'
import { abortable } from '../renditions/source-provider.js'
import { acquireS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'

function checksum(metadata: HeadObjectCommandOutput): string {
  return metadata.ChecksumSHA256 ?? metadata.ChecksumSHA512 ?? metadata.ChecksumSHA1 ??
    metadata.ChecksumCRC64NVME ?? metadata.ChecksumCRC32C ?? metadata.ChecksumCRC32 ?? metadata.ChecksumMD5 ?? metadata.ETag ?? ''
}

function objectInfo(id: string, metadata: HeadObjectCommandOutput): ObjectInfo {
  const { ContentLength, ContentType, ETag, VersionId, LastModified } = metadata
  if (ContentLength === undefined || !Number.isSafeInteger(ContentLength) || ContentLength < 0) throw new Error('Invalid recovery object size')
  return {
    id, size: BigInt(ContentLength), mimeType: ContentType ?? '', etag: ETag ?? '',
    checksum: checksum(metadata),
    versionId: VersionId === 'null' || VersionId === '' ? undefined : VersionId,
    modifiedMs: LastModified?.getTime(),
  }
}

export async function inspectS3ForRecovery(file: Source, signal: AbortSignal): Promise<ObjectInfo | null> {
  const config = await abortable(signal, { work: () => getS3ConfigForAccount(file.connectedAccountId, file.userId) })
  const { client, release } = acquireS3Client(config)
  try {
    const info = await client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: file.providerFileId }), { abortSignal: signal })
    if (info.$metadata.httpStatusCode !== HTTP.OK) throw new Error('Recovery metadata unavailable')
    return objectInfo(file.providerFileId, info)
  } catch (error) {
    if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === HTTP.NOT_FOUND) return null
    throw error
  } finally {
    release()
  }
}
