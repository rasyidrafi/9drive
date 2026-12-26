import type { File, Prisma } from '@prisma/client'
import { createHash } from 'node:crypto'
import { addAbortSignal, type Readable } from 'node:stream'
import { prisma } from '../../config/prisma.js'
import type { ObjectInfo, Source } from '../compression/provider.js'
import { abortable } from '../renditions/source-provider.js'
import { inspectContent, invalidContent, openContent, requireSameVersion } from './content-verification-source.js'
import { imageBuffer, visualHash } from './content-verification-visual.js'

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
  const image = imageBuffer(file)
  let received = ZERO_BYTES
  for await (const value of addAbortSignal(signal, body)) {
    signal.throwIfAborted()
    if (!(value instanceof Uint8Array)) throw invalidContent()
    const offset = received
    received += BigInt(value.byteLength)
    if (received > version.size) throw invalidContent()
    sha256.update(value)
    driveMd5?.update(value)
    image?.set(value, Number(offset))
  }
  if (received !== version.size || (driveMd5 && driveMd5.digest('hex') !== version.checksum)) throw invalidContent()
  return { contentSha256: sha256.digest('hex'), image }
}

async function readVerifiedContent(options: { file: Source; signal: AbortSignal }) {
  const { signal } = options
  try {
    const version = await inspectContent(options)
    const download = await openContent({ ...options, version })
    let result: Awaited<ReturnType<typeof hashBody>>
    try {
      result = await hashBody(download.body, { ...options, version })
    } finally {
      download.close()
    }
    const hash = await visualHash(result.image, signal)
    requireSameVersion(version, await inspectContent(options))
    return { contentSha256: result.contentSha256, visualHash: hash }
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

  const verified = await readVerifiedContent({ file: current, signal })
  signal.throwIfAborted()
  await prisma.file.updateMany({ where, data: {
    ...verified, pendingSha256: null, verifyAfter: null,
    ...(file.compressedVersion === null ? { originalSha256: verified.contentSha256, originalSizeBytes: file.sizeBytes } : {}),
  } })
}
