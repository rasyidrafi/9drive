import type { OwnedFile } from './people-thumbnail.js'
import { unavailable } from './still-preview-source.js'
import { HeadObjectCommand, type HeadObjectCommandOutput } from '@aws-sdk/client-s3'
import { abortable } from '../media-frames/abortable.js'
import { normalizeHeaders } from '../files/stream-google-file.js'
import { getAuthedGoogleClient } from '../google/google.service.js'
import { acquireS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'
import { s3ObjectProof } from './s3-proof.js'

const PROOF_TIMEOUT_MS = 8_000
const HTTP_OK_MIN = 200
const HTTP_OK_MAX = 299
const DRIVE_INTEGER_PATTERN = /^\d+$/
const GOOGLE_DRIVE_API = 'https://www.googleapis.com/drive/v3/files'

type DriveProofBody = {
  id?: unknown
  version?: unknown
  size?: unknown
  trashed?: unknown
  mimeType?: unknown
}

export type ProviderProofStatus =
  | { kind: 'validator'; proof: string }
  | { kind: 's3_unusable_validator' }
  | { kind: 'unavailable' }


function proofSignal(callerSignal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(PROOF_TIMEOUT_MS)
  return callerSignal !== undefined ? AbortSignal.any([callerSignal, timeout]) : timeout
}

function hasOkStatus(status: number | undefined): boolean {
  return status === undefined || (status >= HTTP_OK_MIN && status < HTTP_OK_MAX)
}

function validByteSize(size: number | undefined, expected: bigint): size is number {
  return size !== undefined && Number.isSafeInteger(size) && size >= 0 && BigInt(size) === expected
}

function parseS3Proof(response: HeadObjectCommandOutput, expectedSize: bigint): ProviderProofStatus {
  if (!hasOkStatus(response.$metadata.httpStatusCode) || !validByteSize(response.ContentLength, expectedSize))
    return { kind: 'unavailable' }
  const etag = typeof response.ETag === 'string' ? response.ETag.trim() : undefined
  if (etag === '' || etag === '""' || (etag !== undefined && /^W\//i.test(etag)))
    return { kind: 's3_unusable_validator' }
  const proof = s3ObjectProof({ etag: response.ETag, versionId: response.VersionId, size: response.ContentLength })
  return proof === null ? { kind: 's3_unusable_validator' } : { kind: 'validator', proof }
}

async function captureS3Proof(file: OwnedFile, signal: AbortSignal): Promise<ProviderProofStatus> {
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


// DESIGN: Retained crop proofs are either live provider validators or exact bytes verified against the DB digest.
export async function captureProviderProofStatus(
  file: OwnedFile,
  callerSignal?: AbortSignal,
): Promise<ProviderProofStatus> {
  const signal = proofSignal(callerSignal)
  try {
    if (file.provider === 's3') return await captureS3Proof(file, signal)
    if (file.provider === 'google_drive') {
      const proof = await captureGoogleProof(file, signal)
      return proof === null ? { kind: 'unavailable' } : { kind: 'validator', proof }
    }
    return { kind: 'unavailable' }
  } catch {
    if (signal.aborted) throw unavailable()
    return { kind: 'unavailable' }
  }
}

export async function captureProviderProof(
  file: OwnedFile,
  callerSignal?: AbortSignal,
): Promise<string | null> {
  const result = await captureProviderProofStatus(file, callerSignal)
  return result.kind === 'validator' ? result.proof : null
}
