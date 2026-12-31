import type { ReactNode, RefObject } from 'react'
import type { PreviewAssets } from '@/lib/video-index'
import { videoTierAspectRatio, type PlaybackTier } from '@/lib/video-quality'
import type { ManifestResult } from '@/lib/media-manifest'
import type Hls from 'hls.js'
import type { PreviewAccess } from '@/lib/media-access'
import type { ThumbnailActionHandler } from './video-thumbnail'

export type PreviewRefreshResult = string | PreviewAccess

export type NormalizedPreviewRefresh = {
  url: string
  directUrl?: string
  directExpiresAt?: number
  structured: boolean
}

export function normalizePreviewRefresh(result: PreviewRefreshResult): NormalizedPreviewRefresh {
  if (typeof result === 'string') return { url: result, structured: false }
  return {
    url: result.url,
    directUrl: result.directUrl,
    directExpiresAt: result.directExpiresAt,
    structured: true,
  }
}

export type SourceChoice = 'preview' | '720' | 'original' | 'drive'
export type SourceKind = 'hls' | 'direct' | 'proxy'
export type Settings = { volume: number; muted: boolean; rate: number }
export type Snapshot = { time: number; playing: boolean }
export type EngineProps = Omit<PreviewAssets, 'posterGrant'> & {
  tools: ReactNode; subtitleTools: ReactNode
  loop: boolean
  captions?: string
  url: string; kind: SourceKind; poster?: string; title: string; storyboard?: string; downloadUrl?: string; tier: PlaybackTier
  settings: Settings; hlsRef: RefObject<Hls | null>; nativeRef: RefObject<HTMLVideoElement | null>
  onReady: () => void; onProgress: () => void; onPause: () => void; onEnded: () => void; onSettings: () => void
  onError: (code?: number) => void; startPosition: () => number
  captureRef?: RefObject<(() => boolean) | null>
  onThumbnailAction?: ThumbnailActionHandler
  onDownloadOriginal?: () => void
}
export type VideoPlayerProps = PreviewAssets & {
  initialPoster?: string
  src: string
  downloadUrl?: string | null
  hls?: string
  remux?: string
  safeOriginal?: true
  qualities?: PlaybackTier[]
  manifestState?: ManifestResult['state']
  onRetryPreview?: () => void
  poster?: string
  title: string
  resumeKey?: string
  driveUrl?: string
  onRefresh?: () => Promise<PreviewRefreshResult>
  onRefreshAccess?: () => Promise<PreviewAccess>
  storyboard?: string
  accountId?: string
  directUrl?: string
  directExpiresAt?: number
  captureRef?: RefObject<(() => boolean) | null>
  onThumbnailAction?: ThumbnailActionHandler
  onDownloadOriginal?: () => void
}

const defaults: Settings = { volume: 1, muted: false, rate: 1 }
const storagePrefix = '9drive:video:v1:'
const playbackRateMin = 0.25
const playbackRateMax = 4
const resumeMinSeconds = 5
const resumeEndRatio = 0.95
const resumeEndMarginSeconds = 10

export const recoveryPositionToleranceSeconds = 5
export const progressSaveIntervalMs = 5_000
export const capabilityRefreshDelayMs = 540_000
export const manifestPingIntervalMs = 240_000
export const manifestPingTimeoutMs = 10_000
export const maxCaptionBytes = 2_097_152
export const hlsNetworkError = 2
export const hlsFatalError = 3
export const hlsNativeError = 4

const AMZ_DATE_PATTERN = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/
const directExpirySecondMs = 1_000
const monthIndexOffset = 1

function parseSignedDate(value: string | null): number | undefined {
  if (value === null) return undefined
  const match = AMZ_DATE_PATTERN.exec(value)
  if (match === null) return undefined
  const [, year, month, day, hour, minute, second] = match
  const parsed = Date.UTC(
    Number(year), Number(month) - monthIndexOffset, Number(day),
    Number(hour), Number(minute), Number(second),
  )
  return Number.isFinite(parsed) ? parsed : undefined
}

