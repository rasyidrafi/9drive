import { captureProviderProof } from './preview-proof.js'
import { canonicalSourceVersion as contentKey, getCanonicalPreview } from './canonical-preview.js'
import { prisma } from '../../config/prisma.js'
import { digest as fingerprint } from './people-repository.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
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
import { resultSourceVersion } from './result-source.js'
import { loadThumbnailSource, sameThumbnailSource, type ThumbnailSource } from './people-thumbnail-access.js'

const MAX_SINGLE_CROP_BYTES = 262_144
const DEFAULT_MAX_FLIGHTS = 32
const DIGEST_PATTERN = /^[a-f0-9]{64}$/
const CROP_RENDERER_VERSION = 'people-webp-v1'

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
  source: ThumbnailSource
  background: boolean
}

function notFound() {
  return new HttpError(HTTP.NOT_FOUND, 'NOT_FOUND', 'Resource not found.')
}

function busy() {
  return new HttpError(HTTP.TOO_MANY_REQUESTS, 'THUMBNAIL_BUSY', 'Retry thumbnail later.')
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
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

async function authorizeThumbnail(key: FaceKey, source: ThumbnailSource): Promise<void> {
  const current = await loadThumbnailSource({ id: key.faceId, userId: key.userId })
  if (!sameThumbnailSource(current, source)) throw notFound()
}

async function lookupCrop(
  { key: { userId, faceId }, file, source: { profileId } }: CropIdentity,
  { cropKey, signal }: { cropKey: string; signal: AbortSignal },
) {
  const [stored, proofBefore] = await Promise.all([
    prisma.aiPeopleThumbnail.findUnique({ where: { userId_profileId_faceId: { userId, profileId, faceId } } }),
    captureProviderProof(file, signal),
  ])
  if (isSignalAborted(signal)) throw unavailable()
  if (stored && stored.identity === cropKey && proofBefore !== null && stored.proof === fingerprint(proofBefore)) {
    return { image: Buffer.from(stored.image), proofBefore }
  }
  if (stored) {
    await prisma.aiPeopleThumbnail.deleteMany({ where: { userId, profileId, faceId, identity: stored.identity, proof: stored.proof } })
  }
  return { image: null, proofBefore }
}

async function persistCrop(
  { key, file, source }: CropIdentity,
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
    data: [{ userId, profileId: source.profileId, faceId, ...data }], skipDuplicates: true,
  })
}

export function createPeopleThumbnailCache({ maxFlights = DEFAULT_MAX_FLIGHTS, authorize = authorizeThumbnail } = {}) {
  const sourceFlights = new Map<string, Flight<SelectedFrame[]>>()
  const cropFlights = new Map<string, Flight<Buffer>>()

  async function produceCrop(
    cropKey: string,
    { identity, signal }: { identity: CropIdentity; signal: AbortSignal },
  ): Promise<Buffer> {
    const { key, file, region, source } = identity
    const { digest, version, profileId, resultId, scopeEpoch, sourceVersion } = source
    const { image, proofBefore } = await lookupCrop(identity, { cropKey, signal })
    if (image) return image
    // WHY: Never repeatedly download originals that cannot be cached on background sweeps.
    if (identity.background && proofBefore === null) throw unavailable()
    const sourceKey = JSON.stringify([key.userId, key.fileId, profileId, resultId, scopeEpoch, version, sourceVersion, contentKey(file)])
    const retained = proofBefore === null ? null : await getCanonicalPreview(prisma, {
      proof: proofBefore,
      userId: key.userId, fileId: key.fileId, sourceVersion: contentKey(file), digest,
    })
    const frames = retained ? [] : await coalesceFlight<SelectedFrame[]>({
      map: sourceFlights,
      key: sourceKey,
      limit: maxFlights,
      callerSignal: signal,
      produce: async (sourceSignal) => {
        try {
          return await loadPeopleSourceFrames(file, {
            profileId, signal: sourceFrameTimeout(sourceSignal), authorize: async () => {
              await authorize(key, source)
              return !sourceSignal.aborted
            },
          })
        } catch (error) {
          // WHY: A changed source can interrupt dispatch before the final cache check.
          if (!sourceSignal.aborted) {
            await assertFileUnchanged(key, file)
            await authorize(key, source)
          }
          throw error
        }
      },
    })
    if (isSignalAborted(signal)) throw unavailable()
    const preview = retained ?? selectFrameByDigest(frames, digest)
    // WHY: The worker computes the crop; the backend keeps eligibility and persistence.
    const rendered = await externalThumbnail({
      userId: key.userId, preview, box: region, signal,
      check: async () => {
        await assertFileUnchanged(key, file)
        await authorize(key, source)
        return !signal.aborted
      },
    })
    if (isSignalAborted(signal)) throw unavailable()
    if (proofBefore !== null) {
      await authorize(key, source)
      await persistCrop(identity, { rendered, cropKey, proofBefore, signal })
    }
    return rendered
  }

  async function get(
    key: FaceKey,
    { box, signal, background = false, ...fields }: Omit<ThumbnailSource, 'box'> & {
      box: readonly number[]
      signal?: AbortSignal
      background?: boolean
    },
  ): Promise<Buffer> {
    const region = parseBox(box)
    const source = { ...fields, box: region }
    const { digest } = source
    if (!DIGEST_PATTERN.test(digest)) throw notFound()
    if (isSignalAborted(signal)) throw unavailable()
    if (source.fileId !== key.fileId) throw notFound()
    await authorize(key, source)
    const file = await loadOwnedActiveFile(key)
    if (!mediaAllowsTask(file.mimeType, 'face.analysis') || resultSourceVersion(file) !== source.sourceVersion) throw notFound()
    const cropKey = fingerprint([
      key.faceId,
      key.userId,
      key.fileId,
      CROP_RENDERER_VERSION,
      source.profileId,
      source.resultId,
      source.scopeEpoch,
      source.sourceVersion,
      source.version,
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
          identity: { key, file, region, source, background },
          signal: workSignal,
        }),
    })
    await assertFileUnchanged(key, file)
    await authorize(key, source)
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
