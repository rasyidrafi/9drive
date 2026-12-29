import type { ReactNode, RefObject } from 'react'
import type { PreviewAssets } from '@/lib/video-index'
import type Hls from 'hls.js'
import type { ThumbnailActionHandler } from './video-thumbnail'

export type Preference = 'auto' | 'bandwidth' | 'original' | 'drive'
export type SourceChoice = 'auto' | 'player' | 'original' | 'drive'
export type SourceKind = 'hls' | 'direct' | 'proxy'
export type Settings = { preference: Preference; volume: number; muted: boolean; rate: number }
export type Quality = { height: number; width: number; bitrate: number | null }
export type Snapshot = { time: number; playing: boolean; quality?: Quality }
export type EngineProps = Omit<PreviewAssets, 'posterGrant'> & {
  navigation: ReactNode; tools: ReactNode; subtitleTools: ReactNode
  loop: boolean
  captions?: string
  url: string; kind: SourceKind; poster?: string; title: string; storyboard?: string; downloadUrl?: string; saveBandwidth: boolean
  settings: Settings; hlsRef: RefObject<Hls | null>; nativeRef: RefObject<HTMLVideoElement | null>
  onReady: () => void; onProgress: () => void; onPause: () => void; onEnded: () => void; onSettings: () => void
  onError: (code?: number) => void; onQualities: () => void
  captureRef?: RefObject<(() => boolean) | null>
  onThumbnailAction?: ThumbnailActionHandler
  onDownloadOriginal?: () => void
}
export type VideoPlayerProps = PreviewAssets & {
  initialPoster?: string
  src: string
  downloadUrl?: string | null
  hls?: string
  poster?: string
  title: string
  resumeKey?: string
  driveUrl?: string
  onRefresh?: () => Promise<string>
  onNext?: () => void
  onPrevious?: () => void
  storyboard?: string
  accountId?: string
  directUrl?: string
  captureRef?: RefObject<(() => boolean) | null>
  onThumbnailAction?: ThumbnailActionHandler
  onDownloadOriginal?: () => void
}

const defaults: Settings = { preference: 'auto', volume: 1, muted: false, rate: 1 }
const preferences: Preference[] = ['auto', 'bandwidth', 'original', 'drive']
const storagePrefix = '9drive:video:v1:'
const playbackRateMin = 0.25
const playbackRateMax = 4
const resumeMinSeconds = 5
const resumeEndRatio = 0.95
const resumeEndMarginSeconds = 10
const bandwidthCapHeight = 480

export const recoveryPositionToleranceSeconds = 5
export const progressSaveIntervalMs = 5_000
export const capabilityRefreshDelayMs = 540_000
export const manifestPingIntervalMs = 240_000
export const manifestPingTimeoutMs = 10_000
export const maxCaptionBytes = 2_097_152
export const hlsNetworkError = 2
export const hlsFatalError = 3
export const hlsNativeError = 4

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

function parsePreference(value: unknown): Preference {
  return preferences.find(preference => preference === value) ?? 'auto'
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
      preference: parsePreference(value.preference),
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

export function bandwidthCapIndex(levels: readonly { height?: number }[]): number {
  const known = levels.map((level, index) => ({ height: level.height ?? 0, index })).filter(level => level.height > 0)
  if (!known.length) return -1
  const withinCap = known.filter(level => level.height <= bandwidthCapHeight)
  if (withinCap.length) return withinCap[withinCap.length - 1].index
  return known.reduce((lowest, level) => level.height < lowest.height ? level : lowest).index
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
  effective: Preference | SourceChoice
  embed?: string
  hlsUrl?: string
  directSource?: string
  noDirect: boolean
  base: string
}

type DirectActiveInput = Pick<SelectSourceInput, 'effective' | 'directSource' | 'noDirect'> & {
  useHls: boolean
  showDrive: boolean
}

function isDirectActive({ effective, directSource, noDirect, useHls, showDrive }: DirectActiveInput): boolean {
  if (useHls || showDrive || noDirect || !hasText(directSource)) return false
  return effective !== 'player' && effective !== 'original'
}

function sourceKindOf(useHls: boolean, useDirect: boolean): SourceKind {
  if (useHls) return 'hls'
  return useDirect ? 'direct' : 'proxy'
}

function sourceUrlOf(kind: SourceKind, options: Pick<SelectSourceInput, 'hlsUrl' | 'directSource' | 'base'>): string {
  if (kind === 'hls') return options.hlsUrl ?? options.base
  if (kind === 'direct') return options.directSource ?? options.base
  return options.base
}

export function selectSource(options: SelectSourceInput) {
  const showDrive = options.effective === 'drive' && hasText(options.embed)
  const preferS3 = options.effective === 'auto' && !options.noDirect && options.directSource?.startsWith('https://')
  const useHls = !preferS3 && hasText(options.hlsUrl) && options.effective !== 'original' && !showDrive
  const useDirect = isDirectActive({ effective: options.effective, directSource: options.directSource, noDirect: options.noDirect, useHls, showDrive })
  const kind = sourceKindOf(useHls, useDirect)
  const currentUrl = sourceUrlOf(kind, options)
  const pinned = kind === 'hls' || (kind === 'direct' && currentUrl.endsWith('/preview.mp4'))
  return { showDrive, useHls, kind, currentUrl, pinned }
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
