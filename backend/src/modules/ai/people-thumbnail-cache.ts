import { captureProviderProof } from './preview-proof.js'
import { canonicalSourceVersion as contentKey, getCanonicalPreview } from './canonical-preview.js'
import { prisma } from '../../config/prisma.js'
import { digest as fingerprint } from './people-repository.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { mediaAllowsTask } from './media-task-policy.js'
import { cropIdentityKey } from './people-crop-identity.js'
import type { Prisma } from '@prisma/client'
import { externalThumbnail } from './people-remote.js'
import {
  type FaceBox,
  type FileKey,
  type OwnedFile,
  loadOwnedActiveFile,
  loadOwnedActiveFileTx,
  loadPeopleSourceFrames,
  parseBox,
  sameFileContent,
  selectFrameByDigest,
  sourceFrameTimeout,
} from './people-thumbnail.js'
import type { SelectedFrame } from './frame-selection.js'
import { unavailable } from './still-preview-source.js'
import { resultSourceVersion } from './result-source.js'
import { loadThumbnailSource, loadThumbnailSourceTx, sameThumbnailSource, type ThumbnailSource } from './people-thumbnail-access.js'

const MAX_SINGLE_CROP_BYTES = 262_144
const DEFAULT_MAX_FLIGHTS = 32
const DIGEST_PATTERN = /^[a-f0-9]{64}$/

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
  const current = await loadThumbnailSource({ id: key.faceId, userId: key.userId, frameIndex: source.requestedFrameIndex })
  if (!sameThumbnailSource(current, source)) throw notFound()
}

async function lookupCrop(
  { key: { userId, faceId }, file, source: { profileId } }: CropIdentity,
  { cropKey, signal, proof }: { cropKey: string; signal: AbortSignal; proof: (file: OwnedFile, signal: AbortSignal) => Promise<string | null> },
) {
  const stored = await prisma.aiPeopleThumbnail.findUnique({ where: { userId_profileId_faceId: { userId, profileId, faceId } } })
  if (isSignalAborted(signal)) throw unavailable()
  if (stored && stored.identity === cropKey) {
    return { image: Buffer.from(stored.image), proofBefore: null, replaceIdentity: null }
  }
  /* WHY: A stale identity must never evict a row eagerly: the locked replacement may have
   * just carried it. Render instead and replace only that exact observed identity. */
  const proofBefore = await proof(file, signal)
  if (isSignalAborted(signal)) throw unavailable()
  return { image: null, proofBefore, replaceIdentity: stored?.identity ?? null }
}

async function lockCropWrite(tx: Prisma.TransactionClient, { userId, fileId }: FileKey): Promise<void> {
  const owners = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`
  if (!owners.length) throw notFound()
  const files = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM files WHERE id = ${fileId} AND user_id = ${userId} FOR UPDATE`
  if (!files.length) throw notFound()
}

async function writeCrop(
  { key, file, source }: Pick<CropIdentity, 'key' | 'file' | 'source'>,
  { data, replaceIdentity, signal }: {
    data: { identity: string; image: Uint8Array<ArrayBuffer>; proof: string }
    replaceIdentity: string | null; signal: AbortSignal
  },
): Promise<void> {
  const { userId, faceId } = key
  await prisma.$transaction(async tx => {
    await lockCropWrite(tx, { userId, fileId: key.fileId })
    const current = await loadOwnedActiveFileTx(tx, key)
    if (!sameFileContent(file, current)) throw notFound()
    const currentSource = await loadThumbnailSourceTx(tx, { id: faceId, userId, frameIndex: source.requestedFrameIndex })
    if (!sameThumbnailSource(currentSource, source)) throw notFound()
    if (isSignalAborted(signal)) throw unavailable()
    if (replaceIdentity === null) {
      await tx.aiPeopleThumbnail.createMany({
        data: [{ userId, profileId: source.profileId, faceId, ...data }], skipDuplicates: true,
      })
      return
    }
    /* WHY: Replace only the exact stale identity observed before rendering. A concurrent
     * publication carry or a newer render that already changed this card is never clobbered. */
    await tx.aiPeopleThumbnail.updateMany({
      where: { userId, profileId: source.profileId, faceId, identity: replaceIdentity },
      data,
    })
  })
}

