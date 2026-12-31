import { sameValidatorGeneration, sourcePin } from '../s3/source-condition.js'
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
export type ReadOptions = { signal?: AbortSignal; timeoutMs?: number }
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
const datedPin = /^modified:(\d{1,15}):([0-9a-f]{64}|verify)$/
const strongEtag = /^"[^"\x00-\x1f\x7f]+"$/
const SECOND_MS = 1000
// WHY: Mirrors maxEtagLength in s3/direct-requirements.ts (not exported
// WHY: there); a stored pin longer than any legal strong ETag never matches.
const MAX_PIN_LENGTH = 1024

// WHY: Gateways can lose the strong ETag shortly after upload (Filen reports
// WHY: ""). Outputs are then bound by exact Last-Modified + size + the job's
// WHY: SHA-256 digest, reusing the dated source pin scheme. A "" ETag alone
// WHY: never verifies: outputPin throws without a second-aligned modifiedMs
// WHY: and a valid digest, and sameOutputPin requires size, modified and
// WHY: digest to match the stored pin. Callers must still check size/mime.
export function outputPin(info: ObjectInfo, digest: string | null | undefined): string {
  return sourcePin({ etag: info.observedEtag ?? info.etag, modifiedMs: info.modifiedMs }, { digest: digest ?? null })
}

type OutputPinExpected = { digest?: string | null; size?: bigint | null; knownModifiedMs?: number }
type SamePinInfo = Pick<ObjectInfo, 'etag' | 'observedEtag' | 'modifiedMs' | 'size'>

export type SameOutputPinOptions = { pin: string; info: SamePinInfo; expected: OutputPinExpected }

function isDatedPinMatch(options: SameOutputPinOptions) {
  const { pin, info, expected } = options
  const dated = datedPin.exec(pin)
  if (!dated) return null
  const modifiedMs = Number(dated[1])
  return dated[2] !== 'verify' && expected.digest != null && dated[2] === expected.digest &&
    modifiedMs > 0 && modifiedMs % SECOND_MS === 0 && info.modifiedMs === modifiedMs
}

function isStrongPinMatch(options: SameOutputPinOptions) {
  const { pin, info, expected } = options
  if (pin.length > MAX_PIN_LENGTH || !strongEtag.test(pin)) return false
  const live = info.observedEtag ?? info.etag
  if (live !== '""') return live === pin
  // WHY: Rows stored before the flip hold the strong ETag. The timestamp
  // WHY: recorded while it was visible still binds this exact generation.
  const { knownModifiedMs } = expected
  return expected.digest != null && /^[a-f0-9]{64}$/.test(expected.digest) &&
    knownModifiedMs !== undefined && knownModifiedMs > 0 && info.modifiedMs === knownModifiedMs
}

export function sameOutputPin(...args: [pin: string, info: SamePinInfo, expected: OutputPinExpected] | [options: SameOutputPinOptions]) {
  const options: SameOutputPinOptions = typeof args[0] === 'string'
    ? { pin: args[0], info: args[1] as SamePinInfo, expected: args[2] as OutputPinExpected }
    : args[0]
  const { info, expected } = options
  if (expected.size != null && info.size !== expected.size) return false
  return isDatedPinMatch(options) ?? isStrongPinMatch(options)
}

function pinOutput(info: ObjectInfo, digest: string | null | undefined) {
  const etag = outputPin(info, digest)
  // WHY: HEAD checksums fall back to the ETag; a lost ETag must not be
  // WHY: persisted as a file checksum. The canonical pin replaces it.
  const checksum = info.checksum !== '' && info.checksum !== '""' ? info.checksum : etag
  return { ...info, etag, observedEtag: info.observedEtag ?? info.etag, checksum }
}

export async function inspectVersion(file: StorageContext, options: ExpectedVersion & { id: string } & ReadOptions) {
  const { signal, timeoutMs, ...expected } = options
  const info = await provider(file).inspect(file, { id: expected.id, signal, timeoutMs })
  return info === null ? null : pinOutput(info, expected.sha256)
}
function pinChanged({ stored, currentPin, digest }: { stored: string | null | undefined; currentPin: string; digest: string | null }): boolean {
  const pin = stored ?? ''
  return pin !== '' && pin !== currentPin &&
    !sameValidatorGeneration({ first: pin, second: currentPin, digest: digest ?? undefined })
}

function sourceConflicts(job: Job, info: ObjectInfo): boolean {
  const file = job.file
  return info.id !== file.providerFileId || info.size !== job.originalBytes ||
    pinChanged({ stored: job.sourceEtag, currentPin: info.etag, digest: file.contentSha256 }) ||
    pinChanged({ stored: file.checksum, currentPin: info.checksum, digest: file.contentSha256 })
}

export async function inspectSource(job: Job, options: ReadOptions = {}) {
  const file = job.file
  current(job)
  const observed = await provider(file).inspect(file, { id: file.providerFileId, ...options })
  if (!observed) conflict()
  const info = { ...observed, etag: sourcePin(observed, { digest: file.contentSha256 }) }
  if (sourceConflicts(job, info)) conflict()
  return info
}
async function outputHead(job: Job, options: ReadOptions) {
  if (job.objectId == null || job.objectId === '' || job.objectId === job.file.providerFileId) conflict()
  const info = await current(job).inspect(job.file, { id: job.objectId, ...options })
  if (!info || info.id !== job.objectId || info.size !== job.outputBytes || info.mimeType !== job.outputMime) conflict()
  return info
}

function checkedOutput(job: Job, info: ObjectInfo) {
  if (job.outputEtag != null && job.outputEtag !== '' &&
    !sameOutputPin({ pin: job.outputEtag, info, expected: { digest: job.sha256, size: job.outputBytes, knownModifiedMs: job.outputModifiedAt?.getTime() } })) conflict()
  return pinOutput(info, job.sha256)
}

export async function inspectOutput(job: Job, options: ReadOptions = {}) {
  return checkedOutput(job, await outputHead(job, options))
}

export async function inspectOutputForRead(job: Job, options: ReadOptions = {}) {
  const info = await outputHead(job, options)
  if (job.workerProof == null || job.sha256 == null || !['review', 'completed'].includes(job.status) ||
    job.outputEtag == null || job.outputEtag === '' ||
    !sameOutputPin({ pin: job.outputEtag, info, expected: { digest: job.sha256, size: job.outputBytes, knownModifiedMs: job.outputModifiedAt?.getTime() } })) conflict()
  return pinOutput(info, job.sha256)
}
