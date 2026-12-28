import type { OwnedFile } from './people-thumbnail.js'
import { unavailable } from './still-preview-source.js'
import { HeadObjectCommand, type HeadObjectCommandOutput } from '@aws-sdk/client-s3'
import { abortable } from '../media-frames/abortable.js'
import { normalizeHeaders } from '../files/stream-google-file.js'
import { getAuthedGoogleClient } from '../google/google.service.js'
import { acquireS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'

const PROOF_TIMEOUT_MS = 8_000
const HTTP_OK_MIN = 200
const HTTP_OK_MAX = 299
const DRIVE_INTEGER_PATTERN = /^\d+$/
const S3_NULL_VERSION = 'null'
const GOOGLE_DRIVE_API = 'https://www.googleapis.com/drive/v3/files'

type DriveProofBody = {
  id?: unknown
  version?: unknown
  size?: unknown
  trashed?: unknown
  mimeType?: unknown
}


function proofSignal(callerSignal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(PROOF_TIMEOUT_MS)
  return callerSignal !== undefined ? AbortSignal.any([callerSignal, timeout]) : timeout
}

function hasOkStatus(status: number | undefined): boolean {
  return status === undefined || (status >= HTTP_OK_MIN && status < HTTP_OK_MAX)
}

function strongEtag(etag: unknown): etag is string {
  return typeof etag === 'string' && etag !== '' && !etag.startsWith('W/')
}

function validByteSize(size: number | undefined, expected: bigint): size is number {
  return size !== undefined && Number.isSafeInteger(size) && size >= 0 && BigInt(size) === expected
}

function parseS3Proof(response: HeadObjectCommandOutput, expectedSize: bigint): string | null {
  if (!strongEtag(response.ETag) || !hasOkStatus(response.$metadata.httpStatusCode)) return null
  if (!validByteSize(response.ContentLength, expectedSize)) return null
  const size = response.ContentLength
  const versionId =
    typeof response.VersionId === 'string' && response.VersionId !== S3_NULL_VERSION
      ? response.VersionId
      : null
  return JSON.stringify(['s3', response.ETag, versionId, size])
}

async function captureS3Proof(file: OwnedFile, signal: AbortSignal): Promise<string | null> {
  const config = await abortable(signal, () =>
    getS3ConfigForAccount(file.connectedAccountId, file.userId))
  const { client, release } = acquireS3Client(config, { maxAttempts: 1 })
  try {
    const response = await abortable(signal, () => client.send(
      new HeadObjectCommand({ Bucket: config.bucket, Key: file.providerFileId }),
      { abortSignal: signal },
    ))
    return parseS3Proof(response, file.sizeBytes)
  } finally {
    release({ retire: signal.aborted })
  }
}

function driveSizeMatches(raw: unknown, expected: bigint): boolean {
  if (typeof raw !== 'string' || !DRIVE_INTEGER_PATTERN.test(raw)) return false
  return BigInt(raw) === expected
}

function parseDriveProof(file: OwnedFile, body: DriveProofBody): string | null {
  if (body.id !== file.providerFileId || body.trashed !== false) return null
  if (typeof body.version !== 'string' || !DRIVE_INTEGER_PATTERN.test(body.version)) return null
  if (!driveSizeMatches(body.size, file.sizeBytes)) return null
  if (typeof body.mimeType !== 'string') return null
  const mimeType = body.mimeType.toLowerCase()
  if (mimeType !== file.mimeType.toLowerCase()) return null
  return JSON.stringify(['google_drive', body.version, Number(body.size), mimeType])
}

async function captureGoogleProof(file: OwnedFile, signal: AbortSignal): Promise<string | null> {
  const auth = await abortable(signal, () => getAuthedGoogleClient(file.connectedAccount))
  const headers = normalizeHeaders(await abortable(signal, () => auth.getRequestHeaders()))
  const url =
    `${GOOGLE_DRIVE_API}/${encodeURIComponent(file.providerFileId)}` +
    '?fields=id,version,size,trashed,mimeType&supportsAllDrives=true'
  const response = await fetch(url, {
    headers: { ...headers, 'Accept-Encoding': 'identity' },
    signal,
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    return null
  }
  const raw: unknown = await response.json()
  if (typeof raw !== 'object' || raw === null) return null
  return parseDriveProof(file, raw)
}


// DESIGN: Only live provider validators rechecked per hit allow retention; otherwise single-flight only.
export async function captureProviderProof(
  file: OwnedFile,
  callerSignal?: AbortSignal,
): Promise<string | null> {
  const signal = proofSignal(callerSignal)
  try {
    if (file.provider === 's3') return await captureS3Proof(file, signal)
    if (file.provider === 'google_drive') return await captureGoogleProof(file, signal)
    return null
  } catch {
    if (signal.aborted) throw unavailable()
    return null
  }
}
