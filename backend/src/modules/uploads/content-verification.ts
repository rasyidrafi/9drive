import type { File, Prisma } from '@prisma/client'
import { createHash } from 'node:crypto'
import { addAbortSignal, type Readable } from 'node:stream'
import { prisma } from '../../config/prisma.js'
import type { ObjectInfo, Source } from '../compression/provider.js'
import { abortable } from '../renditions/source-provider.js'
import { inspectContent, invalidContent, openContent, requireSameVersion } from './content-verification-source.js'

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

async function readVerifiedContent(options: { file: Source; signal: AbortSignal }) {
  const { signal } = options
  try {
    const version = await inspectContent(options)
    const download = await openContent({ ...options, version })
    let result: string
    try {
      result = await hashBody(download.body, { ...options, version })
    } finally {
      download.close()
    }
    requireSameVersion(version, await inspectContent(options))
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
  await prisma.file.updateMany({ where, data: {
    contentSha256, pendingSha256: null, verifyAfter: null,
    ...(file.compressedVersion === null ? { originalSha256: contentSha256, originalSizeBytes: file.sizeBytes } : {}),
  } })
}
