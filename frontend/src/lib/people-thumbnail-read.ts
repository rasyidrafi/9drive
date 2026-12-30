import { requestThumbnail } from './api'
import { readBrowserArtifact, sha256 } from './browser-artifact'
import { fitsProfile } from './thumbnail-cache-resource'
import { createThumbnailBinaryBatch } from './thumbnail-binary-batch'
import { thumbnailBinding } from './thumbnail-database'
import { canReuseSession } from './thumbnail-policy'
import { scheduleThumbnail } from './thumbnail-queue'
import { webpDimensions } from './thumbnail-webp'
import { faceKey, facePath, type FaceIdentity, type ReadyFaceGrant } from './people-thumbnail-contract'

const edge = 192
const maxFaceBytes = 262_144
const localBytes = import.meta.env.MODE === 'ai'
  ? createThumbnailBinaryBatch<FaceIdentity & { revision: string }>('/system/ai/people/faces/thumbnail-bytes') : undefined

export function assertPeopleSession(binding: string) {
  if (thumbnailBinding() !== binding || !canReuseSession()) throw new DOMException('Session changed', 'AbortError')
}

async function validFace(blob: Blob, grant: ReadyFaceGrant) {
  if (blob.type !== 'image/webp' || blob.size !== grant.bytes) return false
  if (!fitsProfile(await webpDimensions(blob), edge)) return false
  return await sha256(await blob.arrayBuffer()) === grant.digest
}

async function readDirect(grant: ReadyFaceGrant, { binding, signal }: { binding: string; signal: AbortSignal }) {
  if (!('url' in grant)) return
  try {
    const data = await readBrowserArtifact(grant, { signal, limit: maxFaceBytes })
    const blob = new Blob([data], { type: 'image/webp' })
    if (!fitsProfile(await webpDimensions(blob), edge)) throw new Error('Invalid People thumbnail dimensions')
    signal.throwIfAborted()
    assertPeopleSession(binding)
    return blob
  } catch {
    signal.throwIfAborted()
    assertPeopleSession(binding)
    return
  }
}

async function readReady(grant: ReadyFaceGrant, { binding, signal }: { binding: string; signal: AbortSignal }) {
  assertPeopleSession(binding)
  let blob: Blob | undefined
  let verified = false
  if ('local' in grant) {
    if (!localBytes) throw new Error('People thumbnails unavailable')
    blob = await localBytes.request({ value: { id: grant.id, ignored: grant.ignored, ...(grant.frame === undefined ? {} : { frame: grant.frame }), revision: grant.revision },
      key: JSON.stringify([faceKey(grant), grant.revision, grant.bytes, grant.digest]), binding, bytes: grant.bytes, signal })
  } else if ('url' in grant) {
    blob = await readDirect(grant, { binding, signal })
    verified = blob !== undefined
  }
  signal.throwIfAborted()
  assertPeopleSession(binding)
  if (!blob) {
    const result = await requestThumbnail(facePath(grant), signal)
    signal.throwIfAborted()
    assertPeopleSession(binding)
    if (!result.blob) return result
    blob = result.blob
  }
  if (!verified && !await validFace(blob, grant)) throw new Error('Invalid People thumbnail')
  signal.throwIfAborted()
  assertPeopleSession(binding)
  return { blob, retryAfter: null }
}

export function scheduleReadyFace(grant: ReadyFaceGrant, { binding, options }: { binding: string; options: Parameters<typeof scheduleThumbnail>[0] }) {
  return scheduleThumbnail({ path: options.path, priority: options.priority, request: (_path, signal) => readReady(grant, { binding, signal }) })
}

export function scheduleResolvedFace(face: FaceIdentity, { binding, options }: { binding: string; options: Parameters<typeof scheduleThumbnail>[0] }) {
  return scheduleThumbnail({ ...options, grantState: 'resolve', path: facePath(face), request: async (path, signal) => {
    assertPeopleSession(binding)
    const result = await requestThumbnail(path, signal)
    signal.throwIfAborted()
    assertPeopleSession(binding)
    if (result.blob && (result.blob.type !== 'image/webp' || result.blob.size > maxFaceBytes || !fitsProfile(await webpDimensions(result.blob), edge))) {
      throw new Error('Invalid People thumbnail')
    }
    signal.throwIfAborted()
    assertPeopleSession(binding)
    return result
  } })
}
