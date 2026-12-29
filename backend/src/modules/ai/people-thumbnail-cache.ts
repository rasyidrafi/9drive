import { hintVisibleCovers } from './people-thumbnail-hints.js'
import { captureProviderProof, captureProviderProofStatus, type ProviderProofStatus } from './preview-proof.js'
import { canonicalSourceVersion as contentKey, getCanonicalPreview, getPublishedCanonicalPreview } from './canonical-preview.js'
import { prisma } from '../../config/prisma.js'
import { digest as fingerprint } from './people-repository.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { canStreamVideoDigest, verifyPeopleSourceDigest, verifyVideoDigest } from './verified-people-source.js'
import { isVideo, mediaAllowsTask } from './media-task-policy.js'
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
  canVerifyPeopleSource,
  loadVerifiedPeopleSourceFrames,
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

type CheckedCrop = { identity: CropIdentity; cropKey: string; cacheKey: string }
type CropReadOptions = Omit<ThumbnailSource, 'box'> & {
  box: readonly number[]
  signal?: AbortSignal
  alreadyAuthorized: boolean
}

type CropProof =
  | { kind: 'validator'; value: string }
  | { kind: 'verified_content_sha256'; value: string; contentSha256: string }
  | { kind: 'published_frame'; value: string; frame: Buffer }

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

async function assertFileUnchanged({ key, file, expectedContentSha256 }: {
  key: FileKey
  file: OwnedFile
  expectedContentSha256?: string
}): Promise<void> {
  const current = await loadOwnedActiveFile(key)
  if (contentKey(current) !== contentKey(file) ||
    (expectedContentSha256 !== undefined && current.contentSha256 !== expectedContentSha256)) throw notFound()
}

async function authorizeThumbnail(key: FaceKey, source: ThumbnailSource): Promise<void> {
  const current = await loadThumbnailSource({
    id: key.faceId, userId: key.userId, frameIndex: source.requestedFrameIndex, ignored: source.ignored,
  })
  if (!sameThumbnailSource({ left: current, right: source })) throw notFound()
}

async function authorizeSharedThumbnailSource(key: FaceKey, source: ThumbnailSource): Promise<void> {
  const current = await loadThumbnailSource({
    id: key.faceId, userId: key.userId, frameIndex: source.requestedFrameIndex, allowIgnored: true,
  })
  if (!sameThumbnailSource({ left: current, right: source, checkDisposition: false })) throw notFound()
}

