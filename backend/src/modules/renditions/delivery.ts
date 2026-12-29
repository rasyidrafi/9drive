import { assertLegacyPreviewAllowed } from '../recovery/restrictions.js'
import type { File } from '@prisma/client'
import type { Response } from 'express'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { assertThumbnailCurrent, getOverridePoster } from '../media/delivery.js'
import { activeThumbnailOverride, thumbnailVersion } from '../media/version.js'
import { isArtifactSegment, MAX_ARTIFACT_PATH_DEPTH } from './artifact-name.js'
import { refreshPlaybackPin, retainRendition } from './cleanup.js'
import {
  artifactDirectory,
  manualFrameKind,
  renditionRoot,
  renditionVersion,
  requestRendition,
  touchArtifact,
} from './queue.js'

const types = new Map([
  ['m3u8', 'application/vnd.apple.mpegurl'],
  ['mp4', 'video/mp4'],
  ['m4s', 'video/iso.segment'],
  ['webp', 'image/webp'],
  ['vtt', 'text/vtt; charset=utf-8'],
])

// WHY: A valid preview capability does not authorize arbitrary filesystem paths.
export function artifactPath(parts: unknown) {
  if (
    !Array.isArray(parts) ||
    parts.length === 0 ||
    parts.length > MAX_ARTIFACT_PATH_DEPTH ||
    !parts.every(isArtifactSegment)
  )
    return
  const name = parts.join('/')
  const extensionIndex = name.lastIndexOf('.')
  if (extensionIndex === -1) return
  const extension = name.slice(extensionIndex + 1)
  const type = types.get(extension)
  if (type === undefined) return
  return { name, type }
}

function mediaUnavailable() {
  return new HttpError(HTTP.NOT_FOUND, 'MEDIA_NOT_FOUND', 'Media unavailable.')
}

function finishArtifact(res: Response, root: string) {
  return (error?: Error | null) => {
    if (error == null) {
      void touchArtifact(root)
      return
    }
    if (res.destroyed) return
    if (res.headersSent) {
      res.destroy()
      return
    }
    const status =
      'statusCode' in error && error.statusCode === HTTP.RANGE_NOT_SATISFIABLE
        ? HTTP.RANGE_NOT_SATISFIABLE
        : HTTP.NOT_FOUND
    res.status(status).end()
  }
}

async function sendArtifact(file: File, { parts, res }: { parts: unknown; res: Response }) {
  const asset = artifactPath(parts)
  if (!asset || renditionRoot() === undefined) throw mediaUnavailable()
  const root = artifactDirectory(file)
  // WHY: Only a large single remux transfer can outlive the eviction grace period.
  const lease = asset.name === 'preview.mp4' ? await retainRendition(file) : undefined
  if (res.destroyed) {
    await lease?.release()
    return
  }
  if (lease)
    res.once('close', () => {
      void lease.release()
    })
  res.set({
    'Content-Type': asset.type,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
    'X-Rendition-Version': renditionVersion(file),
  })
  res.sendFile(
    asset.name,
    { root, dotfiles: 'deny', cacheControl: false },
    finishArtifact(res, root),
  )
}

async function currentManualPoster(file: File) {
  if (manualFrameKind(file) === undefined) return undefined
  await assertThumbnailCurrent(file)
  return activeThumbnailOverride(file) === undefined
    ? undefined
    : `manual-poster-${thumbnailVersion(file)}.webp`
}

async function sendManifest(file: File, { res, thumbnail }: { res: Response; thumbnail?: string }) {
  const { state, image, poster, remux, hls, storyboard } = await requestRendition(file)
  if ((hls ?? '') !== '' || (remux ?? '') !== '')
    await refreshPlaybackPin(file).catch(() => undefined)
  const manual = await currentManualPoster(file)
  // WHY: Send only public artifact names, and bypass Express's conditional 304 handling.
  const body = Buffer.from(
    JSON.stringify({
      state,
      image,
      poster: manual ?? poster ?? ((image ?? '') === '' ? thumbnail : undefined),
      remux,
      hls,
      storyboard,
    }),
  )
  return res.type('application/json').set('Content-Length', String(body.length)).end(body)
}

export async function deliverMedia(
  file: File,
  { parts, res, thumbnail }: { parts: readonly string[]; res: Response; thumbnail?: string },
) {
  res.set('Cache-Control', 'private, no-store')
  await assertLegacyPreviewAllowed(file)
  const name = parts.length === 1 ? parts[0] : undefined
  if (name === 'media.json') return await sendManifest(file, { res, thumbnail })
  const manualPoster = name === undefined ? null : /^manual-poster-([a-f0-9]{64})\.webp$/.exec(name)
  if (manualPoster !== null) {
    const data = await getOverridePoster(file, manualPoster[1])
    if (res.destroyed) return
    return res
      .status(HTTP.OK)
      .type('image/webp')
      .set('X-Content-Type-Options', 'nosniff')
      .set('Content-Length', String(data.length))
      .end(data)
  }
  // WHY: An old automatic-poster URL must not bypass a newly installed override.
  if (name === 'poster.webp' && (await currentManualPoster(file)) !== undefined)
    throw mediaUnavailable()
  return await sendArtifact(file, { parts, res })
}

export async function deliverMedium(file: File, res: Response) {
  await assertLegacyPreviewAllowed(file)
  const result = await requestRendition(file)
  if (result.image !== undefined && result.image !== '')
    return await sendArtifact(file, { parts: [result.image], res })
  if (result.state === 'pending') return res.status(HTTP.ACCEPTED).set('Retry-After', '2').end()
  return res.status(HTTP.NOT_FOUND).end()
}
