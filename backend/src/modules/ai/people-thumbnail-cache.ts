import type { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { sourceVersion } from '../media/version.js'
import { artifactNeedsRepair, signArtifactGet, verifyArtifactHead } from '../s3/direct-artifact.js'
import { dispatch } from '../workers/dispatch.js'
import { coalesceFlight, type Flight } from './canvas-flight.js'
import { digest as fingerprint } from './people-repository.js'
import { mediaAllowsTask } from './media-task-policy.js'
import { cropIdentityKey } from './people-crop-identity.js'
import {
  type FileKey, type OwnedFile, loadOwnedActiveFileForCrop, loadOwnedActiveFileForCropTx, parseBox,
  sameFileContent, sourceFrameTimeout, reconstructSourceFrame,
} from './people-thumbnail.js'
import { webpReceipt, type WebpReceipt } from './still-preview-remote.js'
import { unavailable } from './preview-policy.js'
import { resultSourceVersion } from './result-source.js'
import { loadThumbnailSource, loadThumbnailSourceTx, sameThumbnailSource, type ThumbnailSource } from './people-thumbnail-access.js'
import { forgetTransientReceipt, rememberTransientReceipt, transientReceipt } from './people-thumbnail-transient.js'
import { hintReplica } from '../thumbnail-replicas/service.js'

const MAX_SINGLE_CROP_BYTES = 262_144
const DEFAULT_MAX_FLIGHTS = 32
const THUMBNAIL_FILE = 'thumbnail.webp'
const DIGEST_PATTERN = /^[a-f0-9]{64}$/
const CROP_KEY = /^\.9drive-private\/processing\/[a-f0-9-]{36}\/thumbnail\.webp\/[a-f0-9]{64}$/
type FaceKey = FileKey & { faceId: string }
type CropIdentity = { key: FaceKey; file: OwnedFile; source: ThumbnailSource; cropKey: string; recoveryPin: string | null }
type FaceRequest = { userId: string; faceId: string; signal?: AbortSignal; background?: boolean; frameIndex?: number; ignored?: boolean }

function notFound() {
  return new HttpError(HTTP.NOT_FOUND, 'NOT_FOUND', 'Resource not found.')
}

function scope({ key, source }: CropIdentity) {
  return { id: key.faceId, userId: key.userId, frameIndex: source.requestedFrameIndex, ignored: source.ignored }
}

async function identity({ userId, faceId, frameIndex, ignored }: FaceRequest): Promise<CropIdentity> {
  const source = await loadThumbnailSource({ id: faceId, userId, frameIndex, ignored })
  const key = { userId, faceId, fileId: source.fileId }
  const { file, recoveryPin } = await loadOwnedActiveFileForCrop(key)
  if (file.provider !== 's3' || !DIGEST_PATTERN.test(source.digest) ||
      !mediaAllowsTask(file.mimeType, 'face.analysis') || resultSourceVersion(file) !== source.sourceVersion) throw notFound()
  const cropKey = cropIdentityKey({ userId, fileId: file.id, sourceVersion: source.sourceVersion,
    digest: source.digest, box: parseBox(source.box), recoveryPin })
  return { key, file, source, cropKey, recoveryPin }
}

async function checkCurrent(item: CropIdentity, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted()
  const { file, recoveryPin } = await loadOwnedActiveFileForCrop(item.key)
  const source = await loadThumbnailSource(scope(item))
  if (!sameFileContent(item.file, file) || recoveryPin !== item.recoveryPin ||
      !sameThumbnailSource({ left: source, right: item.source })) throw notFound()
  signal.throwIfAborted()
  return true
}

async function lockCropWrite(tx: Prisma.TransactionClient, item: CropIdentity) {
  const { key: { userId, fileId } } = item
  const owners = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`
  const files = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM files WHERE id = ${fileId} AND user_id = ${userId} FOR UPDATE`
  if (!owners.length || !files.length) throw notFound()
  const loaded = await loadOwnedActiveFileForCropTx(tx, item.key)
  if (!sameFileContent(item.file, loaded.file) || loaded.recoveryPin !== item.recoveryPin) throw notFound()
  const current = await loadThumbnailSourceTx(tx, scope(item))
  if (!sameThumbnailSource({ left: current, right: item.source })) throw notFound()
}

function rowKey({ key, source }: CropIdentity) {
  return { userId: key.userId, profileId: source.profileId, faceId: key.faceId }
}

async function saveCrop(item: CropIdentity, { receipt, previous, signal }: {
  receipt: WebpReceipt; previous: string | null; signal: AbortSignal
}) {
  const where = rowKey(item)
  const data = { identity: item.cropKey, proof: fingerprint(item.source.digest),
    objectKey: receipt.key, sizeBytes: receipt.bytes, digest: receipt.digest }
  await prisma.$transaction(async tx => {
    await lockCropWrite(tx, item)
    signal.throwIfAborted()
    if (previous === null) await tx.aiPeopleThumbnail.createMany({ data: [{ ...where, ...data }], skipDuplicates: true })
    else await tx.aiPeopleThumbnail.updateMany({ where: { ...where, identity: previous }, data })
  }, { isolationLevel: 'ReadCommitted' })
}

function cropReceipt({ objectKey: key, sizeBytes: bytes, digest }: { objectKey: string; sizeBytes: number; digest: string }): WebpReceipt {
  if (!CROP_KEY.test(key) || !key.endsWith(`/${digest}`) || bytes <= 0 || bytes > MAX_SINGLE_CROP_BYTES) throw unavailable()
  return { key, digest, bytes, mime: 'image/webp' }
}

async function lookup(item: CropIdentity) {
  if (item.source.transient) return { receipt: transientReceipt({ userId: item.key.userId, faceId: item.key.faceId, source: item.source, cropKey: item.cropKey }) ?? null, previous: null }
  const row = await prisma.aiPeopleThumbnail.findUnique({ where: { userId_profileId_faceId: rowKey(item) } })
  if (row?.identity !== item.cropKey || row.proof !== fingerprint(item.source.digest)) {
    return { receipt: null, previous: row?.identity ?? null }
  }
  return { receipt: cropReceipt(row), previous: row.identity }
}

async function renderCrop(item: CropIdentity, signal: AbortSignal) {
  const { file, source } = item
  const check = () => checkCurrent(item, signal)
  const preview = await reconstructSourceFrame(file, {
    digest: source.digest, profileId: source.profileId, signal, authorize: check,
    recoveryPin: item.recoveryPin,
  })
  let receipt: WebpReceipt | undefined
  await dispatch({
    task: 'people.thumbnail', userId: file.userId, signal, check,
    sourceRef: { id: file.id, version: sourceVersion(file), size: preview.bytes, preview,
      ...(item.recoveryPin != null ? { recoveryPin: item.recoveryPin } : {}) },
    params: { box: source.box, digest: preview.digest, mimeType: preview.mime },
    readReceipts: async context => {
      if (context.result.file !== THUMBNAIL_FILE) throw unavailable()
      receipt = await webpReceipt(context, { name: THUMBNAIL_FILE, maxBytes: MAX_SINGLE_CROP_BYTES })
      if (context.result.bytes !== receipt.bytes) throw unavailable()
      return {}
    },
  })
  if (!receipt) throw unavailable()
  return { receipt, verified: await verifyArtifactHead(file, receipt) }
}

export function createPeopleThumbnailCache({ maxFlights = DEFAULT_MAX_FLIGHTS } = {}) {
  const crops = new Map<string, Flight<Awaited<ReturnType<typeof renderCrop>>>>()

  function generate(item: CropIdentity, { previous, signal }: { previous: string | null; signal: AbortSignal }) {
    return coalesceFlight({
      map: crops, limit: maxFlights, key: fingerprint([item.key, item.cropKey, item.source]), callerSignal: signal,
      produce: async (workSignal, beginCommit) => {
        const rendered = await renderCrop(item, workSignal)
        await checkCurrent(item, workSignal)
        if (!item.source.transient) {
          beginCommit()
          await saveCrop(item, { receipt: rendered.receipt, previous, signal: workSignal })
        } else rememberTransientReceipt({ userId: item.key.userId, faceId: item.key.faceId, source: item.source, cropKey: item.cropKey }, rendered.receipt)
        try {
          hintReplica({ userId: item.key.userId, kind: 'people', id: item.key.faceId,
            ...(item.source.requestedFrameIndex === undefined ? {} : { frame: item.source.requestedFrameIndex }), ignored: item.source.ignored })
        } catch { /* WHY: Replica warming must not block publication. */ }
        return rendered
      },
    })
  }

  async function deliverStored(item: CropIdentity, { receipt, background, signal }: {
    receipt: WebpReceipt; background?: boolean; signal: AbortSignal
  }) {
    const url = background ? await verifyArtifactHead(item.file, receipt).then(() => null)
      : await signArtifactGet(item.file, receipt)
    await checkCurrent(item, signal)
    return url
  }

  async function resolve(request: FaceRequest) {
    const signal = sourceFrameTimeout(request.signal)
    signal.throwIfAborted()
    const item = await identity(request)
    let stored = await lookup(item)
    if (stored.receipt) {
      try {
        return await deliverStored(item, { receipt: stored.receipt, background: request.background, signal })
      } catch (error) {
        if (!artifactNeedsRepair(error)) throw error
        if (!item.source.transient) await prisma.aiPeopleThumbnail.deleteMany({ where: { ...rowKey(item), identity: item.cropKey, objectKey: stored.receipt.key } })
        else forgetTransientReceipt({ userId: item.key.userId, faceId: item.key.faceId, source: item.source, cropKey: item.cropKey })
        stored = { receipt: null, previous: null }
      }
    }
    const { receipt, verified } = await generate(item, { previous: stored.previous, signal })
    await checkCurrent(item, signal)
    if (request.background) return null
    const url = await signArtifactGet(item.file, { ...receipt, verified })
    await checkCurrent(item, signal)
    return url
  }

  function clear() {
    for (const flight of crops.values()) flight.controller.abort()
    crops.clear()
  }

  return {
    getForFace: (request: FaceRequest) => resolve(request),
    clear,
  }
}

export const peopleThumbnailCache = createPeopleThumbnailCache()