function signedDirectExpiry(parsed: URL): number | undefined {
  const signedAt = parseSignedDate(
    parsed.searchParams.get('X-Amz-Date') ?? parsed.searchParams.get('X-Goog-Date'),
  )
  if (signedAt === undefined) return undefined
  const expires = Number(
    parsed.searchParams.get('X-Amz-Expires') ?? parsed.searchParams.get('X-Goog-Expires'),
  )
  if (!Number.isFinite(expires) || expires <= 0) return undefined
  return signedAt + expires * directExpirySecondMs
}

export function previewUrlExpiresAt(url: string | undefined): number | undefined {
  if (!hasText(url)) return undefined
  try {
    const base = typeof window === 'undefined' ? undefined : window.location.href
    return signedDirectExpiry(base === undefined ? new URL(url) : new URL(url, base))
  } catch {
    return undefined
  }
}

export function hasText(value: string | undefined): value is string {
  return value !== undefined && value.length > 0
}

export function readStorage(key: string): string | null {
  try { return localStorage.getItem(key) } catch { return null }
}
export function writeStorage(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
  } catch { /* WHY: Storage may be disabled or full. Playback must still work. */ }
}
export function settingsKey(accountId: string) { return `${storagePrefix}settings:${encodeURIComponent(accountId)}` }
export function positionKey(accountId: string, resumeKey: string) {
  return `${storagePrefix}position:${encodeURIComponent(accountId)}:${encodeURIComponent(resumeKey)}`
}

export function readInitialPosition(accountId?: string, resumeKey?: string): Snapshot | null {
  if (!hasText(accountId) || !hasText(resumeKey)) return null
  const time = Number(readStorage(positionKey(accountId, resumeKey)))
  return Number.isFinite(time) && time >= resumeMinSeconds ? { time, playing: false } : null
}

function parseVolume(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1
  return Math.min(1, Math.max(0, value))
}
function parseRate(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < playbackRateMin || value > playbackRateMax) return 1
  return value
}

export function readVideoSettings(accountId?: string): Settings {
  if (!hasText(accountId)) return { ...defaults }
  try {
    const value = JSON.parse(readStorage(settingsKey(accountId)) ?? '{}') as Partial<Settings>
    return {
      volume: parseVolume(value.volume),
      muted: typeof value.muted === 'boolean' ? value.muted : false,
      rate: parseRate(value.rate),
    }
  } catch { return { ...defaults } }
}

export function resumePosition(time: number, duration: number): number {
  if (!Number.isFinite(time) || !Number.isFinite(duration) || duration <= 0 || time < resumeMinSeconds ||
      time >= duration * resumeEndRatio || duration - time <= resumeEndMarginSeconds) return 0
  return time
}

export function fixedLevelIndex(levels: readonly { width: number; height: number }[], tier: PlaybackTier): number {
  let chosen = -1, pixels = 0
  const longAxisLimit = Math.round(tier * videoTierAspectRatio)
  for (const [index, { width, height }] of levels.entries()) {
    if (Math.min(width, height) > tier || Math.max(width, height) > longAxisLimit) continue
    const area = width * height
    if (area <= pixels) continue
    chosen = index
    pixels = area
  }
  return chosen
}

function hasOriginalPrefix(value: string, original: string): boolean {
  if (value === original) return true
  return value.startsWith(original) && ['/', '?', '#'].includes(value.charAt(original.length))
}

function resolveRelativeAsset(asset: string, currentSrc: string): string | undefined {
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/|\/)/i.test(asset)) return undefined
  if (asset.startsWith('?') || asset.startsWith('#')) return currentSrc + asset
  return `${currentSrc.replace(/\/$/, '')}/${asset.replace(/^\.\//, '')}`
}

type NormalizeAssetInput = { asset: string; originalSrc: string; currentSrc: string }

