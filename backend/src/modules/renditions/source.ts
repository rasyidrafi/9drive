import { requestPublicationCheck } from './publication-check.js'
import { prisma } from '../../config/prisma.js'
import { sourceVersion } from '../media/version.js'
import { sameOutputPin, type provider } from '../compression/provider.js'
import { datedPinParts, sameValidatorGeneration } from '../s3/source-condition.js'
import { abortable, abortFailure, changed, unavailable, type SourceFile, type SourceRange } from './source-provider.js'

type Provider = ReturnType<typeof provider>
type ObjectInfo = NonNullable<Awaited<ReturnType<Provider['inspect']>>>
type Rejection = 'MISSING' | 'IDENTITY' | 'CHECKSUM' | 'DATED_GENERATION' | 'MEDIA_TYPE'

function rejectSource(reason: Rejection): never {
  console.warn('[renditions] Source inspection rejected:', reason)
  throw changed()
}

function matchesIdentity(info: ObjectInfo, { file, total }: { file: SourceFile; total: bigint }) {
  return info.id === file.providerFileId && info.size === total && typeof info.etag === 'string' && info.etag.length > 0
}

/* WHY: A dated pin binds the generation by digest. When the gateway now
 * presents that same generation with a strong (possibly synthesized) ETag,
 * identity + size + the pin's digest matching the file's current content
 * hash prove it is the same bytes; only the validator form changed. */
function isDatedRepin({ file, info, total }: { file: SourceFile; info: ObjectInfo; total: bigint }) {
  const dated = datedPinParts(file.checksum ?? '')
  return dated !== null && file.contentSha256 !== null && dated.digest === file.contentSha256 && info.size === total
}

export async function inspectVersion(file: SourceFile, { store, total, signal }: SourceRange & { store: Provider }): Promise<ObjectInfo> {
  let info: Awaited<ReturnType<Provider['inspect']>>
  try {
    info = await abortable(signal, { work: () => store.inspect(file, file.providerFileId) })
  } catch {
    if (signal.aborted) throw abortFailure(signal)
    console.warn('[renditions] Source inspection unavailable')
    throw unavailable()
  }
  if (!info) rejectSource('MISSING')
  if (!matchesIdentity(info, { file, total })) rejectSource('IDENTITY')
  const matches = await matchesPublishedOutput(file, info)
  if (!matches || !hasExpectedMimeType(info, file)) {
    await requestPublicationCheck(file, info.etag)
    if (matches) rejectSource('MEDIA_TYPE')
    if (isDatedRepin({ file, info, total })) return info
    rejectSource(info.etag === '""' ? 'DATED_GENERATION' : 'CHECKSUM')
  }
  return info
}

function isDatedFallback(file: SourceFile, info: ObjectInfo) {
  return file.provider === 's3' && info.etag === '""' && info.checksum === info.etag &&
    info.modifiedMs !== undefined && file.compressedVersion === sourceVersion(file) &&
    file.contentSha256 !== null && file.checksum !== null
}

/* WHY: An immutable compression key can lose its S3 ETag. Only accept a blank
 * validator when the committed version, SHA-256, size and provider timestamp all match.
 * The file checksum and the job output ETag may hold different representations
 * (dated pin vs strong ETag) of that same committed generation. */
async function matchesPublishedOutput(file: SourceFile, info: ObjectInfo) {
  if (hasExpectedChecksum(info, file.checksum)) return true
  if (!isDatedFallback(file, info)) return false
  const published = await prisma.compressionJob.findFirst({ where: {
    userId: file.userId, fileId: file.id, status: 'completed', objectId: info.id, sha256: file.contentSha256,
    outputBytes: info.size, outputMime: file.mimeType,
  }, select: { id: true, outputEtag: true, outputModifiedAt: true } })
  if (published === null || published.outputEtag === null || published.outputEtag === '') return false
  const knownModifiedMs = published.outputModifiedAt?.getTime()
  return sameValidatorGeneration({ first: file.checksum ?? '', second: published.outputEtag,
    digest: file.contentSha256 }) && sameOutputPin({ pin: published.outputEtag, info, expected: {
    digest: file.contentSha256, size: info.size, knownModifiedMs,
  } })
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
