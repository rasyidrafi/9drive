import { requireStorageEtag, signedStorageUrl } from './direct-requirements.js'
import { sameReadGeneration, sourceCondition, sourcePin } from './source-condition.js'
import { isNotFound } from '../compression/s3-object.js'
import { type ArtifactGeneration, confirmArtifactGeneration, registerArtifact, requireArtifactGeneration } from './private-artifacts.js'
import { type ArtifactAttempt, artifactAttemptForKey } from './private-artifact-attempt.js'
import { artifactStorageFingerprint } from './private-artifact-reclaim.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { type HeadObjectCommandOutput, GetObjectCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import type { File } from '@prisma/client'
import { acquireS3Client, getS3ConfigForAccount } from './s3.service.js'

export type ArtifactSource = Pick<File, 'id' | 'userId' | 'connectedAccountId' | 'provider' | 'providerFileId'>
type ArtifactOptions = { key: string; bytes: number; digest: string; mime: string }

function validKey(file: ArtifactSource, key: string): boolean {
  return file.provider === 's3' && key.startsWith('.9drive-private/') && key !== '.9drive-private/' &&
    !key.split('/').some((segment) => segment === '.' || segment === '..') && key !== file.providerFileId
}

export function validateArtifact(file: ArtifactSource, options: ArtifactOptions) {
  if (!validKey(file, options.key)) throw new Error('Invalid artifact parameters')
  if (!Number.isSafeInteger(options.bytes) || options.bytes < 0 ||
    !/^[0-9a-f]{64}$/.test(options.digest) || options.mime.length === 0 || /[\r\n]/.test(options.mime)) {
    throw new Error('Invalid artifact parameters')
  }
  return Buffer.from(options.digest, 'hex').toString('base64')
}

async function storage(file: ArtifactSource) {
  const config = await getS3ConfigForAccount(file.connectedAccountId, file.userId)
  return { ...acquireS3Client(config), bucket: config.bucket, configId: config.id, changed: config.updatedAt,
    storageFingerprint: artifactStorageFingerprint(config) }
}

export async function signArtifactPut(file: ArtifactSource, options: ArtifactOptions & { expiresAt: Date | null; intent?: ArtifactAttempt }): Promise<{ url: string; headers: Record<string, string> }> {
  const checksum = validateArtifact(file, options)
  const store = await storage(file)
  try {
    const headers = { 'content-length': String(options.bytes), 'content-type': options.mime,
      'if-none-match': '*', 'x-amz-checksum-sha256': checksum }
    const grant = signingWindow(options.expiresAt ?? null)
    const signed = await getSignedUrl(store.client, new PutObjectCommand({ Bucket: store.bucket, Key: options.key,
      ContentLength: options.bytes, ContentType: options.mime, IfNoneMatch: '*', ChecksumSHA256: checksum }),
    { ...grant, signableHeaders: new Set(Object.keys(headers)), unhoistableHeaders: new Set(['x-amz-checksum-sha256']) })
    const url = signedStorageUrl(signed)
    const signedHeaders = url.searchParams.get('X-Amz-SignedHeaders')?.split(';') ?? []
    if (Object.keys(headers).some((header) => !signedHeaders.includes(header))) throw new Error('Unsigned artifact headers')
    // WHY: Archive jobs own their expiry journal, including bundles spanning several sources.
    if (!options.key.startsWith('.9drive-private/archives/')) {
      const attempt = artifactAttemptForKey({
        key: options.key, digest: options.digest, intent: options.intent,
      })
      const writeExpiresAt = new Date(grant.signingDate.getTime() + grant.expiresIn * SECOND_MS)
      await registerArtifact(file, { ...options, ...(attempt === undefined ? {}
        : { attempt, writeExpiresAt, storageFingerprint: store.storageFingerprint }) })
    }
    return { url: url.href, headers }
  } finally { store.release() }
}

