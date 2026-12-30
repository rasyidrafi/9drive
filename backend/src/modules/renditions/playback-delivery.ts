import { createHash } from 'node:crypto'
import type { File } from '@prisma/client'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { overrideArtifact } from '../media/artifact.js'
import { activeThumbnailOverride, thumbnailVersion } from '../media/version.js'
import { assertOriginalPreviewAllowed } from '../verification/restrictions.js'
import { browserGrants } from '../s3/browser-artifacts.js'
import { type PlaybackIndex, segmentName } from './playback-index.js'
import { artifactDirectory, requestRendition, renditionVersion, type Rendition } from './queue.js'
import { type ArtifactReceipt, readReceipt } from './remote-artifacts.js'

const maxPosterBytes = 2_097_152
const maxSpriteBytes = 4_194_304
const maxSegmentBytes = 33_554_432
const windowSize = 3
const segmentPath = z.tuple([z.literal('segments'), z.string().regex(/^[a-f0-9]{64}$/),
  z.string().regex(/^[1-9]\d{0,3}$/), z.string().regex(/^[1-9]\d{0,3}$/)])
export type RefreshPreview = () => Promise<File>

function unavailable() {
  return new HttpError(HTTP.NOT_FOUND, 'MEDIA_NOT_FOUND', 'Media unavailable.')
}

function hash(parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function revision(file: File, playback: PlaybackIndex) {
  return hash([renditionVersion(file), playback.job])
}

async function checkCurrent(file: File, refresh: RefreshPreview) {
  const current = await refresh()
  if (thumbnailVersion(current) !== thumbnailVersion(file) || current.contentSha256 !== file.contentSha256)
    throw new HttpError(HTTP.CONFLICT, 'THUMBNAIL_VERSION_STALE', 'Thumbnail version is stale.')
  await assertOriginalPreviewAllowed(current)
}

async function receiptFor(file: File, { name, maxBytes, job }: { name: string; maxBytes: number; job?: string }) {
  const receipt = await readReceipt(artifactDirectory(file), { name, maxBytes }).catch(() => undefined)
  if (!receipt || (job !== undefined && receipt.key.split('/')[2] !== job)) return
  return receipt
}

async function posterReceipt(file: File, rendition: Rendition) {
  const version = activeThumbnailOverride(file)
  if (version === undefined) {
    if (rendition.poster === undefined) return
    return await receiptFor(file, { name: rendition.poster, maxBytes: maxPosterBytes, job: rendition.playback?.job })
  }
  const row = await prisma.thumbnailOverride.findUnique({ where: { fileId: file.id, version }, select: { posterReceipt: true } })
  const receipt = overrideArtifact('poster', row?.posterReceipt)
  if (receipt && receipt.bytes <= maxPosterBytes) return receipt
}

type Resource = { name: string; receipt: ArtifactReceipt | undefined }
async function grantsFor(file: File, resources: Resource[]) {
  const items = resources.flatMap(({ name, receipt }) => receipt ? [{ name, file, receipt, cached: false }] : [])
  const grants = await browserGrants(prisma, items)
  return items.flatMap(item => {
    const grant = grants.get(item)
    if (!grant || !('url' in grant)) return []
    const { bytes, digest } = item.receipt
    return [{ name: item.name, ...grant, bytes, digest }]
  })
}

async function imagesFor(file: File, rendition: Rendition) {
  const playback = rendition.playback
  const [poster, sprite] = await Promise.all([
    posterReceipt(file, rendition),
    playback?.grid && rendition.storyboard !== undefined ? receiptFor(file, {
      name: 'storyboard.webp', maxBytes: maxSpriteBytes, job: playback.job,
    }) : undefined,
  ])
  const images = await grantsFor(file, [{ name: 'poster', receipt: poster }, { name: 'sprite', receipt: sprite }])
  const cover = images.find(item => item.name === 'poster')
  const posterGrant = cover && poster && { ...cover, id: file.id,
    revision: hash([thumbnailVersion(file), file.contentSha256 ?? '', poster.key, poster.digest]) }
  return { posterGrant, spriteGrant: images.find(item => item.name === 'sprite') }
}

export async function privatePlayback(file: File, { rendition, refresh }: {
  rendition: Rendition; refresh: RefreshPreview
}) {
  const index = rendition.playback
  const playback = index && { revision: revision(file, index), variants: index.variants, grid: index.grid }
  // WHY: A missing proof or an unavailable signer leaves the checked single-asset route usable.
  const images = await imagesFor(file, rendition).catch(() => undefined)
  await checkCurrent(file, refresh)
  return { playback, ...images }
}

function segmentNames(playback: PlaybackIndex, { height, first }: { height: number; first: number }) {
  const tier = playback.variants?.find(item => item.height === height)
  if (!tier || first > tier.durations.length) throw unavailable()
  const count = Math.min(windowSize, tier.durations.length - first + 1)
  return [`${height}p-init.mp4`, ...Array.from({ length: count }, (_item, offset) => segmentName(height, first + offset))]
}

// WHY: Resolve the active private preview again after signing. Public shares never enter this path.
export async function segmentWindow(file: File, { parts, refresh }: {
  parts: readonly string[]; refresh: RefreshPreview
}) {
  const path = segmentPath.safeParse(parts)
  if (!path.success) throw unavailable()
  const [, requested, height, first] = path.data
  const { playback, hls } = await requestRendition(file)
  if (hls === undefined || !playback || revision(file, playback) !== requested) throw unavailable()
  const names = segmentNames(playback, { height: Number(height), first: Number(first) })
  const resources = await Promise.all(names.map(async name => ({
    name, receipt: await receiptFor(file, { name, maxBytes: maxSegmentBytes, job: playback.job }),
  })))
  const items = await grantsFor(file, resources)
  await checkCurrent(file, refresh)
  return { revision: requested, items }
}