async function persistCrop(
  { key, file, source }: CropIdentity,
  { rendered, cropKey, proofBefore, replaceIdentity, signal }: {
    rendered: Buffer; cropKey: string; proofBefore: string; replaceIdentity: string | null; signal: AbortSignal
  },
) {
  const proofAfter = await captureProviderProof(file, signal)
  if (proofAfter === null) throw unavailable()
  if (proofAfter !== proofBefore) throw notFound()
  if (isSignalAborted(signal)) throw unavailable()
  if (rendered.length > MAX_SINGLE_CROP_BYTES) return
  const data = { identity: cropKey, image: Uint8Array.from(rendered), proof: fingerprint(proofAfter) }
  await writeCrop({ key, file, source }, { data, replaceIdentity, signal })
}

async function retainedPreview(
  { key, file, source, proof }: { key: FaceKey; file: OwnedFile; source: ThumbnailSource; proof: string },
): Promise<Buffer | null> {
  return await getCanonicalPreview(prisma, {
    proof, userId: key.userId, fileId: key.fileId, sourceVersion: contentKey(file), digest: source.digest,
  })
}

export function createPeopleThumbnailCache({ maxFlights = DEFAULT_MAX_FLIGHTS, authorize = authorizeThumbnail } = {}) {
  const sourceFlights = new Map<string, Flight<SelectedFrame[]>>()
  const cropFlights = new Map<string, Flight<Buffer | null>>()
  const proofFlights = new Map<string, Flight<string | null>>()

  function freshProof(file: OwnedFile, signal: AbortSignal) {
    const key = fingerprint([file.userId, file.id, file.provider, file.providerFileId, file.connectedAccountId,
      file.sizeBytes.toString(), file.mimeType, contentKey(file), file.connectedAccount])
    return coalesceFlight({ map: proofFlights, key, limit: maxFlights, callerSignal: signal,
      produce: workSignal => captureProviderProof(file, workSignal) })
  }

  function sourceFrames(
    { key, file, source, signal }: {
      key: FaceKey; file: OwnedFile; source: ThumbnailSource; signal: AbortSignal
    },
  ): Promise<SelectedFrame[]> {
    const sourceKey = JSON.stringify([key.userId, key.fileId, source.profileId, source.resultId,
      source.scopeEpoch, source.version, source.sourceVersion, contentKey(file)])
    return coalesceFlight<SelectedFrame[]>({
      map: sourceFlights,
      key: sourceKey,
      limit: maxFlights,
      callerSignal: signal,
      produce: async (sourceSignal) => {
        try {
          return await loadPeopleSourceFrames(file, {
            profileId: source.profileId, signal: sourceFrameTimeout(sourceSignal), authorize: async () => {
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
  }

  async function persistRendered(
    identity: CropIdentity,
    { rendered, cropKey, proofBefore, replaceIdentity, signal }: {
      rendered: Buffer; cropKey: string; proofBefore: string | null; replaceIdentity: string | null; signal: AbortSignal
    },
  ): Promise<void> {
    if (proofBefore === null || identity.source.transient) return
    await authorize(identity.key, identity.source)
    await persistCrop(identity, { rendered, cropKey, proofBefore, replaceIdentity, signal })
  }

  async function renderCrop(
    cropKey: string,
    { identity, signal, proofBefore, replaceIdentity }: {
      identity: CropIdentity; signal: AbortSignal; proofBefore: string | null; replaceIdentity: string | null
    },
  ): Promise<Buffer> {
    const { key, file, region, source } = identity
    const retained = proofBefore === null ? null : await retainedPreview({ key, file, source, proof: proofBefore })
    if (isSignalAborted(signal)) throw unavailable()
    const frames = retained === null ? await sourceFrames({ key, file, source, signal }) : []
    if (isSignalAborted(signal)) throw unavailable()
    const preview = retained ?? selectFrameByDigest(frames, source.digest)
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
    await persistRendered(identity, { rendered, cropKey, proofBefore, replaceIdentity, signal })
    return rendered
  }

  async function getCrop(cropKey: string, { identity, signal, background }: {
    identity: CropIdentity; signal?: AbortSignal; background: boolean
  }): Promise<Buffer> {
    if (identity.source.transient === true) {
      const frame = await coalesceFlight<Buffer | null>({
        map: cropFlights, key: `observation:${cropKey}`, limit: maxFlights, callerSignal: signal,
        produce: async workSignal => await renderCrop(cropKey, { identity, signal: workSignal,
          proofBefore: await freshProof(identity.file, workSignal), replaceIdentity: null }),
      })
      if (frame === null) throw unavailable()
      return frame
    }
    let image = await coalesceFlight<Buffer | null>({
      map: cropFlights,
      key: cropKey,
      limit: maxFlights,
      callerSignal: signal,
      produce: async (workSignal) => {
        const { image: stored, proofBefore, replaceIdentity } = await lookupCrop(identity, { cropKey, signal: workSignal, proof: freshProof })
        if (stored || proofBefore === null) return stored
        return await renderCrop(cropKey, { identity, signal: workSignal, proofBefore, replaceIdentity })
      },
    })
    if (image === null) {
      if (background) throw unavailable()
      image = await coalesceFlight<Buffer | null>({
        map: cropFlights, key: `transient:${cropKey}`, limit: maxFlights, callerSignal: signal,
        produce: workSignal => renderCrop(cropKey, { identity, signal: workSignal, proofBefore: null, replaceIdentity: null }),
      })
      if (image === null) throw unavailable()
    }
    return image
  }

  async function getChecked(
    key: FaceKey,
    { box, signal, background = false, alreadyAuthorized, ...fields }: Omit<ThumbnailSource, 'box'> & {
      box: readonly number[]
      signal?: AbortSignal
      background?: boolean
      alreadyAuthorized: boolean
    },
  ): Promise<Buffer> {
    const region = parseBox(box)
    const source = { ...fields, box: region }
    const { digest } = source
    if (!DIGEST_PATTERN.test(digest)) throw notFound()
    if (isSignalAborted(signal)) throw unavailable()
    if (source.fileId !== key.fileId) throw notFound()
    if (!alreadyAuthorized) await authorize(key, source)
    const file = await loadOwnedActiveFile(key)
    if (!mediaAllowsTask(file.mimeType, 'face.analysis') || resultSourceVersion(file) !== source.sourceVersion) throw notFound()
    const cropKey = cropIdentityKey({
      faceId: key.faceId, userId: key.userId, fileId: key.fileId, profileId: source.profileId,
      resultId: source.resultId, scopeEpoch: source.scopeEpoch, sourceVersion: source.sourceVersion,
      version: source.version, contentVersion: contentKey(file), digest, box: region,
    })
    const image = await getCrop(cropKey, { identity: { key, file, region, source }, signal, background })
    await assertFileUnchanged(key, file)
    await authorize(key, source)
    if (isSignalAborted(signal)) throw unavailable()
    return image
  }

  function get(key: FaceKey, options: Omit<Parameters<typeof getChecked>[1], 'alreadyAuthorized'>): Promise<Buffer> {
    return getChecked(key, { ...options, alreadyAuthorized: false })
  }

  async function getForFace({ userId, faceId, signal, background, frameIndex }: { userId: string; faceId: string; signal?: AbortSignal; background?: boolean; frameIndex?: number }) {
    const source = await loadThumbnailSource({ id: faceId, userId, frameIndex })
    return await getChecked({ userId, faceId, fileId: source.fileId }, { ...source, signal, background, alreadyAuthorized: true })
  }

  function clear(): void {
    for (const flight of sourceFlights.values()) flight.controller.abort()
    for (const flight of cropFlights.values()) flight.controller.abort()
    for (const flight of proofFlights.values()) flight.controller.abort()
    sourceFlights.clear()
    cropFlights.clear()
    proofFlights.clear()
  }

  return { get, getForFace, clear }
}

export const peopleThumbnailCache = createPeopleThumbnailCache()
