import { video1080 as maxHeight, videoTierAspectRatio } from './video-quality'

import { type BrowserArtifact, isBrowserArtifact } from './browser-artifact'

export type VideoTier = {
  height: number; width: number; actualHeight: number; durations: number[]
  bandwidth: number; average: number; codecs?: string
}
export type StoryboardGrid = { columns: number; width: number; height: number; intervalMs: number; tileCount: number; durationMs: number }
export type PlaybackIndex = { revision: string; variants?: VideoTier[]; grid?: StoryboardGrid }
export type PosterGrant = BrowserArtifact & { id: string; revision: string }
export type PreviewAssets = { playback?: PlaybackIndex; posterGrant?: PosterGrant; spriteGrant?: BrowserArtifact }

const hash = /^[a-f0-9]{64}$/
const maxAxis = Math.round(maxHeight * videoTierAspectRatio)
const maxSegments = 7300
const maxTiers = 2
const maxTotalSeconds = 14_688
const maxTiles = 100
const maxColumns = 10
const tileWidth = 160
const tileHeight = 90
const maxDurationMs = 14_400_000
const minIntervalMs = 5000

function positive(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= max
}

function durations(value: unknown): value is number[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxSegments) return false
  let total = 0
  for (const seconds of value) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return false
    total += seconds
  }
  return total <= maxTotalSeconds
}

function supportedCodecs(codecs: unknown) {
  return codecs === undefined || (typeof codecs === 'string' && /^avc1\.[a-f0-9]{6}(,mp4a\.40\.2)?$/.test(codecs))
}

function tier(value: unknown): value is VideoTier {
  if (value === null || typeof value !== 'object') return false
  const item = value as Partial<VideoTier>
  return positive(item.height, maxHeight) && positive(item.actualHeight, maxAxis) && positive(item.width, maxAxis) &&
    positive(item.bandwidth) && positive(item.average) && durations(item.durations) &&
    supportedCodecs(item.codecs)
}

function validGrid(value: unknown): value is StoryboardGrid {
  if (value === null || typeof value !== 'object') return false
  const item = value as Partial<StoryboardGrid>
  return positive(item.durationMs, maxDurationMs) && positive(item.intervalMs, maxDurationMs) && item.intervalMs >= minIntervalMs &&
    item.width === tileWidth && item.height === tileHeight && positive(item.tileCount, maxTiles) &&
    item.tileCount === Math.ceil(item.durationMs / item.intervalMs) && item.columns === Math.min(item.tileCount, maxColumns)
}

function parseIndex(value: unknown): PlaybackIndex | undefined {
  if (value === null || typeof value !== 'object') return
  const { revision, variants, grid } = value as Record<string, unknown>
  if (typeof revision !== 'string' || !hash.test(revision)) return
  const index: PlaybackIndex = { revision }
  if (Array.isArray(variants) && variants.length > 0 && variants.length <= maxTiers && variants.every(tier)) index.variants = variants
  if (validGrid(grid)) index.grid = grid
  return index
}

function validPoster(value: unknown): value is PosterGrant {
  if (!isBrowserArtifact(value)) return false
  const { revision, id } = value as Partial<PosterGrant>
  return typeof revision === 'string' && hash.test(revision) && typeof id === 'string' && /^[a-zA-Z0-9_-]{1,36}$/.test(id)
}

export function privateAssets(base: URL, value: object): PreviewAssets {
  if (!/\/files\/preview\/[^/]+\/$/.test(base.pathname)) return {}
  const { playback, posterGrant, spriteGrant } = value as Record<string, unknown>
  const assets: PreviewAssets = {}
  const index = parseIndex(playback)
  if (index) assets.playback = index
  if (validPoster(posterGrant)) assets.posterGrant = posterGrant
  if (index?.grid && isBrowserArtifact(spriteGrant)) assets.spriteGrant = spriteGrant
  return assets
}
