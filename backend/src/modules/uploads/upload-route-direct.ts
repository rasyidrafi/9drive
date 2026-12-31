import { assertUploadIntegrity } from './integrity.js'
import { uploadedPart } from '../s3/uploaded-part.js'
import { UploadPartCommand, type Part } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import type { UploadSession } from '@prisma/client'
import type { Response } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { authenticatedUser, type AuthRequest } from '../../middleware/auth.middleware.js'
import { requireStorageEtag, signedStorageUrl } from '../s3/direct-requirements.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { finalize, reconcileFinalPart } from './s3-multipart-completion.js'
import { type ProviderLease, withS3Upload } from './s3-multipart-provider.js'
import { busyError, claim, expiredError, hasFinalPart, type LockedSession, type Manifest, manifestOf, partSizeOf, progress, release, snapshot, uploadIdOf } from './s3-multipart-state.js'

const partRequest = z.object({
  offset: z.number().int().nonnegative().safe(),
  bytes: z.number().int().positive().safe(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()
const ZERO_BYTES = 0n

async function input(req: AuthRequest) {
  const parsed = partRequest.safeParse(req.body)
  if (!parsed.success) throw new HttpError(HTTP.BAD_REQUEST, 'INVALID_UPLOAD_PART', 'Invalid multipart part.')
  const session = await prisma.uploadSession.findFirst({ where: { id: String(req.params.id), userId: authenticatedUser(req).id } })
  if (!session) throw expiredError()
  assertUploadIntegrity(session)
  if (session.s3PartSize === null) throw expiredError()
  const account = await prisma.connectedAccount.findFirst({
    where: { id: session.targetConnectedAccountId ?? '', userId: session.userId, provider: 's3', status: 'connected' },
    select: { id: true },
  })
  if (!account) throw new HttpError(HTTP.CONFLICT, 'ACCOUNT_DISCONNECTED', 'Storage was disconnected.')
  return { session, part: parsed.data }
}

function validate(session: UploadSession, part: z.infer<typeof partRequest>) {
  const offset = BigInt(part.offset)
  const size = BigInt(partSizeOf(session))
  const remaining = session.sizeBytes - offset
  if (offset % size !== ZERO_BYTES || remaining <= ZERO_BYTES || BigInt(part.bytes) !== (remaining < size ? remaining : size))
    throw new HttpError(HTTP.BAD_REQUEST, 'INVALID_UPLOAD_PART', 'Send exactly one aligned multipart part.')
  return { offset, next: offset + BigInt(part.bytes), number: Number(offset / size) + 1, checksum: Buffer.from(part.sha256, 'hex').toString('base64') }
}

type ExpectedPart = ReturnType<typeof validate>
type AckMode = 'replay' | 'part' | 'final' | 'final-replay'
type AckWorkMode = Exclude<AckMode, 'replay'>
type AckContext = { session: UploadSession; manifest: Manifest; expected: ExpectedPart }

function finalPartMode({ session, manifest, expected }: AckContext): AckWorkMode {
  const isFinalPart = expected.next === session.sizeBytes
  const recordedParts = manifest.etags.length
  if (recordedParts === expected.number && isFinalPart) {
    // WHY: The final manifest is durable before Complete; retries replay completion instead of an etag-count expiry.
    if (!hasFinalPart(session, manifest) || manifest.checksums.at(expected.number - 1) !== expected.checksum)
      throw offsetMismatch()
    return 'final-replay'
  }
  if (recordedParts !== expected.number - 1) throw expiredError()
  return isFinalPart ? 'final' : 'part'
}

function acknowledgementMode(context: AckContext): AckMode {
  const { session, manifest, expected } = context
  if (expected.offset < session.s3Offset) {
    if (manifest.checksums.at(expected.number - 1) !== expected.checksum) throw offsetMismatch()
    return 'replay'
  }
  if (expected.offset !== session.s3Offset) throw offsetMismatch()
  return finalPartMode(context)
}

function offsetMismatch() {
  return new HttpError(HTTP.CONFLICT, 'UPLOAD_OFFSET_MISMATCH', 'Retry from the current upload offset.')
}


function unsupported(): never {
  throw new HttpError(HTTP.BAD_GATEWAY, 'DIRECT_UPLOAD_UNSUPPORTED', 'Storage must support signed HTTPS S3 uploads with checksums.')
}

function validateSignedUrl(url: string) {
  let signed: URL
  try { signed = signedStorageUrl(url) } catch { return unsupported() }
  const headers = signed.searchParams.get('X-Amz-SignedHeaders')?.split(';') ?? []
  if (!headers.includes('content-length') || !headers.includes('x-amz-checksum-sha256') ||
      headers.some((header) => !['host', 'content-length', 'x-amz-checksum-sha256'].includes(header)))
    unsupported()
}

function verifiedEtag(uploaded: Part | undefined, { expected, bytes }: { expected: { number: number; checksum: string }; bytes: number }) {
  if (uploaded?.PartNumber !== expected.number || uploaded.Size !== bytes || (uploaded.ChecksumSHA256 !== undefined && uploaded.ChecksumSHA256 !== expected.checksum) || uploaded.ETag === undefined || uploaded.ETag === '')
    throw new HttpError(HTTP.CONFLICT, 'UPLOAD_PART_MISMATCH', 'The uploaded part did not match its expected size and checksum.')
  // WHY: Until the pinned worker verifies the whole object, rely only on S3 for part identity.
  if (uploaded.ChecksumSHA256 === undefined) requireStorageEtag(uploaded.ETag)
  return uploaded.ETag
}

export async function signUploadPart(req: AuthRequest, res: Response) {
  const { session, part } = await input(req)
  const expected = validate(session, part)
  manifestOf(session)
  if (expected.offset !== session.s3Offset) throw offsetMismatch()
  const locked = await claim(session)
  if (!locked) throw busyError()
  try {
    const result = await withS3Upload(locked, { work: async ({ client, config }) => {
      const url = await getSignedUrl(client, new UploadPartCommand({
        Bucket: config.bucket, Key: manifestOf(locked).key, UploadId: uploadIdOf(locked),
        PartNumber: expected.number, ContentLength: part.bytes, ChecksumSHA256: expected.checksum,
      }), { expiresIn: 300, signableHeaders: new Set(['content-length', 'x-amz-checksum-sha256']), unhoistableHeaders: new Set(['x-amz-checksum-sha256']) }).catch(unsupported)
      validateSignedUrl(url)
      return { url, headers: { 'x-amz-checksum-sha256': expected.checksum } }
    } })
    if (!(await release(locked))) throw busyError()
    return res.json(result)
  } catch (error) {
    await release(locked).catch(() => undefined)
    throw error
  }
}

function manifestWithPart(manifest: Manifest, { uploaded, expected, etag }: { uploaded: Part | undefined; expected: ExpectedPart; etag: string }): Manifest {
  return {
    ...manifest,
    ...(uploaded?.ChecksumSHA256 === undefined && { unreported: true as const }),
    etags: [...manifest.etags, etag],
    checksums: [...manifest.checksums, expected.checksum],
  }
}

async function saveFinalManifest(locked: LockedSession, manifest: Manifest) {
  const { count } = await prisma.uploadSession.updateMany({ where: snapshot(locked), data: { s3Parts: manifest } })
  if (!count) throw busyError()
}

type AcknowledgementWork = {
  state: { finalizing: boolean }; locked: LockedSession; lease: ProviderLease
  expected: ExpectedPart; bytes: number; mode: AckWorkMode
}

async function processAcknowledgedPart({ state, locked, lease, expected, bytes, mode }: AcknowledgementWork) {
  const lockedManifest = manifestOf(locked)
  if (mode === 'final-replay') {
    const reconciled = await reconcileFinalPart(locked, { ...lease, manifest: lockedManifest })
    state.finalizing = true
    return await finalize(locked, { ...lease, manifest: reconciled })
  }
  if (lockedManifest.etags.length !== expected.number - 1) throw busyError()
  const uploaded = await uploadedPart(lease.client, {
    target: { Bucket: lease.config.bucket, Key: lockedManifest.key, UploadId: uploadIdOf(locked) },
    number: expected.number, signal: lease.abortSignal,
  })
  const etag = verifiedEtag(uploaded, { expected, bytes })
  const updated = manifestWithPart(lockedManifest, { uploaded, expected, etag })
  if (mode === 'part') {
    if (!(await release(locked, { offset: expected.next, manifest: updated }))) throw busyError()
    return progress({ ...locked, s3Offset: expected.next })
  }
  await saveFinalManifest(locked, updated)
  state.finalizing = true
  return await finalize(locked, { ...lease, manifest: updated })
}

export async function acknowledgeUploadPart(req: AuthRequest, res: Response) {
  const { session, part } = await input(req)
  if (session.status === 'completed') return res.json(progress(session))
  const expected = validate(session, part)
  const manifest = manifestOf(session)
  const mode = acknowledgementMode({ session, manifest, expected })
  if (mode === 'replay') return res.json(progress(session))
  const locked = await claim(session)
  if (!locked) throw busyError()
  const state = { finalizing: false }
  try {
    const result = await withS3Upload(locked, {
      work: (lease) => processAcknowledgedPart({ state, locked, lease, expected, bytes: part.bytes, mode }),
    })
    return res.json(result)
  } finally {
    if (!state.finalizing) await release(locked).catch(() => undefined)
  }
}
