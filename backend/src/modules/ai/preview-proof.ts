import type { OwnedFile } from './people-thumbnail.js'
import { unavailable } from './still-preview-source.js'
import { HeadObjectCommand, type HeadObjectCommandOutput } from '@aws-sdk/client-s3'
import { abortable } from '../media-frames/abortable.js'
import { acquireS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'
import { s3ObjectProof } from './s3-proof.js'

const PROOF_TIMEOUT_MS = 8_000
const HTTP_OK_MIN = 200
const HTTP_OK_MAX = 299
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

export async function captureProviderProofStatus(
  file: OwnedFile,
  callerSignal?: AbortSignal,
): Promise<ProviderProofStatus> {
  const signal = proofSignal(callerSignal)
  try {
    if (file.provider === 's3') return await captureS3Proof(file, signal)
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