function resolveNormalizedAsset({ asset, originalSrc, currentSrc }: NormalizeAssetInput): string | undefined {
  try {
    const base = typeof window === 'undefined' ? 'http://localhost' : window.location.href
    const original = new URL(originalSrc, base).href
    const absolute = new URL(asset, base).href
    if (hasOriginalPrefix(absolute, original)) return currentSrc + absolute.slice(original.length)
  } catch { /* WHY: Leave an unrelated asset untouched. */ }
  return undefined
}

type VideoAssetSource = { asset?: string; originalSrc: string; currentSrc: string }
export function resolveVideoAsset({ asset, originalSrc, currentSrc }: VideoAssetSource): string | undefined {
  if (!hasText(asset)) return undefined
  if (hasOriginalPrefix(asset, originalSrc)) return currentSrc + asset.slice(originalSrc.length)
  return resolveRelativeAsset(asset, currentSrc) ??
    resolveNormalizedAsset({ asset, originalSrc, currentSrc }) ?? asset
}

type SelectSourceInput = {
  choice: SourceChoice
  embed?: string
  hlsUrl?: string
  remuxUrl?: string
  directSource?: string
  noDirect: boolean
  safeOriginal: boolean
  manifestState?: VideoPlayerProps['manifestState']
  base: string
}

type PlaybackSource = { kind: SourceKind; currentUrl: string; pinned: boolean; blocked: boolean; showDrive: boolean }

export function sourceIsPlayable({ manifestState, safeOriginal, hlsUrl, remuxUrl }: Pick<SelectSourceInput, 'manifestState' | 'safeOriginal' | 'hlsUrl' | 'remuxUrl'>): boolean {
  const published = manifestState === undefined || manifestState === 'ready' || manifestState === 'original'
  return published && (safeOriginal || hasText(hlsUrl) || hasText(remuxUrl))
}

export function isVideoPreparing(state: VideoPlayerProps['manifestState']) {
  return state === 'loading' || state === 'pending'
}

export function videoPreparationStatus(state: VideoPlayerProps['manifestState']) {
  if (isVideoPreparing(state)) return 'Video is preparing…'
  return state === 'failed' ? 'Video preparation failed.' : 'Video preview is unavailable.'
}

export function selectSource(input: SelectSourceInput): PlaybackSource {
  const { choice, embed, hlsUrl, remuxUrl, directSource, noDirect, base } = input
  if (!sourceIsPlayable(input)) {
    return { kind: 'proxy', currentUrl: base, pinned: false, blocked: true, showDrive: false }
  }
  if (choice === 'drive' && hasText(embed)) return { kind: 'proxy', currentUrl: base, pinned: false, blocked: false, showDrive: true }
  if (choice !== 'original') {
    if (hasText(hlsUrl)) return { kind: 'hls', currentUrl: hlsUrl, pinned: true, blocked: false, showDrive: false }
    if (hasText(remuxUrl)) return { kind: 'direct', currentUrl: remuxUrl, pinned: true, blocked: false, showDrive: false }
  }
  if (!noDirect && hasText(directSource)) return { kind: 'direct', currentUrl: directSource, pinned: false, blocked: false, showDrive: false }
  return { kind: 'proxy', currentUrl: base, pinned: false, blocked: false, showDrive: false }
}

export function shouldDisableDirectAfterRenew(options: { liveDirect?: string; directOrigin: string; fresh: string }): boolean {
  if (!hasText(options.liveDirect)) return true
  return resolveVideoAsset({ asset: options.liveDirect, originalSrc: options.directOrigin, currentSrc: options.fresh }) === options.liveDirect
}

export function googlePreviewUrl(url?: string): string | undefined {
  if (!hasText(url)) return undefined
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'drive.google.com' || parsed.port !== '' ||
        parsed.username !== '' || parsed.password !== '' ||
        !/^\/file\/d\/[a-zA-Z0-9_-]+\/preview\/?$/.test(parsed.pathname)) return undefined
    return `${parsed.origin}${parsed.pathname}`
  } catch { return undefined }
}
