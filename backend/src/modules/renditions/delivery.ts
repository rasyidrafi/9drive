import type { File } from '@prisma/client'
import type { Response } from 'express'
import { HttpError } from '../../utils/http-error.js'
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
  if (parts.length !== 1 || parts[0] !== 'media.json') return sendArtifact(file, parts, res)
  const { state, image, poster, remux, hls, storyboard } = await requestRendition(file)
  if (hls || remux) await refreshPlaybackPin(file).catch(() => {})
  // Send only public artifact names, never worker state, local paths or source IDs.
  return res.json({ state, image, poster: poster ?? (image ? undefined : thumbnail), remux, hls, storyboard })
}

export async function deliverMedium(file: File, res: Response) {
  const result = await requestRendition(file)
  if (result.image) return sendArtifact(file, [result.image], res)
  if (result.state === 'pending') return res.status(202).set('Retry-After', '2').end()
  return res.status(404).end()
}
