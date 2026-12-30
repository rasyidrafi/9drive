import { requestThumbnail } from './api'
import { readBrowserArtifact, sha256, type BrowserArtifact } from './browser-artifact'
import { createThumbnailBinaryBatch } from './thumbnail-binary-batch'
import { fitsProfile } from './thumbnail-cache-resource'
import { saveThumbnail, storedThumbnail, thumbnailBinding, type ThumbnailIndex } from './thumbnail-database'
import { canReuseSession } from './thumbnail-policy'
import { scheduleThumbnail } from './thumbnail-queue'
import type { ThumbnailScheduleRequest } from './thumbnail-scheduler'
import { webpDimensions } from './thumbnail-webp'

const maxBytes = 8_388_608
const edge = 384
const rateLimited = 429

type ApprovedCover = { id: string; version: string; state: 'ready'; revision: string; bytes: number; digest: string } &
  ({ cached: true } | { local: true } | BrowserArtifact)
export type ThumbnailGrant = ApprovedCover | { id: string; state: 'denied'; stale?: boolean } | { id: string; version: string; state: 'resolve' }
type ReadContext = { binding: string; snapshot?: ThumbnailIndex }
const localBytes = createThumbnailBinaryBatch<{ id: string; version: string; revision: string }>('/files/batch/thumbnail-bytes')
const counts = { persistentHits: 0, directReads: 0, individualReads: 0, invalidEntries: 0 }

export function thumbnailReadStats() { return { ...counts } }

export function assertThumbnailSession(binding: string) {
  if (binding !== thumbnailBinding() || !canReuseSession()) throw new DOMException('Session changed', 'AbortError')
}

async function validCover(blob: Blob, cover: ApprovedCover) {
  if (blob.type !== 'image/webp' || blob.size !== cover.bytes || blob.size > maxBytes) return false
  if (!fitsProfile(await webpDimensions(blob), edge)) return false
  return await sha256(await blob.arrayBuffer()) === cover.digest
}

async function cachedBlob(cover: ApprovedCover, context: ReadContext) {
  if (!context.snapshot || context.snapshot.revisions.get(cover.id) !== cover.revision) return
  const blob = await storedThumbnail(context.snapshot, cover)
  if (blob && await validCover(blob, cover).catch(() => false)) {
    counts.persistentHits++
    return blob
  }
  counts.invalidEntries++
  return
}

async function readDirect(cover: ApprovedCover, signal: AbortSignal) {
  if (!('url' in cover)) return
  try {
    counts.directReads++
    const data = await readBrowserArtifact(cover, { signal, limit: maxBytes })
    const blob = new Blob([data], { type: 'image/webp' })
    if (fitsProfile(await webpDimensions(blob), edge)) return blob
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof Error && 'status' in error && error.status === rateLimited) throw error
  }
  return
}

async function checkedFallback(cover: ApprovedCover, { signal, path }: { signal: AbortSignal; path: string }) {
  counts.individualReads++
  const response = await requestThumbnail(path, signal)
  if (response.blob && !await validCover(response.blob, cover)) throw new Error('Unexpected thumbnail revision')
  return response
}

function networkRead(cover: ApprovedCover, { binding, snapshot }: ReadContext) {
  const path = `/files/${encodeURIComponent(cover.id)}/thumbnail?v=${cover.version}`
  return async (_key: string, signal: AbortSignal) => {
    if (binding !== thumbnailBinding()) throw new DOMException('Session changed', 'AbortError')
    let blob: Blob | undefined
    if ('local' in cover) {
      blob = await localBytes.request({ value: { id: cover.id, version: cover.version, revision: cover.revision },
        key: JSON.stringify([cover.id, cover.version, cover.revision, cover.bytes, cover.digest]),
        binding, bytes: cover.bytes, signal })
      if (blob && !await validCover(blob, cover)) throw new Error('Invalid local thumbnail')
    } else blob = await readDirect(cover, signal)
    signal.throwIfAborted()
    // WHY: 403, 404, 412 and failed CORS or digest checks require a fresh authorized inspection.
    const result = blob ? { blob, retryAfter: null } : await checkedFallback(cover, { signal, path })
    signal.throwIfAborted()
    assertThumbnailSession(binding)
    if (result.blob && snapshot) void saveThumbnail(snapshot, { cover, blob: result.blob })
    return result
  }
}

export function coverKey({ id, revision }: { id: string; revision: string }) {
  return `/files/${encodeURIComponent(id)}/thumbnail?v=${revision}`
}

export async function prepareCover(cover: ApprovedCover, { memoryHit, ...context }: ReadContext & { memoryHit: boolean }) {
  const blob = memoryHit ? undefined : await cachedBlob(cover, context)
  assertThumbnailSession(context.binding)
  return (options: ThumbnailScheduleRequest) => {
    if (!blob) return scheduleThumbnail({ ...options, request: networkRead(cover, context) })
    // WHY: A verified local hit never waits for a network slot behind slow storage reads.
    return { ready: Promise.resolve(blob), cancel: () => undefined, promote: () => undefined }
  }
}
