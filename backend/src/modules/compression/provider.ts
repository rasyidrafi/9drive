import type { ConnectedAccount, File, CompressionJob } from '@prisma/client'
import { HttpError } from '../../utils/http-error.js'
import { sourceVersion } from '../media/version.js'
import * as google from './google.js'
import * as s3 from './s3.js'

export type Source = File & { connectedAccount: ConnectedAccount }
export type StorageContext = Pick<Source, 'id' | 'connectedAccountId' | 'userId' | 'provider' | 'providerFileId' | 'connectedAccount'> & { targetFolder?: string; checksum?: string | null }
export type ObjectInfo = { id: string; size: bigint; mimeType: string; checksum: string; etag: string }
export type Session = { id: string; upload: string; offset: string; parts: string[] }
export type Job = CompressionJob & { file: Source }
export const includeFile = { file: { include: { connectedAccount: true } } } as const
export function conflict(): never {
  throw new HttpError(409, 'COMPRESSION_STALE', 'The file or compression job has changed.')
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
export async function inspectSource(job: Job) {
  const file = job.file
  const info = await current(job).inspect(file, file.providerFileId)
  if (!info?.etag || info.id !== file.providerFileId || info.size !== job.originalBytes ||
    (job.sourceEtag && job.sourceEtag !== info.etag) || (file.checksum && file.checksum !== info.checksum)) conflict()
  return info
}
export async function inspectOutput(job: Job) {
  if (!job.objectId || job.objectId === job.file.providerFileId) conflict()
  const info = await current(job).inspect(job.file, job.objectId)
  if (!info?.etag || info.id !== job.objectId || info.size !== job.outputBytes || info.mimeType !== job.outputMime ||
    (job.outputEtag && job.outputEtag !== info.etag)) conflict()
  return info
}
