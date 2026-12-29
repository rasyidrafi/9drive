import { recoveryEnabled, sourceVerifiedInTransaction } from '../recovery/job.js'
import type { File, Prisma } from '@prisma/client'
import { createHash } from 'node:crypto'
import { addAbortSignal, type Readable } from 'node:stream'
import { prisma } from '../../config/prisma.js'
import type { ObjectInfo, Source } from '../compression/provider.js'
import { abortable } from '../renditions/source-provider.js'
import { hasUsableEtag, inspectContent, invalidContent, openContent, requireSameVersion } from './content-verification-source.js'

type HashOptions = { file: Source; version: ObjectInfo; signal: AbortSignal }
const ZERO_BYTES = 0n

function currentVersion(file: File): Prisma.FileWhereInput {
  const { id, userId, connectedAccountId, provider, providerFileId, sizeBytes, checksum, mimeType,
    compressedVersion, contentSha256, pendingSha256 } = file
  return {
    id, userId, connectedAccountId, provider, providerFileId, sizeBytes, checksum, mimeType,
    compressedVersion, contentSha256, pendingSha256, status: 'active', deletedAt: null,
    connectedAccount: { userId, provider, status: 'connected' }, user: { status: 'active' },
  }
}

async function hashBody(body: Readable, { file, version, signal }: HashOptions) {
  const sha256 = createHash('sha256')
  const driveMd5 = file.provider === 'google_drive' ? createHash('md5') : undefined
  let received = ZERO_BYTES
  for await (const value of addAbortSignal(signal, body)) {
    signal.throwIfAborted()
    if (!(value instanceof Uint8Array)) throw invalidContent()
    received += BigInt(value.byteLength)
    if (received > version.size) throw invalidContent()
    sha256.update(value)
    driveMd5?.update(value)
  }
  if (received !== version.size || (driveMd5 && driveMd5.digest('hex') !== version.checksum)) throw invalidContent()
  return sha256.digest('hex')
}

function expectedUploadDigest(file: Source, version: ObjectInfo): string | undefined {
  const claim = file.pendingSha256
  if (file.provider !== 's3' || hasUsableEtag(version.etag) || claim === null || !/^[a-f\d]{64}$/i.test(claim)) return
  return claim.toLowerCase()
}

function assertVerifiedVersion({ before, after, expectedDigest, result }: {
  before: ObjectInfo; after: ObjectInfo; expectedDigest?: string; result: string
}) {
  if (expectedDigest === undefined) return requireSameVersion(before, after)
  // WHY: An empty ETag is not a validator. Only the expected bytes can prove this upload.
  requireSameVersion(before, after)
  if (result !== expectedDigest || after.id !== before.id || after.size !== before.size ||
      after.modifiedMs !== before.modifiedMs || after.versionId !== before.versionId) throw invalidContent()
}

async function readVerifiedContent(options: { file: Source; signal: AbortSignal }) {
  const { signal } = options
  try {
    const version = await inspectContent(options)
    const expectedDigest = expectedUploadDigest(options.file, version)
    const download = await openContent({ ...options, version, expectedDigest })
    let result: string
    try {
      result = await hashBody(download.body, { ...options, version })
    } finally {
      download.close()
    }
    assertVerifiedVersion({ before: version, after: await inspectContent(options), expectedDigest, result })
    return result
  } catch {
    signal.throwIfAborted()
    // WHY: Provider errors may contain request details that must not reach worker logs.
    throw invalidContent()
  }
}

export async function verifyFileContent(file: File, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  if (file.status !== 'active' || file.deletedAt !== null || file.sizeBytes < ZERO_BYTES) return
  const where = currentVersion(file)
  const current = await abortable(signal, {
    work: () => prisma.file.findFirst({ where, include: { connectedAccount: true } }),
  })
  if (current === null) return

  const contentSha256 = await readVerifiedContent({ file: current, signal })
  signal.throwIfAborted()
  await prisma.$transaction(async tx => {
    const updated = await tx.file.updateMany({ where, data: {
      contentSha256, pendingSha256: null, verifyAfter: null,
      ...(file.compressedVersion === null ? { originalSha256: contentSha256, originalSizeBytes: file.sizeBytes } : {}),
    } })
    if (updated.count !== 1) return
    const verified = await tx.file.findFirst({ where: { id: file.id, userId: file.userId } })
    if (verified) await sourceVerifiedInTransaction(tx, { file: verified, enabled: recoveryEnabled() })
  })
}
