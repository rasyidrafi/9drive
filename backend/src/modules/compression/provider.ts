import { sameReadGeneration, sourcePin } from '../s3/source-condition.js'
import { requireStorageEtag } from '../s3/direct-requirements.js'
import { HTTP } from '../../utils/http-status.js'
import type { ConnectedAccount, File, CompressionJob } from '@prisma/client'
import { HttpError } from '../../utils/http-error.js'
import { sourceVersion } from '../media/version.js'
import * as s3 from './s3.js'

export type Source = File & { connectedAccount: ConnectedAccount }
export type StorageContext = Pick<Source, 'id' | 'connectedAccountId' | 'userId' | 'provider' | 'providerFileId' | 'connectedAccount'>
export type ObjectInfo = { id: string; size: bigint; mimeType: string; checksum: string; etag: string; verifiedSha256?: string; modifiedMs?: number; observedEtag?: string; versionId?: string }
export type Session = { id: string; upload: string; offset: string; parts: string[] }
export type StartUpload = { id: string; size: bigint; mime: string }
export type ObjectVersion = { id: string; etag: string }
type ExpectedVersion = { etag: string | null; size: bigint | null; sha256?: string | null }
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
  throw new HttpError(HTTP.SERVICE_UNAVAILABLE, 'COMPRESSION_DIRECT_UNAVAILABLE', 'Direct S3 transfer is unavailable.')
}
export function current(job: Job) {
  if (job.file.status !== 'active' || job.file.deletedAt || job.file.userId !== job.userId ||
    job.sourceVersion !== sourceVersion(job.file)) conflict()
  return provider(job.file)
}
function requireEtag(info: ObjectInfo | null | undefined) {
  if (!info) conflict()
  requireStorageEtag(info.etag)
  return info
}
export async function inspectVersion(file: StorageContext, expected: ExpectedVersion & { id: string }) {
  const info = await provider(file).inspect(file, expected.id)
  return info === null ? null : requireEtag(info)
}
export async function inspectSource(job: Job) {
  const file = job.file
  current(job)
  const observed = await provider(file).inspect(file, file.providerFileId)
  if (!observed) conflict()
  const info = { ...observed, etag: sourcePin(observed, { digest: file.contentSha256 }) }
  if (info.id !== file.providerFileId || info.size !== job.originalBytes ||
    ((job.sourceEtag ?? '') !== '' && job.sourceEtag !== info.etag) ||
    ((file.checksum ?? '') !== '' && file.checksum !== info.checksum)) conflict()
  return info
}
async function outputHead(job: Job) {
  if (job.objectId == null || job.objectId === '' || job.objectId === job.file.providerFileId) conflict()
  const info = await current(job).inspect(job.file, job.objectId)
  if (!info || info.id !== job.objectId || info.size !== job.outputBytes || info.mimeType !== job.outputMime) conflict()
  return info
}

function checkedOutput(job: Job, info: ObjectInfo) {
  if (job.outputEtag != null && job.outputEtag !== '' && job.outputEtag !== info.etag) conflict()
  return requireEtag(info)
}

export async function inspectOutput(job: Job) {
  return checkedOutput(job, await outputHead(job))
}

export async function inspectOutputForRead(job: Job) {
  const info = await outputHead(job)
  if (info.etag !== '""') return checkedOutput(job, info)
  if (job.workerProof == null || job.sha256 == null || !['review', 'completed'].includes(job.status) ||
    !sameReadGeneration({ etag: info.etag, version: info.versionId ?? null,
      modifiedAt: info.modifiedMs === undefined ? null : new Date(info.modifiedMs) },
    { etag: job.outputEtag, version: null, modifiedAt: job.outputModifiedAt })) conflict()
  return info
}