export type VerificationTicket = { url: string; etag?: string; lastModified?: string; sha256?: string }
type Acknowledgment = { expiresAt: Date | null; verifiedEtag?: string; verifiedLastModified?: string; multipart?: boolean }

function mismatch(): never {
  throw new HttpError(HTTP.CONFLICT, 'ARTIFACT_MISMATCH', 'Artifact metadata mismatch.')
}

async function readbackTicket(store: Awaited<ReturnType<typeof storage>>, target: {
  key: string; etag: string; version: string | null; expiresAt: Date | null; range?: string; sha256?: string
}): Promise<VerificationTicket> {
  const command = new GetObjectCommand({ Bucket: store.bucket, Key: target.key, VersionId: target.version ?? undefined, IfMatch: target.etag, Range: target.range })
  const url = signedStorageUrl(await getSignedUrl(store.client, command, {
    ...signingWindow(target.expiresAt), signableHeaders: new Set(['if-match', 'range']),
  }))
  const signed = url.searchParams.get('X-Amz-SignedHeaders')?.split(';')
  if (!signed?.includes('if-match') || (target.range !== undefined && !signed.includes('range'))) mismatch()
  return { url: url.href, etag: target.etag, ...(target.sha256 !== undefined ? { sha256: target.sha256 } : {}) }
}

export function artifactNeedsRepair(error: unknown): boolean {
  return error instanceof HttpError && (error.code === 'ARTIFACT_STALE' || error.code === 'ARTIFACT_MISMATCH')
}

type Storage = Awaited<ReturnType<typeof storage>>

type Generation = ReturnType<typeof observedGeneration>

function observedGeneration(head: HeadObjectCommandOutput) {
  const etag = head.ETag === undefined || head.ETag === '' || head.ETag === '""'
    ? '""' : requireStorageEtag(head.ETag)
  return { etag, version: head.VersionId ?? null, modifiedAt: head.LastModified ?? null }
}

function checkHead(head: HeadObjectCommandOutput, { options, checksum, multipart }: {
  options: ArtifactOptions; checksum: string; multipart: boolean
}) {
  if (head.ContentLength !== options.bytes || head.ContentType !== options.mime ||
      (head.ContentEncoding !== undefined && head.ContentEncoding !== 'identity')) mismatch()
  // WHY: Multipart SHA-256 can be composite. The worker verifies the full bytes with a pinned readback.
  if (!multipart && head.ChecksumSHA256 !== undefined && head.ChecksumSHA256 !== checksum) mismatch()
  return observedGeneration(head)
}

const CANCELLABLE_HEAD_TIMEOUT_MS = 15_000

async function inspectMetadata(store: Storage, { key, signal }: { key: string; signal?: AbortSignal }) {
  signal?.throwIfAborted()
  const abortSignal = signal === undefined ? undefined : AbortSignal.any([signal, AbortSignal.timeout(CANCELLABLE_HEAD_TIMEOUT_MS)])
  try {
    const head = await store.client.send(new HeadObjectCommand({ Bucket: store.bucket, Key: key, ChecksumMode: 'ENABLED' }), { abortSignal })
    abortSignal?.throwIfAborted()
    return head
  } catch (error) {
    signal?.throwIfAborted()
    if (isNotFound(error)) throw new HttpError(HTTP.CONFLICT, 'ARTIFACT_STALE', 'The stored artifact is unavailable.')
    throw new HttpError(HTTP.BAD_GATEWAY, 'ARTIFACT_UNVERIFIED', 'Storage did not confirm the artifact and its checksum.')
  }
}

