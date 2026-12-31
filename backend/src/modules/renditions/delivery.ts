import type { File } from '@prisma/client'
import type { Response } from 'express'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { assertThumbnailCurrent, getOverridePoster } from '../media/delivery.js'
import { activeThumbnailOverride, thumbnailVersion } from '../media/version.js'
import { assertOriginalPreviewAllowed } from '../verification/restrictions.js'
import { artifactNeedsRepair, signArtifactGet } from '../s3/direct-artifact.js'
import { isArtifactSegment, MAX_ARTIFACT_PATH_DEPTH } from './artifact-name.js'
import { discardStaleRendition, refreshPlaybackPin } from './cleanup.js'
import {
  artifactDirectory,
  manualFrameKind,
  publishedVideoPlayback,
  renditionRoot,
  renditionVersion,
  requestRendition,
  touchArtifact,
} from './queue.js'
import { privatePlayback, segmentWindow, type RefreshPreview } from './playback-delivery.js'
import { hlsResource, readReceipt } from './remote-artifacts.js'

const types = new Map([
  ['m3u8', 'application/vnd.apple.mpegurl'],
  ['mp4', 'video/mp4'],
  ['m4s', 'video/iso.segment'],
  ['webp', 'image/webp'],
  ['vtt', 'text/vtt; charset=utf-8'],
])
const HTTP_FOUND = 302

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

function isRenditionChild(rendition: Awaited<ReturnType<typeof requestRendition>>, name: string): boolean {
  return (Boolean(rendition.hls) && hlsResource(name)) || (Boolean(rendition.storyboard) && name === 'storyboard.webp')
}

async function sendArtifact(file: File, { parts, res }: { parts: unknown; res: Response }) {
  const asset = artifactPath(parts)
  if (!asset || asset.name.includes('/') || renditionRoot() === undefined) throw mediaUnavailable()
  const rendition = await requestRendition(file)
  const child = isRenditionChild(rendition, asset.name)
  if (!child && ![rendition.image, rendition.poster, rendition.remux, rendition.hls, rendition.storyboard].includes(asset.name))
    throw mediaUnavailable()
  const root = artifactDirectory(file)
  const receipt = await readReceipt(root, { name: asset.name, maxBytes: Number.MAX_SAFE_INTEGER }).catch(
    () => undefined,
  )
  if (!receipt) throw mediaUnavailable()
  const url = await signArtifactGet(file, receipt).catch(async (error: unknown) => {
    if (!artifactNeedsRepair(error)) throw error
    await discardStaleRendition(file, { name: asset.name, key: receipt.key })
    await requestRendition(file)
    throw mediaUnavailable()
  })
  if (res.destroyed) return
  void touchArtifact(root).catch(() => undefined)
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'private, no-store',
    'X-Rendition-Version': renditionVersion(file),
  })
  return res.status(HTTP_FOUND).set('Location', url).end()
}

async function currentManualPoster(file: File) {
  if (manualFrameKind(file) === undefined) return undefined
  await assertThumbnailCurrent(file)
  return activeThumbnailOverride(file) === undefined
    ? undefined
    : `manual-poster-${thumbnailVersion(file)}.webp`
}

async function playbackAssets(file: File, { rendition, manual, refresh }: {
  rendition: Awaited<ReturnType<typeof requestRendition>>; manual?: string; refresh?: RefreshPreview
}) {
  if ((rendition.hls ?? '') !== '' || (rendition.remux ?? '') !== '') await refreshPlaybackPin(file).catch(() => undefined)
  if (refresh && (manual ?? rendition.poster ?? rendition.playback) !== undefined) return await privatePlayback(file, { rendition, refresh })
}

async function sendManifest(file: File, { res, refresh }: { res: Response; refresh?: RefreshPreview }) {
  const rendition = await requestRendition(file)
  const { state, image, poster, remux, hls, storyboard, safeOriginal } = rendition
  const manual = await currentManualPoster(file)
  const assets = await playbackAssets(file, { rendition, manual, refresh })
  // WHY: Bypass Express's conditional 304 handling. Never return internal object keys or job IDs.
  const body = Buffer.from(
    JSON.stringify({
      state,
      image,
      poster: manual ?? poster,
      remux,
      hls,
      storyboard,
      safeOriginal,
      qualities: rendition.playback?.variants?.map(variant => variant.height),
      ...assets,
    }),
  )
  return res.type('application/json').set('Content-Length', String(body.length)).end(body)
}

export async function assertInlinePlaybackReady(file: File) {
  if (file.mimeType.startsWith('video/') && !await publishedVideoPlayback(file)) {
    throw new HttpError(HTTP.CONFLICT, 'VIDEO_PREVIEW_NOT_READY', 'Video preview is not ready.')
  }
}

export async function deliverMedia(
  file: File,
  { parts, res, refresh }: { parts: readonly string[]; res: Response; refresh?: RefreshPreview },
) {
  res.set('Cache-Control', 'private, no-store')
  await assertOriginalPreviewAllowed(file)
  const name = parts.length === 1 ? parts[0] : undefined
  if (name === 'media.json') return await sendManifest(file, { res, refresh })
  if (refresh && parts[0] === 'segments') {
    const body = await segmentWindow(file, { parts, refresh })
    return res.type('application/json').end(JSON.stringify(body))
  }
  const manualPoster = /^manual-poster-([a-f0-9]{64})\.webp$/.exec(name ?? '')
  if (manualPoster !== null) return res.set('Referrer-Policy', 'no-referrer').status(HTTP_FOUND).set('Location', await getOverridePoster(file, manualPoster[1])).end()
  // WHY: An old automatic-poster URL must not bypass a newly installed override.
  if (name === 'poster.webp' && (await currentManualPoster(file)) !== undefined)
    throw mediaUnavailable()
  return await sendArtifact(file, { parts, res })
}

export async function deliverMedium(file: File, res: Response) {
  await assertOriginalPreviewAllowed(file)
  const result = await requestRendition(file)
  if (result.image !== undefined && result.image !== '')
    return await sendArtifact(file, { parts: [result.image], res })
  if (result.state === 'pending') return res.status(HTTP.ACCEPTED).set('Retry-After', '2').end()
  return res.status(HTTP.NOT_FOUND).end()
}
