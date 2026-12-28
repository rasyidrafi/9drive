import { HTTP } from '../../utils/http-status.js'
import type { ConnectedAccount, File, CompressionJob } from '@prisma/client'
import { HttpError } from '../../utils/http-error.js'
import { sourceVersion } from '../media/version.js'
import { recoverS3Version, type ExpectedVersion } from './s3-version.js'
import * as google from './google.js'
import * as s3 from './s3.js'

export type Source = File & { connectedAccount: ConnectedAccount }
export type StorageContext = Pick<Source, 'id' | 'connectedAccountId' | 'userId' | 'provider' | 'providerFileId' | 'connectedAccount'> & { targetFolder?: string; checksum?: string | null }
export type ObjectInfo = { id: string; size: bigint; mimeType: string; checksum: string; etag: string; verifiedSha256?: string; modifiedMs?: number; observedEtag?: string; versionId?: string }
export type Session = { id: string; upload: string; offset: string; parts: string[] }
export type StartUpload = { id: string; size: bigint; mime: string }
export type UploadPart = { state: Session; chunk: Buffer; total: bigint; mime: string }
export type ObjectVersion = { id: string; etag: string }
export type ObjectRange = ObjectVersion & { start: bigint; end: bigint }
export type PromoteObject = ObjectVersion & { name: string }
export type Job = CompressionJob & { file: Source }
export const includeFile = { file: { include: { connectedAccount: true } } } as const
export function conflict(): never {
  throw new HttpError(HTTP.CONFLICT, 'COMPRESSION_STALE', 'The file or compression job has changed.')
}
export function provider(file: StorageContext) {
  const account = file.connectedAccount
  if (file.userId !== account.userId || account.id !== file.connectedAccountId || account.status !== 'connected' ||
    file.provider !== account.provider) conflict()
  if (file.provider === 's3') return s3
  if (file.provider === 'google_drive') return google
  return conflict()
}
export function current(job: Job) {
  if (job.file.status !== 'active' || job.file.deletedAt || job.file.userId !== job.userId ||
    job.sourceVersion !== sourceVersion(job.file)) conflict()
  return provider(job.file)
}
function requireEtag(info: ObjectInfo | null | undefined) {
  if (typeof info?.etag !== 'string' || info.etag === '') conflict()
  return info
}
export async function inspectVersion(file: StorageContext, expected: ExpectedVersion & { id: string }) {
  const info = await provider(file).inspect(file, expected.id)
  if (info?.etag !== '""' || file.provider !== 's3') return info
  if (expected.etag === null) return info
  const recovered = await recoverS3Version(file, { info, expected }).catch(conflict)
  if (recovered.verifiedSha256 === undefined) conflict()
  return recovered
}
export async function inspectSource(job: Job) {
  const file = job.file
  current(job)
  const info = requireEtag(await inspectVersion(file, { id: file.providerFileId, etag: job.sourceEtag,
    size: job.originalBytes, sha256: file.contentSha256 ?? file.pendingSha256 }))
  if (info.id !== file.providerFileId || info.size !== job.originalBytes ||
    ((job.sourceEtag ?? '') !== '' && job.sourceEtag !== info.etag) ||
    ((file.checksum ?? '') !== '' && file.checksum !== info.checksum)) conflict()
  return info
}
export async function inspectOutput(job: Job) {
  if (job.objectId === null || job.objectId === '' || job.objectId === job.file.providerFileId) conflict()
  current(job)
  const info = requireEtag(await inspectVersion(job.file, { id: job.objectId, etag: job.outputEtag,
    size: job.outputBytes, sha256: job.sha256 }))
  if (info.id !== job.objectId || info.size !== job.outputBytes || info.mimeType !== job.outputMime ||
    ((job.outputEtag ?? '') !== '' && job.outputEtag !== info.etag)) conflict()
  return info
}
