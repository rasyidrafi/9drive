import { randomBytes } from 'node:crypto'
import { GetObjectCommand, HeadObjectCommand, type S3Client } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import type { File } from '@prisma/client'
import { acquireS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'
import { confirmArtifact, signArtifactGet, verifyArtifactHead } from '../s3/direct-artifact.js'
import { registerArtifact } from '../s3/private-artifacts.js'
import { recoveryObjectKey } from './direct-key.js'
import { directMultipart } from './direct-multipart.js'
import { sourceCondition, sourcePin } from '../s3/source-condition.js'
import { DirectStorageUnsupported, signedStorageUrl } from '../s3/direct-requirements.js'
import type { RecoveryClaim } from './job.js'
import type { RecoveryPublication } from './publication.js'

const ticketSeconds = 40
const millisecondsPerSecond = 1_000
const keyBytes = 32
const repairOverhead = 12
type Storage = { client: S3Client; bucket: string }
type Output = { bytes: number; digest: string; mime: string }

async function storage(file: File) {
  if (file.provider !== 's3') throw new Error('Direct S3 storage required')
  const config = await getS3ConfigForAccount(file.connectedAccountId, file.userId)
  return { ...acquireS3Client(config), bucket: config.bucket }
}

function recoveryTarget(file: File, publication: RecoveryPublication) {
  return { key: recoveryObjectKey(file, publication.artifactKey), bytes: Number(publication.outputBytes),
    digest: publication.outputDigest, mime: publication.outputMime }
}

export async function verifyRecoveryDownload(file: File, publication: RecoveryPublication) {
  await verifyArtifactHead(file, recoveryTarget(file, publication))
}

export async function signRecoveryDownload(file: File, publication: RecoveryPublication) {
  return await signArtifactGet(file, { ...recoveryTarget(file, publication), expiresAt: new Date(Date.now() + ticketSeconds * millisecondsPerSecond) })
}

async function pinSource({ client, bucket }: Storage, { file, signal, verifying }: { file: File; signal: AbortSignal; verifying?: boolean }) {
  const source = { Bucket: bucket, Key: file.providerFileId }
  const inspect = () => client.send(new HeadObjectCommand(source), { abortSignal: signal })
  const head = await inspect()
  const pin = sourcePin({ etag: head.ETag, modifiedMs: head.LastModified?.getTime() }, { digest: file.contentSha256, verifying })
  const condition = sourceCondition(pin)
  if (head.ContentLength !== Number(file.sizeBytes)) throw new Error('Invalid generation')
  const signed = await getSignedUrl(client, new GetObjectCommand({ ...source, ...condition.command, VersionId: head.VersionId }),
    { expiresIn: ticketSeconds, signableHeaders: new Set([condition.header]) })
  const url = signedStorageUrl(signed)
  if (url.searchParams.get('X-Amz-SignedHeaders')?.split(';').includes(condition.header) !== true) throw new DirectStorageUnsupported()
  const generation = { version: head.VersionId ?? null, etag: head.ETag, modifiedMs: head.LastModified?.getTime(), mime: head.ContentType }
  return { input: { url: signed, ...condition.ticket }, generation, async recheck() {
    const current = await inspect()
    if (current.ETag !== head.ETag || current.VersionId !== head.VersionId || current.ContentLength !== head.ContentLength ||
      current.ContentType !== head.ContentType || current.LastModified?.getTime() !== head.LastModified?.getTime()) throw new Error('Source changed')
  } }
}

export async function createDirectTransfer(claim: RecoveryClaim, signal: AbortSignal) {
  const store = await storage(claim.file)
  try {
    const pinned = await pinSource(store, { file: claim.file, signal })
    const artifactKey = randomBytes(keyBytes).toString('hex')
    const key = recoveryObjectKey(claim.file, artifactKey)
    if (key === claim.file.providerFileId) throw new Error('Invalid recovery object')
    const upload = directMultipart({ ...store, key, signal, maxBytes: Number(claim.job.sourceBytes) + repairOverhead })
    let staged: (Output & { etag: string }) | undefined
    return { ...pinned, part: upload.part, async finish(proof: Output & { verifiedEtag?: string }, expiresAt: Date) {
      if (!staged) {
        if (proof.verifiedEtag !== undefined) throw new Error('Unexpected verification')
        await registerArtifact(claim.file, { key, ...proof })
        await upload.finish(proof)
      } else if (proof.bytes !== staged.bytes || proof.digest !== staged.digest || proof.mime !== staged.mime ||
        proof.verifiedEtag !== staged.etag) throw new Error('Stale verification')
      const ticket = await confirmArtifact(claim.file, { key, ...proof, expiresAt, multipart: true })
      if (ticket) {
        staged = { ...proof, etag: ticket.etag }
        return { ticket }
      }
      return { artifactKey }
    }, async abort() {
      try { await upload.abort() } finally { store.release() }
    } }
  } catch (error) { store.release(); throw error }
}

export async function pinVerificationSource(file: File, signal: AbortSignal) {
  const store = await storage(file)
  try { return { ...await pinSource(store, { file, signal, verifying: file.contentSha256 === null }), release: store.release } }
  catch (error) { store.release(); throw error }
}
