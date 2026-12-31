import { GetObjectCommand, HeadObjectCommand, type S3Client } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import type { File } from '@prisma/client'
import { acquireS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'
import { sourceCondition, sourcePin } from '../s3/source-condition.js'
import { DirectStorageUnsupported, signedStorageUrl } from '../s3/direct-requirements.js'

const ticketSeconds = 40
type Storage = { client: S3Client; bucket: string }
async function storage(file: File) {
  if (file.provider !== 's3') throw new Error('Direct S3 storage required')
  const config = await getS3ConfigForAccount(file.connectedAccountId, file.userId)
  return { ...acquireS3Client(config), bucket: config.bucket }
}

async function pinSource({ client, bucket }: Storage, { file, signal, verifying }: { file: File; signal: AbortSignal; verifying?: boolean }) {
  const source = { Bucket: bucket, Key: file.providerFileId }
  const inspect = (abortSignal: AbortSignal) => client.send(new HeadObjectCommand(source), { abortSignal })
  const head = await inspect(signal)
  const etag = head.ETag === undefined || head.ETag === '' ? '""' : head.ETag
  const pin = sourcePin({ etag, modifiedMs: head.LastModified?.getTime() }, { digest: file.contentSha256, verifying })
  const condition = sourceCondition(pin)
  if (head.ContentLength !== Number(file.sizeBytes)) throw new Error('Invalid generation')
  const signed = await getSignedUrl(client, new GetObjectCommand({ ...source, ...condition.command, VersionId: head.VersionId }),
    { expiresIn: ticketSeconds, signableHeaders: new Set([condition.header]) })
  const url = signedStorageUrl(signed)
  if (url.searchParams.get('X-Amz-SignedHeaders')?.split(';').includes(condition.header) !== true) throw new DirectStorageUnsupported()
  const generation = { version: head.VersionId ?? null, etag, modifiedMs: head.LastModified?.getTime(), mime: head.ContentType }
  return { input: { url: signed, ...condition.ticket }, generation, async recheck(signal: AbortSignal) {
    const current = await inspect(signal)
    if (current.ETag !== head.ETag || current.VersionId !== head.VersionId || current.ContentLength !== head.ContentLength ||
      current.ContentType !== head.ContentType || current.LastModified?.getTime() !== head.LastModified?.getTime()) throw new Error('Source changed')
  } }
}

export async function pinVerificationSource(file: File, signal: AbortSignal) {
  const store = await storage(file)
  try { return { ...await pinSource(store, { file, signal, verifying: file.contentSha256 === null }), release: store.release } }
  catch (error) { store.release(); throw error }
}