async function datedReadbackTicket(store: Storage, target: {
  key: string; version: string | null; expiresAt: Date | null; modifiedAt: Date; digest: string
}): Promise<VerificationTicket> {
  const pin = sourcePin({ etag: '""', modifiedMs: target.modifiedAt.getTime() }, { digest: target.digest })
  const condition = sourceCondition(pin)
  const url = signedStorageUrl(await getSignedUrl(store.client, new GetObjectCommand({
    Bucket: store.bucket, Key: target.key, VersionId: target.version ?? undefined, ...condition.command,
  }), { ...signingWindow(target.expiresAt), signableHeaders: new Set([condition.header]) }))
  if (!url.searchParams.get('X-Amz-SignedHeaders')?.split(';').includes(condition.header)) mismatch()
  return { url: url.href, ...condition.ticket }
}

async function readbackTicketIfNeeded({ store, options, generation, needsReadback }: {
  store: Storage; options: ArtifactOptions & Acknowledgment; generation: Generation; needsReadback: boolean
}): Promise<VerificationTicket | null> {
  if (!needsReadback) return null
  if (generation.etag === '""') {
    if (generation.modifiedAt == null) mismatch()
    return await datedReadbackTicket(store, {
      key: options.key, version: generation.version, expiresAt: options.expiresAt,
      modifiedAt: generation.modifiedAt, digest: options.digest,
    })
  }
  return await readbackTicket(store, { key: options.key, ...generation, expiresAt: options.expiresAt, sha256: options.digest })
}

async function inspectUpload(file: ArtifactSource, options: ArtifactOptions & Acknowledgment) {
  const checksum = validateArtifact(file, options)
  const store = await storage(file)
  try {
    const head = await inspectMetadata(store, options)
    const generation = checkHead(head, { options, checksum, multipart: options.multipart === true })
    if (options.verifiedEtag !== undefined && !sameReadGeneration(generation, {
      etag: options.verifiedEtag, version: generation.version,
      modifiedAt: options.verifiedLastModified !== undefined ? new Date(options.verifiedLastModified) : generation.modifiedAt,
    })) mismatch()
    if (options.verifiedLastModified !== undefined) {
      /* WHY: The acknowledgment binds the exact Last-Modified the worker
       * observed on its conditional readback. A gateway may present that
       * same generation with ''""'' or a synthesized strong ETag; the exact
       * timestamp, not the validator form, is the acknowledgment contract. */
      if (generation.modifiedAt == null ||
          new Date(options.verifiedLastModified).getTime() !== generation.modifiedAt.getTime()) mismatch()
      return { generation } as const
    }
    const needsReadback = options.verifiedEtag === undefined && (options.multipart === true || head.ChecksumSHA256 === undefined)
    const ticket = await readbackTicketIfNeeded({ store, options, generation, needsReadback })
    return ticket !== null ? { ticket } as const : { generation } as const
  } finally { store.release() }
}

export async function confirmArchiveArtifact(file: ArtifactSource, options: ArtifactOptions & Acknowledgment) {
  if (!options.key.startsWith('.9drive-private/archives/')) mismatch()
  return await inspectUpload(file, options)
}

export async function confirmArtifact(file: ArtifactSource, options: ArtifactOptions & Acknowledgment) {
  const { ticket, generation } = await inspectUpload(file, options)
  if (ticket) return ticket
  await confirmArtifactGeneration(file, { ...options, ...generation })
  return undefined
}

type Retrieval = ArtifactOptions & { archiveGeneration?: ArtifactGeneration; signal?: AbortSignal }

async function checkedGeneration(file: ArtifactSource, { options, store, checksum }: {
  options: Retrieval; store: Storage; checksum: string
}) {
  const head = await inspectMetadata(store, options)
  const generation = checkHead(head, { options, checksum, multipart: false })
  if (options.key.startsWith('.9drive-private/archives/')) {
    if (!options.archiveGeneration || !sameReadGeneration(generation, options.archiveGeneration)) mismatch()
  } else await requireArtifactGeneration(file, { ...options, ...generation })
  options.signal?.throwIfAborted()
  return generation
}

