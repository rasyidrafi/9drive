import type { File } from '@prisma/client'
import type { Response } from 'express'
import { HttpError } from '../../utils/http-error.js'
import { assertThumbnailCurrent, getOverridePoster } from '../media/delivery.js'
import { activeThumbnailOverride, thumbnailVersion } from '../media/version.js'
import { refreshPlaybackPin, retainRendition } from './cleanup.js'
import { artifactDirectory, renditionRoot, renditionVersion, requestRendition, touchArtifact } from './queue.js'

const types: Record<string, string> = {
  m3u8: 'application/vnd.apple.mpegurl', mp4: 'video/mp4', m4s: 'video/iso.segment',
  webp: 'image/webp', vtt: 'text/vtt; charset=utf-8',
}

// Express 5 wildcard params are decoded arrays. Never join arbitrary strings
// supplied by clients, even when the request has a valid preview capability.
export function artifactPath(parts: unknown) {
  if (!Array.isArray(parts) || !parts.length || parts.length > 4 ||
      !parts.every(part => typeof part === 'string' && /^[a-zA-Z0-9_-]+(?:\.[a-z0-9]+)?$/.test(part))) return
  const name = parts.join('/')
  const type = types[name.slice(name.lastIndexOf('.') + 1)]
  if (!name.includes('.') || typeof type !== 'string') return
  return { name, type }
}

async function sendArtifact(file: File, parts: unknown, res: Response) {
  const asset = artifactPath(parts)
  if (!asset || !renditionRoot()) throw new HttpError(404, 'MEDIA_NOT_FOUND', 'Media unavailable.')
  const root = artifactDirectory(file)
  // HLS segment requests already keep the directory warm. Only a large
  // single remux transfer can outlive the eviction grace period.
  const lease = asset.name === 'preview.mp4' ? await retainRendition(file) : undefined
  if (res.destroyed) { await lease?.release(); return }
  if (lease) res.once('close', () => { void lease.release() })
  res.set({
    'Content-Type': asset.type, 'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store', 'X-Rendition-Version': renditionVersion(file),
  })
  res.sendFile(asset.name, { root, dotfiles: 'deny', cacheControl: false }, error => {
    if (!error) { void touchArtifact(root); return }
    if (res.destroyed) return
    if (res.headersSent) res.destroy()
    else res.status('statusCode' in error && error.statusCode === 416 ? 416 : 404).end()
  })
}

export async function deliverMedia(file: File, parts: string[], res: Response, thumbnail?: string) {
  res.set('Cache-Control', 'private, no-store')
  const video = file.mimeType.toLowerCase().startsWith('video/')
  const manualPoster = parts.length === 1 && /^manual-poster-([a-f0-9]{64})\.webp$/.exec(parts[0])
  if (manualPoster) {
    const data = await getOverridePoster(file, manualPoster[1])
    if (res.destroyed) return
    return res.status(200).type('image/webp').set('X-Content-Type-Options', 'nosniff')
      .set('Content-Length', String(data.length)).end(data)
  }
  if (parts.length !== 1 || parts[0] !== 'media.json') {
    if (video && parts.length === 1 && parts[0] === 'poster.webp') {
      // Old automatic-poster URLs cannot bypass a newly installed override.
      await assertThumbnailCurrent(file)
      if (activeThumbnailOverride(file)) throw new HttpError(404, 'MEDIA_NOT_FOUND', 'Media unavailable.')
    }
    return sendArtifact(file, parts, res)
  }
  const { state, image, poster, remux, hls, storyboard } = await requestRendition(file)
  if (hls || remux) await refreshPlaybackPin(file).catch(() => {})
  if (video) await assertThumbnailCurrent(file)
  const manual = video && activeThumbnailOverride(file)
    ? `manual-poster-${thumbnailVersion(file)}.webp` : undefined
  // Send only public artifact names, never worker state, local paths or source IDs.
  // Express's json()/send() can turn a deliberately no-store response into a
  // 304 for If-None-Match: *. A manifest must describe the current override.
  const body = Buffer.from(JSON.stringify({ state, image, poster: manual ?? poster ?? (image ? undefined : thumbnail), remux, hls, storyboard }))
  return res.type('application/json').set('Content-Length', String(body.length)).end(body)
}

export async function deliverMedium(file: File, res: Response) {
  const result = await requestRendition(file)
  if (result.image) return sendArtifact(file, [result.image], res)
  if (result.state === 'pending') return res.status(202).set('Retry-After', '2').end()
  return res.status(404).end()
}
