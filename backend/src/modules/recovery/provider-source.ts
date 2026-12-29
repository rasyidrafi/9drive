import { inspectS3ForRecovery } from './provider-s3.js'
import { createHash } from 'node:crypto'
import { prisma } from '../../config/prisma.js'
import { provider, type ObjectInfo } from '../compression/provider.js'
import type { Asset } from '../compression/validate.js'
import { sourceVersion } from '../media/version.js'
import { abortable, openSource } from '../renditions/source-provider.js'
import { hasUsableEtag, openContent } from '../uploads/content-verification-source.js'
import type { RecoveryClaim } from './job.js'
import { RecoverySourceError } from './staged-source.js'

const zero = 0n
const lastByte = 1n

function requirePinned(info: ObjectInfo | null, expected: { id: string; size: bigint }): ObjectInfo {
  if (info === null || info.id !== expected.id || info.size !== expected.size) throw new RecoverySourceError('SOURCE_CHANGED')
  return info
}

function strongValidator(etag: string) {
  return hasUsableEtag(etag) && /^"[^"\x00-\x1f\x7f]+"$/.test(etag)
}

function canReadPrefix(file: { provider: string; checksum: string | null }, pinned: ObjectInfo): boolean {
  if (!strongValidator(pinned.etag)) return false
  const checksum = file.provider === 'google_drive' ? file.checksum?.toLowerCase() : file.checksum
  return checksum != null && checksum !== '' && checksum === pinned.checksum
}

export async function openRecoveryGeneration(claim: RecoveryClaim, signal: AbortSignal) {
  const { job } = claim
  const file = await prisma.file.findFirst({ where: { id: job.fileId, userId: job.userId, status: 'active', deletedAt: null,
    user: { status: 'active' }, connectedAccount: { status: 'connected' }, contentSha256: job.sourceSha256, pendingSha256: null },
  include: { connectedAccount: true } })
  if (file?.connectedAccount == null || sourceVersion(file) !== job.sourceVersion) throw new RecoverySourceError('SOURCE_CHANGED')
  const account = { ...file, connectedAccount: file.connectedAccount }
  const store = provider(account)
  const inspect = () => file.provider === 's3' ? inspectS3ForRecovery(account, signal)
    : abortable(signal, { work: () => store.inspect(account, file.providerFileId) })
  const pinned = requirePinned(await inspect(), { id: file.providerFileId, size: job.sourceBytes })
  const conditional = canReadPrefix(file, pinned)
  const strong = strongValidator(pinned.etag)
  const asset: Asset = {
    mimeType: file.mimeType, size: pinned.size,
    async open(start, end) {
      if (start !== zero || end < start || end >= pinned.size) throw new RangeError('Invalid recovery source range')
      if (!strong && end !== pinned.size - lastByte) throw new RangeError('A weak generation requires a full read')
      const opened = strong
        ? await openSource(account, { etag: pinned.etag, length: end + lastByte, total: pinned.size, signal })
        : await openContent({ file: account, version: file.provider === 's3' ? { ...pinned, etag: '' } : pinned, expectedDigest: job.sourceSha256 ?? undefined, signal })
      opened.body.once('close', opened.close)
      return opened.body
    },
  }
  async function assertPinnedGeneration() {
    const info = await inspect()
    if (!info || info.id !== pinned.id || info.size !== pinned.size || info.etag !== pinned.etag ||
      info.checksum !== pinned.checksum || info.versionId !== pinned.versionId || info.modifiedMs !== pinned.modifiedMs) {
      throw new RecoverySourceError('SOURCE_CHANGED')
    }
  }
  return { asset, conditional, async recheck() {
    await assertPinnedGeneration()
    if (!strong) {
      await assertCurrentDigest(asset, { expected: job.sourceSha256, signal })
      await assertPinnedGeneration()
    }
  } }
}

async function assertCurrentDigest(asset: Asset, { expected, signal }: { expected: string | null; signal: AbortSignal }) {
  const body = await asset.open(zero, asset.size - lastByte)
  const abort = () => body.destroy()
  signal.addEventListener('abort', abort, { once: true })
  try {
    const digest = createHash('sha256')
    let length = zero
    for await (const chunk of body) {
      signal.throwIfAborted()
      const bytes = chunk as Buffer
      length += BigInt(bytes.length)
      if (length > asset.size) throw new RecoverySourceError('INCOMPLETE_TRANSFER')
      digest.update(bytes)
    }
    signal.throwIfAborted()
    if (length !== asset.size) throw new RecoverySourceError('INCOMPLETE_TRANSFER')
    if (digest.digest('hex') !== expected) throw new RecoverySourceError('SOURCE_CHANGED')
  } finally {
    signal.removeEventListener('abort', abort)
    body.destroy()
  }
}