export async function signArtifactInput(file: ArtifactSource, options: Retrieval & { expiresAt: Date | null; range?: string }) {
  const checksum = validateArtifact(file, options)
  const store = await storage(file)
  try {
    const generation = await checkedGeneration(file, { options, store, checksum })
    if (generation.etag !== '""') {
      return await readbackTicket(store, { ...generation, key: options.key, range: options.range, expiresAt: options.expiresAt, sha256: options.digest })
    }
    const pin = sourcePin({ etag: generation.etag, modifiedMs: generation.modifiedAt?.getTime() }, { digest: options.digest })
    const condition = sourceCondition(pin)
    const command = new GetObjectCommand({ Bucket: store.bucket, Key: options.key, VersionId: generation.version ?? undefined,
      ...condition.command, Range: options.range })
    const url = signedStorageUrl(await getSignedUrl(store.client, command, {
      ...signingWindow(options.expiresAt), signableHeaders: new Set([condition.header, 'range']),
    }))
    const signed = url.searchParams.get('X-Amz-SignedHeaders')?.split(';')
    if (!signed?.includes(condition.header) || (options.range !== undefined && !signed.includes('range'))) mismatch()
    return { url: url.href, ...condition.ticket }
  } finally { store.release() }
}

const verifiedRead = Symbol('verifiedRead')
const proofLifetimeMs = 10_000
type VerifiedRead = {
  [verifiedRead]: string
  generation: ArtifactGeneration
  until: number
}

function readIdentity(file: ArtifactSource, { options, store }: { options: Retrieval; store: Storage }) {
  return JSON.stringify([file.userId, file.connectedAccountId, file.id, file.providerFileId, store.configId, store.changed,
    store.bucket, options.key, options.digest, options.bytes, options.mime])
}

// WHY: A single AI input request checks frames before committing a lease. Retain the exact
// WHY: observation only for that operation, never across jobs or storage configuration changes.
export async function verifyArtifactHead(file: ArtifactSource, options: Retrieval): Promise<VerifiedRead> {
  options.signal?.throwIfAborted()
  const checksum = validateArtifact(file, options)
  const store = await storage(file)
  try {
    const generation = await checkedGeneration(file, { options, store, checksum })
    return { [verifiedRead]: readIdentity(file, { options, store }), generation, until: Date.now() + proofLifetimeMs }
  } finally { store.release() }
}

const MAX_ARTIFACT_TTL_SECONDS = 45
const SECOND_MS = 1_000
export function signingWindow(expiresAt: Date | null | undefined) {
  const signingDate = new Date()
  const expiresIn = expiresAt === undefined ? MAX_ARTIFACT_TTL_SECONDS :
    Math.min(MAX_ARTIFACT_TTL_SECONDS, Math.floor(((expiresAt?.getTime() ?? 0) - signingDate.getTime()) / SECOND_MS))
  if (!(expiresIn > 0)) throw new Error('Expired artifact lease')
  return { signingDate, expiresIn }
}

export async function signArtifactGet(file: ArtifactSource, options: Retrieval & { expiresAt?: Date | null; verified?: VerifiedRead }): Promise<string> {
  options.signal?.throwIfAborted()
  const checksum = validateArtifact(file, options)
  const store = await storage(file)
  try {
    const proof = options.verified
    const { [verifiedRead]: identity } = proof ?? {}
    const { version } = proof && proof.until > Date.now() && identity === readIdentity(file, { options, store })
      ? proof.generation : await checkedGeneration(file, { options, store, checksum })
    options.signal?.throwIfAborted()
    const url = signedStorageUrl(await getSignedUrl(store.client, new GetObjectCommand({ Bucket: store.bucket, Key: options.key,
      VersionId: version ?? undefined, ResponseContentType: options.mime, ResponseCacheControl: 'private, no-store',
      ...(options.mime === 'application/zip' ? { ResponseContentDisposition: 'attachment; filename="9drive.zip"' } : {}) }),
      signingWindow(options.expiresAt)))
    options.signal?.throwIfAborted()
    return url.href
  } finally { store.release() }
}
