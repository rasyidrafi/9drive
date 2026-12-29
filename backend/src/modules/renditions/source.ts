import { prisma } from '../../config/prisma.js'
import { sourceVersion } from '../media/version.js'
import type { provider } from '../compression/provider.js'
import { abortable, abortFailure, changed, unavailable, type SourceFile, type SourceRange } from './source-provider.js'

type Provider = ReturnType<typeof provider>
type ObjectInfo = NonNullable<Awaited<ReturnType<Provider['inspect']>>>
export async function inspectVersion(file: SourceFile, { store, total, signal }: SourceRange & { store: Provider }): Promise<ObjectInfo> {
  let info: Awaited<ReturnType<Provider['inspect']>>
  try {
    info = await abortable(signal, { work: () => store.inspect(file, file.providerFileId) })
  } catch {
    if (signal.aborted) throw abortFailure(signal)
    throw unavailable()
  }
  if (!info || info.id !== file.providerFileId || info.size !== total ||
      typeof info.etag !== 'string' || !info.etag) throw changed()
  if (!await matchesPublishedOutput(file, info)) throw changed()
  if (!hasExpectedMimeType(info, file)) throw changed()
  return info
}

/* WHY: An immutable compression key can lose its S3 ETag. Only accept a blank
 * validator when the committed version, SHA-256, size and provider timestamp all match. */
async function matchesPublishedOutput(file: SourceFile, info: ObjectInfo) {
  if (hasExpectedChecksum(info, file.checksum)) return true
  if (file.provider !== 's3' || info.etag !== '""' || info.checksum !== info.etag || info.modifiedMs === undefined ||
      file.compressedVersion !== sourceVersion(file) || file.contentSha256 == null || file.checksum == null) return false
  const published = await prisma.compressionJob.findFirst({ where: {
    userId: file.userId, fileId: file.id, status: 'completed', objectId: info.id, sha256: file.contentSha256,
    outputBytes: info.size, outputMime: file.mimeType, outputEtag: file.checksum, outputModifiedAt: new Date(info.modifiedMs),
  }, select: { id: true } })
  return published !== null
}

function hasExpectedChecksum(info: ObjectInfo, checksum: SourceFile['checksum']): boolean {
  const expected = checksum ?? ''
  if (expected === '') return true
  return typeof info.checksum === 'string' && info.checksum !== '' && info.checksum.toLowerCase() === expected.toLowerCase()
}

function hasExpectedMimeType(info: ObjectInfo, file: SourceFile): boolean {
  const mimeType = file.storageMimeType ?? file.mimeType
  return !info.mimeType || info.mimeType.toLowerCase() === mimeType.toLowerCase()
}