async function lookupCrop(
  { key: { userId, faceId }, file, source: { profileId } }: CropIdentity,
  { cropKey, signal, proof }: { cropKey: string; signal: AbortSignal; proof: (file: OwnedFile, signal: AbortSignal) => Promise<CropProof | null> },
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
  { data, replaceIdentity, signal, expectedContentSha256 }: {
    data: { identity: string; image: Uint8Array<ArrayBuffer>; proof: string }
    replaceIdentity: string | null; signal: AbortSignal; expectedContentSha256?: string
  },
): Promise<void> {
  const { userId, faceId } = key
  await prisma.$transaction(async tx => {
    await lockCropWrite(tx, { userId, fileId: key.fileId })
    const current = await loadOwnedActiveFileTx(tx, key)
    if (!sameFileContent(file, current) ||
      (expectedContentSha256 !== undefined && current.contentSha256 !== expectedContentSha256)) throw notFound()
    const currentSource = await loadThumbnailSourceTx(tx, {
      id: faceId, userId, frameIndex: source.requestedFrameIndex, ignored: source.ignored,
    })
    if (!sameThumbnailSource({ left: currentSource, right: source })) throw notFound()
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
    rendered: Buffer; cropKey: string; proofBefore: CropProof; replaceIdentity: string | null; signal: AbortSignal
  },
) {
  if (proofBefore.kind === 'validator') {
    const proofAfter = await captureProviderProof(file, signal)
    if (proofAfter === null) throw unavailable()
    if (proofAfter !== proofBefore.value) throw notFound()
  }
  if (isSignalAborted(signal)) throw unavailable()
  if (rendered.length > MAX_SINGLE_CROP_BYTES) return
  const data = { identity: cropKey, image: Uint8Array.from(rendered), proof: fingerprint(proofBefore.value) }
  await writeCrop({ key, file, source }, {
    data, replaceIdentity, signal,
    ...(proofBefore.kind === 'verified_content_sha256' ? { expectedContentSha256: proofBefore.contentSha256 } : {}),
  })
}

async function retainedPreview(
  { key, file, source, proof }: { key: FaceKey; file: OwnedFile; source: ThumbnailSource; proof: string },
): Promise<Buffer | null> {
  return await getCanonicalPreview(prisma, {
    proof, userId: key.userId, fileId: key.fileId, sourceVersion: contentKey(file), digest: source.digest,
  })
}

function cropProof(file: OwnedFile, providerProof: ProviderProofStatus): CropProof | null {
  if (providerProof.kind === 'validator') return { kind: 'validator', value: providerProof.proof }
  return providerProof.kind === 's3_unusable_validator' ? digestProof(file) : null
}

function digestProof(file: OwnedFile): CropProof | null {
  if ((!canVerifyPeopleSource(file) && !canStreamVideoDigest(file)) ||
    typeof file.contentSha256 !== 'string' || file.contentSha256.length === 0)
    return null
  return {
    kind: 'verified_content_sha256',
    value: JSON.stringify(['verified_content_sha256', file.contentSha256, file.sizeBytes.toString()]),
    contentSha256: file.contentSha256,
  }
}

async function publishedFrameProof({ key, source, file }: CropIdentity): Promise<CropProof | null> {
  if (file.compressedVersion !== null) return null
  const frame = await getPublishedCanonicalPreview(prisma, { userId: key.userId, fileId: key.fileId, digest: source.digest })
  return frame === null ? null : { kind: 'published_frame', frame, value: JSON.stringify(['published_frame', source.digest]) }
}


export function createPeopleThumbnailCache({
  maxFlights = DEFAULT_MAX_FLIGHTS,
  authorize = authorizeThumbnail,
  authorizeShared = authorizeSharedThumbnailSource,
} = {}) {
  const sourceFlights = new Map<string, Flight<SelectedFrame[]>>()
  const verifiedSourceFlights = new Map<string, Flight<SelectedFrame[]>>()
  const verificationFlights = new Map<string, Flight<void>>()
  const cropFlights = new Map<string, Flight<Buffer | null>>()
  const proofFlights = new Map<string, Flight<ProviderProofStatus>>()

  function freshProof(file: OwnedFile, signal: AbortSignal) {
    const key = fingerprint([file.userId, file.id, file.provider, file.providerFileId, file.connectedAccountId,
      file.sizeBytes.toString(), file.mimeType, contentKey(file), file.connectedAccount])
    return coalesceFlight({ map: proofFlights, key, limit: maxFlights, callerSignal: signal,
      produce: workSignal => captureProviderProofStatus(file, workSignal) })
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
              await assertFileUnchanged({ key, file })
              await authorizeShared(key, source)
              return !sourceSignal.aborted
            },
          })
        } catch (error) {
          // WHY: A changed source can interrupt dispatch before the final cache check.
          if (!sourceSignal.aborted) {
            await assertFileUnchanged({ key, file })
            await authorizeShared(key, source)
          }
          throw error
        }
      },
    })
  }

  function verifiedSourceFrames(
    { key, file, source, signal }: {
      key: FaceKey; file: OwnedFile; source: ThumbnailSource; signal: AbortSignal
    },
  ): Promise<SelectedFrame[]> {
    const expectedContentSha256 = file.contentSha256
    if (typeof expectedContentSha256 !== 'string' || expectedContentSha256.length === 0) throw notFound()
    const sourceKey = JSON.stringify([key.userId, key.fileId, expectedContentSha256, source.profileId,
      source.resultId, source.scopeEpoch, source.version, source.sourceVersion])
    return coalesceFlight<SelectedFrame[]>({
      map: verifiedSourceFlights,
      key: sourceKey,
      limit: maxFlights,
      callerSignal: signal,
      produce: async (sourceSignal) => {
        try {
          if (canStreamVideoDigest(file)) {
            await verifyVideoDigest(file, sourceFrameTimeout(sourceSignal))
            await assertFileUnchanged({ key, file, expectedContentSha256 })
            await authorizeShared(key, source)
            return await sourceFrames({ key, file, source, signal: sourceSignal })
          }
          return await loadVerifiedPeopleSourceFrames(file, {
            profileId: source.profileId,
            signal: sourceFrameTimeout(sourceSignal),
            authorize: async () => {
              await assertFileUnchanged({ key, file, expectedContentSha256 })
              await authorizeShared(key, source)
              return !sourceSignal.aborted
            },
          })
        } catch (error) {
          // WHY: A changed digest or source can interrupt dispatch before the final cache check.
          if (!sourceSignal.aborted) {
            await assertFileUnchanged({ key, file, expectedContentSha256 })
            await authorizeShared(key, source)
          }
          throw error
        }
      },
    })
  }

  async function checkedCropIdentity(key: FaceKey, {
    box, signal, alreadyAuthorized, ...fields
  }: CropReadOptions): Promise<CheckedCrop> {
    const region = parseBox(box)
    const source = { ...fields, box: region }
    if (!DIGEST_PATTERN.test(source.digest)) throw notFound()
    if (isSignalAborted(signal)) throw unavailable()
    if (source.fileId !== key.fileId) throw notFound()
    if (!alreadyAuthorized) await authorize(key, source)
    const file = await loadOwnedActiveFile(key)
    if (!mediaAllowsTask(file.mimeType, 'face.analysis') || resultSourceVersion(file) !== source.sourceVersion)
      throw notFound()
    const cropKey = cropIdentityKey({ userId: key.userId, fileId: key.fileId,
      sourceVersion: source.sourceVersion, digest: source.digest, box: region })
    const cacheKey = JSON.stringify([cropKey, key.faceId, source.profileId, source.resultId,
      source.scopeEpoch, source.version, source.ignored, source.requestedFrameIndex])
    return { identity: { key, file, region, source }, cropKey, cacheKey }
  }

  async function verifiedVideoPreview(identity: CropIdentity, signal: AbortSignal): Promise<Buffer | null> {
    const { key, source, file } = identity
    if (!isVideo(file.mimeType) || !canVerifyPeopleSource(file)) return null
    /* WHY: Compression can change decoded pixels. Reuse the exact published frame only
     * after verifying the entire bounded current S3 object against its local SHA-256. */
    const frame = await getPublishedCanonicalPreview(prisma, { userId: key.userId, fileId: key.fileId, digest: source.digest })
    if (frame === null) return null
    await authorize(key, source)
    await coalesceFlight({
      map: verificationFlights, limit: maxFlights, callerSignal: signal,
      key: JSON.stringify([key.userId, key.fileId, source.sourceVersion, file.contentSha256]),
      produce: workSignal => verifyPeopleSourceDigest(file, sourceFrameTimeout(workSignal)),
    })
    return frame
  }

  async function cropPreview({ identity, proofBefore, signal }: {
    identity: CropIdentity
    proofBefore: CropProof | null
    signal: AbortSignal
  }): Promise<Buffer> {
    const { key, file, source } = identity
    const existingPreview = async () => {
      if (proofBefore?.kind === 'validator') return await retainedPreview({ key, file, source, proof: proofBefore.value })
        ?? await getPublishedCanonicalPreview(prisma, { userId: key.userId, fileId: key.fileId, digest: source.digest })
      if (proofBefore?.kind === 'verified_content_sha256') return await verifiedVideoPreview(identity, signal)
      return proofBefore?.frame ?? null
    }
    const retained = await existingPreview()
    if (isSignalAborted(signal)) throw unavailable()
    if (retained) {
      await authorize(key, source)
      return retained
    }
    const frames = proofBefore?.kind === 'verified_content_sha256'
      ? await verifiedSourceFrames({ key, file, source, signal })
      : await sourceFrames({ key, file, source, signal })
    if (isSignalAborted(signal)) throw unavailable()
    await authorize(key, source)
    return selectFrameByDigest(frames, source.digest)
  }

  async function persistRendered(
    identity: CropIdentity,
    { rendered, cropKey, proofBefore, replaceIdentity, signal }: {
      rendered: Buffer; cropKey: string; proofBefore: CropProof | null; replaceIdentity: string | null; signal: AbortSignal
    },
  ): Promise<void> {
    if (proofBefore === null || identity.source.transient) return
    await authorize(identity.key, identity.source)
    await persistCrop(identity, { rendered, cropKey, proofBefore, replaceIdentity, signal })
  }

  async function renderCrop(
    cropKey: string,
    { identity, signal, proofBefore, replaceIdentity }: {
      identity: CropIdentity; signal: AbortSignal; proofBefore: CropProof | null; replaceIdentity: string | null
    },
  ): Promise<Buffer> {
    const { key, file, region, source } = identity
    const preview = await cropPreview({ identity, proofBefore, signal })
    const expectedContentSha256 = proofBefore?.kind === 'verified_content_sha256'
      ? proofBefore.contentSha256
      : undefined
    // WHY: The worker computes the crop; the backend keeps eligibility and persistence.
    const rendered = await externalThumbnail({
      userId: key.userId, preview, box: region, signal,
      check: async () => {
        await assertFileUnchanged({ key, file, expectedContentSha256 })
        await authorize(key, source)
        return !signal.aborted
      },
    })
    if (isSignalAborted(signal)) throw unavailable()
    if (expectedContentSha256 !== undefined)
      await assertFileUnchanged({ key, file, expectedContentSha256 })
    await persistRendered(identity, { rendered, cropKey, proofBefore, replaceIdentity, signal })
    return rendered
  }

  async function getCrop({ cropKey, cacheKey, identity, signal, background }: {
    cropKey: string
    cacheKey: string
    identity: CropIdentity; signal?: AbortSignal; background: boolean
  }): Promise<Buffer> {
    if (identity.source.transient === true) {
      const frame = await coalesceFlight<Buffer | null>({
        map: cropFlights, key: `observation:${cacheKey}`, limit: maxFlights, callerSignal: signal,
        produce: async workSignal => await renderCrop(cropKey, { identity, signal: workSignal,
          proofBefore: await publishedFrameProof(identity) ?? cropProof(identity.file, await freshProof(identity.file, workSignal)),
          replaceIdentity: null }),
      })
      if (frame === null) throw unavailable()
      return frame
    }
    let image = await coalesceFlight<Buffer | null>({
      map: cropFlights,
      key: cacheKey,
      limit: maxFlights,
      callerSignal: signal,
      produce: async (workSignal) => {
        const { image: stored, proofBefore, replaceIdentity } = await lookupCrop(identity, {
          cropKey, signal: workSignal,
          proof: async (file, proofSignal) => {
            const published = await publishedFrameProof(identity)
            if (published) return published
            // WHY: A split may reference a pre-compression frame. Verify the current bounded video directly instead of relying on a HEAD validator for that old canvas.
            const direct = identity.source.split && isVideo(file.mimeType) ? digestProof(file) : null
            return direct ?? cropProof(file, await freshProof(file, proofSignal))
          },
        })
        if (stored || proofBefore === null) return stored
        return await renderCrop(cropKey, { identity, signal: workSignal, proofBefore, replaceIdentity })
      },
    })
    if (image === null) {
      if (background) throw unavailable()
      image = await coalesceFlight<Buffer | null>({
        map: cropFlights, key: `transient:${cacheKey}`, limit: maxFlights, callerSignal: signal,
        produce: workSignal => renderCrop(cropKey, { identity, signal: workSignal, proofBefore: null, replaceIdentity: null }),
      })
      if (image === null) throw unavailable()
    }
    return image
  }

  async function getChecked(
    key: FaceKey,
    options: CropReadOptions & { background?: boolean },
  ): Promise<Buffer> {
    const { identity, cropKey, cacheKey } = await checkedCropIdentity(key, options)
    const image = await getCrop({ cropKey, cacheKey,
      identity, signal: options.signal, background: options.background ?? false,
    })
    await assertFileUnchanged({ key, file: identity.file })
    await authorize(key, identity.source)
    if (isSignalAborted(options.signal)) throw unavailable()
    return image
  }

  function get(key: FaceKey, options: Omit<Parameters<typeof getChecked>[1], 'alreadyAuthorized'>): Promise<Buffer> {
    return getChecked(key, { ...options, alreadyAuthorized: false })
  }

  async function getForFace({ userId, faceId, signal, background, frameIndex, ignored = false }: {
    userId: string; faceId: string; signal?: AbortSignal; background?: boolean; frameIndex?: number; ignored?: boolean
  }) {
    const source = await loadThumbnailSource({ id: faceId, userId, frameIndex, ignored })
    return await getChecked({ userId, faceId, fileId: source.fileId }, { ...source, signal, background, alreadyAuthorized: true })
  }

  async function getReadyForFace({ userId, faceId, signal }: { userId: string; faceId: string; signal?: AbortSignal }): Promise<Buffer | null> {
    if (isSignalAborted(signal)) throw unavailable()
    const source = await loadThumbnailSource({ id: faceId, userId })
    const key = { userId, faceId, fileId: source.fileId }
    const { identity, cropKey } = await checkedCropIdentity(key, { ...source, signal, alreadyAuthorized: true })
    if (identity.source.transient === true) throw notFound()
    const stored = await prisma.aiPeopleThumbnail.findUnique({
      where: { userId_profileId_faceId: { userId, profileId: identity.source.profileId, faceId } },
    })
    if (isSignalAborted(signal)) throw unavailable()
    const image = stored?.identity === cropKey ? Buffer.from(stored.image) : null
    await assertFileUnchanged({ key, file: identity.file })
    await authorize(key, identity.source)
    if (isSignalAborted(signal)) throw unavailable()
    if (image === null) hintVisibleCovers(userId, [faceId])
    return image
  }

  function clear(): void {
    for (const flight of sourceFlights.values()) flight.controller.abort()
    for (const flight of verificationFlights.values()) flight.controller.abort()
    for (const flight of verifiedSourceFlights.values()) flight.controller.abort()
    for (const flight of cropFlights.values()) flight.controller.abort()
    for (const flight of proofFlights.values()) flight.controller.abort()
    sourceFlights.clear()
    verificationFlights.clear()
    verifiedSourceFlights.clear()
    cropFlights.clear()
    proofFlights.clear()
  }

  return { get, getForFace, getReadyForFace, clear }
}

export const peopleThumbnailCache = createPeopleThumbnailCache()
