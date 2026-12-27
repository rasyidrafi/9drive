import { HeadObjectCommand, type HeadObjectCommandOutput } from '@aws-sdk/client-s3'
import { prisma } from '../../config/prisma.js'
import { digest as fingerprint } from './people-repository.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { abortable } from '../media-frames/abortable.js'
import { normalizeHeaders } from '../files/stream-google-file.js'
import { getAuthedGoogleClient } from '../google/google.service.js'
import { createS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'
import { mediaAllowsTask } from './media-task-policy.js'
import { externalThumbnail } from './people-remote.js'
import {
  type FaceBox,
  type FileKey,
  type OwnedFile,
  loadOwnedActiveFile,
  loadPeopleSourceFrames,
  parseBox,
  selectFrameByDigest,
  sourceFrameTimeout,
} from './people-thumbnail.js'
import type { SelectedFrame } from './frame-selection.js'
import { unavailable } from './still-preview-source.js'

const MAX_SINGLE_CROP_BYTES = 262_144
const DEFAULT_MAX_FLIGHTS = 32
const PROOF_TIMEOUT_MS = 8_000
const HTTP_OK_MIN = 200
const HTTP_OK_MAX = 299
const DIGEST_PATTERN = /^[a-f0-9]{64}$/
const DRIVE_INTEGER_PATTERN = /^\d+$/
const S3_NULL_VERSION = 'null'
const GOOGLE_DRIVE_API = 'https://www.googleapis.com/drive/v3/files'

type FaceKey = FileKey & { faceId: string }

type Flight<T> = {
  readonly promise: Promise<T>
  readonly controller: AbortController
  consumers: number
  settled: boolean
}

type FlightOptions<T> = {
  map: Map<string, Flight<T>>
  key: string
  limit: number
  produce: (workSignal: AbortSignal) => Promise<T>
  callerSignal?: AbortSignal
}

type CropIdentity = {
  key: FaceKey
  file: OwnedFile
  region: FaceBox
  digest: string
  version: number
  background: boolean
}

type DriveProofBody = {
  id?: unknown
  version?: unknown
  size?: unknown
  trashed?: unknown
  mimeType?: unknown
}

function notFound() {
  return new HttpError(HTTP.NOT_FOUND, 'NOT_FOUND', 'Resource not found.')
}

function busy() {
  return new HttpError(HTTP.TOO_MANY_REQUESTS, 'THUMBNAIL_BUSY', 'Retry thumbnail later.')
}

function contentKey(file: OwnedFile): string {
  return JSON.stringify([
    file.id,
    file.userId,
    file.connectedAccountId,
    file.provider,
    file.providerFileId,
    String(file.sizeBytes),
    file.mimeType.toLowerCase(),
    file.checksum,
    file.compressedVersion,
    file.updatedAt.getTime(),
  ])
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
  const client = createS3Client(config, { maxAttempts: 1 })
  try {
    const response = await client.send(
      new HeadObjectCommand({ Bucket: config.bucket, Key: file.providerFileId }),
      { abortSignal: signal },
    )
    return parseS3Proof(response, file.sizeBytes)
  } finally {
    client.destroy()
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

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

// DESIGN: Only live provider validators rechecked per hit allow retention; otherwise single-flight only.
async function captureProviderProof(
  file: OwnedFile,
  callerSignal?: AbortSignal,
): Promise<string | null> {
  const signal = proofSignal(callerSignal)
  try {
    if (file.provider === 's3') return await captureS3Proof(file, signal)
    if (file.provider === 'google_drive') return await captureGoogleProof(file, signal)
    return null
  } catch {
    if (isSignalAborted(signal)) throw unavailable()
    return null
  }
}

function watchFlight<T>({ entry, signal }: { entry: Flight<T>; signal?: AbortSignal }): Promise<T> {
  entry.consumers += 1
  return new Promise<T>((resolve, reject) => {
    let finished = false
    const finish = () => {
      finished = true
      signal?.removeEventListener('abort', onAbort)
      entry.consumers -= 1
      if (entry.consumers === 0 && !entry.settled) entry.controller.abort()
    }
    const onAbort = () => {
      if (finished) return
      finish()
      reject(unavailable())
    }
    if (signal?.aborted) return onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
    void entry.promise.then(
      (value) => {
        if (finished) return
        finish()
        resolve(value)
      },
      (error: unknown) => {
        if (finished) return
        finish()
        reject(error instanceof Error ? error : unavailable())
      },
    )
  })
}

function startFlight<T>({ map, key, produce }: FlightOptions<T>): Flight<T> {
  const controller = new AbortController()
  const entry: Flight<T> = {
    controller,
    consumers: 0,
    settled: false,
    promise: Promise.resolve().then(() => produce(controller.signal)),
  }
  const done = () => {
    entry.settled = true
    if (map.get(key) === entry) map.delete(key)
  }
  void entry.promise.then(done, done)
  controller.signal.addEventListener('abort', () => {
    if (map.get(key) === entry) map.delete(key)
  }, { once: true })
  map.set(key, entry)
  return entry
}

function coalesceFlight<T>(options: FlightOptions<T>): Promise<T> {
  const existing = options.map.get(options.key)
  if (existing) return watchFlight({ entry: existing, signal: options.callerSignal })
  if (options.map.size >= options.limit) throw busy()
  return watchFlight({ entry: startFlight(options), signal: options.callerSignal })
}

async function assertFileUnchanged(key: FileKey, file: OwnedFile): Promise<void> {
  const current = await loadOwnedActiveFile(key)
  if (contentKey(current) !== contentKey(file)) throw notFound()
}

async function lookupCrop(
  { key: { userId, faceId }, file }: CropIdentity,
  { cropKey, signal }: { cropKey: string; signal: AbortSignal },
) {
  const [stored, proofBefore] = await Promise.all([
    prisma.aiPeopleThumbnail.findUnique({ where: { userId_faceId: { userId, faceId } } }),
    captureProviderProof(file, signal),
  ])
  if (isSignalAborted(signal)) throw unavailable()
  if (stored && stored.identity === cropKey && proofBefore !== null && stored.proof === fingerprint(proofBefore)) {
    return { image: Buffer.from(stored.image), proofBefore }
  }
  if (stored) {
    await prisma.aiPeopleThumbnail.deleteMany({ where: { userId, faceId, identity: stored.identity, proof: stored.proof } })
  }
  return { image: null, proofBefore }
}

async function persistCrop(
  { key, file }: CropIdentity,
  { rendered, cropKey, proofBefore, signal }: {
    rendered: Buffer; cropKey: string; proofBefore: string; signal: AbortSignal
  },
) {
  const proofAfter = await captureProviderProof(file, signal)
  if (proofAfter === null) throw unavailable()
  if (proofAfter !== proofBefore) throw notFound()
  await assertFileUnchanged(key, file)
  if (isSignalAborted(signal)) throw unavailable()
  if (rendered.length > MAX_SINGLE_CROP_BYTES) return
  const { userId, faceId } = key
  const data = { identity: cropKey, image: Uint8Array.from(rendered), proof: fingerprint(proofAfter) }
  await prisma.aiPeopleThumbnail.createMany({
    data: [{ userId, faceId, ...data }], skipDuplicates: true,
  })
}

export function createPeopleThumbnailCache({ maxFlights = DEFAULT_MAX_FLIGHTS } = {}) {
  const sourceFlights = new Map<string, Flight<SelectedFrame[]>>()
  const cropFlights = new Map<string, Flight<Buffer>>()

  async function produceCrop(
    cropKey: string,
    { identity, signal }: { identity: CropIdentity; signal: AbortSignal },
  ): Promise<Buffer> {
    const { key, file, region, digest, version } = identity
    const { image, proofBefore } = await lookupCrop(identity, { cropKey, signal })
    if (image) return image
    // WHY: Never repeatedly download originals that cannot be cached on background sweeps.
    if (identity.background && proofBefore === null) throw unavailable()
    const sourceKey = JSON.stringify([key.userId, key.fileId, version, contentKey(file)])
    const frames = await coalesceFlight<SelectedFrame[]>({
      map: sourceFlights,
      key: sourceKey,
      limit: maxFlights,
      callerSignal: signal,
      produce: async (sourceSignal) => {
        try {
          return await loadPeopleSourceFrames(file, sourceFrameTimeout(sourceSignal))
        } catch (error) {
          // WHY: A changed source can interrupt dispatch before the final cache check.
          if (!sourceSignal.aborted) await assertFileUnchanged(key, file)
          throw error
        }
      },
    })
    if (isSignalAborted(signal)) throw unavailable()
    const preview = selectFrameByDigest(frames, digest)
    // WHY: The worker computes the crop; the backend keeps eligibility and persistence.
    const rendered = await externalThumbnail({
      userId: key.userId, preview, box: region, signal,
      check: async () => { await assertFileUnchanged(key, identity.file); return !signal.aborted },
    })
    if (isSignalAborted(signal)) throw unavailable()
    if (proofBefore !== null) {
      await persistCrop(identity, { rendered, cropKey, proofBefore, signal })
    }
    return rendered
  }

  async function get(
    key: FaceKey,
    { box, digest, version, signal, background = false }: {
      box: readonly number[]
      digest: string
      version: number
      signal?: AbortSignal
      background?: boolean
    },
  ): Promise<Buffer> {
    const region = parseBox(box)
    if (!DIGEST_PATTERN.test(digest)) throw notFound()
    if (isSignalAborted(signal)) throw unavailable()
    const file = await loadOwnedActiveFile(key)
    if (!mediaAllowsTask(file.mimeType, 'face.analysis')) throw notFound()
    const cropKey = fingerprint([
      key.faceId,
      key.userId,
      key.fileId,
      version,
      contentKey(file),
      digest,
      region,
    ])
    const image = await coalesceFlight<Buffer>({
      map: cropFlights,
      key: background ? `prepare:${cropKey}` : cropKey,
      limit: maxFlights,
      callerSignal: signal,
      produce: (workSignal) =>
        produceCrop(cropKey, {
          identity: { key, file, region, digest, version, background },
          signal: workSignal,
        }),
    })
    await assertFileUnchanged(key, file)
    if (isSignalAborted(signal)) throw unavailable()
    return image
  }

  function clear(): void {
    for (const flight of sourceFlights.values()) flight.controller.abort()
    for (const flight of cropFlights.values()) flight.controller.abort()
    sourceFlights.clear()
    cropFlights.clear()
  }

  return { get, clear }
}

export const peopleThumbnailCache = createPeopleThumbnailCache()
