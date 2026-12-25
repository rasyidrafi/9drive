import { Component, Suspense, lazy, useCallback, useEffect, useEffectEvent, useRef, useState, type ComponentPropsWithRef, type ErrorInfo, type ReactNode } from 'react'
import { mediaManifestUrl, pollMediaManifest } from '../../lib/media-manifest'
import type Hls from 'hls.js'
import { Check } from 'lucide-react'
import { Skeleton } from '../ui/skeleton'
import { thumbnailActionLabels, useThumbnailActions, type ThumbnailActionHandler } from './video-thumbnail'
import './video-player.css'

export type VideoPlayerProps = {
  src: string
  hls?: string
  poster?: string
  title: string
  /** Opaque file ID + source version. History is stored only when accountId is also supplied. */
  resumeKey?: string
  driveUrl?: string
  onRefresh?: () => Promise<string>
  onNext?: () => void
  onPrevious?: () => void
  /** URL (or path relative to src) of a WebVTT storyboard. */
  storyboard?: string
  accountId?: string
  directUrl?: string
  /** A picked frame includes its timestamp and, when canvas access succeeds, a data URL preview. */
  captureRef?: React.RefObject<(() => boolean) | null>
  onThumbnailAction?: ThumbnailActionHandler
}

type Preference = 'auto' | 'bandwidth' | 'original' | 'drive'
type SourceChoice = 'auto' | 'player' | 'original' | 'drive'
type SourceKind = 'hls' | 'direct' | 'proxy'
type Settings = { preference: Preference; volume: number; muted: boolean; rate: number }
type Quality = { height: number; width: number; bitrate: number | null }
type Snapshot = { time: number; playing: boolean; quality?: Quality }
type EngineProps = {
  navigation: ReactNode; tools: ReactNode; subtitleTools: ReactNode
  loop: boolean
  captions?: string
  url: string; kind: SourceKind; poster?: string; title: string; storyboard?: string; downloadUrl: string; saveBandwidth: boolean
  settings: Settings; hlsRef: React.RefObject<Hls | null>; nativeRef: React.RefObject<HTMLVideoElement | null>
  onReady: () => void; onProgress: () => void; onPause: () => void; onEnded: () => void; onSettings: () => void
  onError: (code?: number) => void; onQualities: () => void
  captureRef?: React.RefObject<(() => boolean) | null>
  onThumbnailAction?: ThumbnailActionHandler
}

const defaults: Settings = { preference: 'auto', volume: 1, muted: false, rate: 1 }
const preferences: Preference[] = ['auto', 'bandwidth', 'original', 'drive']
const storagePrefix = '9drive:video:v1:'

function readStorage(key: string): string | null {
  try { return localStorage.getItem(key) } catch { return null }
}
function writeStorage(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
  } catch { /* Storage may be disabled or full. Playback must still work. */ }
}
function settingsKey(accountId: string) { return `${storagePrefix}settings:${encodeURIComponent(accountId)}` }
function positionKey(accountId: string, resumeKey: string) {
  return `${storagePrefix}position:${encodeURIComponent(accountId)}:${encodeURIComponent(resumeKey)}`
}

export function readVideoSettings(accountId?: string): Settings {
  if (!accountId) return { ...defaults }
  try {
    const value = JSON.parse(readStorage(settingsKey(accountId)) ?? '{}') as Partial<Settings>
    return {
      preference: preferences.includes(value.preference as Preference) ? value.preference! : 'auto',
      volume: typeof value.volume === 'number' && Number.isFinite(value.volume) ? Math.min(1, Math.max(0, value.volume)) : 1,
      muted: typeof value.muted === 'boolean' ? value.muted : false,
      rate: typeof value.rate === 'number' && Number.isFinite(value.rate) && value.rate >= .25 && value.rate <= 4 ? value.rate : 1,
    }
  } catch { return { ...defaults } }
}

export function resumePosition(time: number, duration: number): number {
  if (!Number.isFinite(time) || !Number.isFinite(duration) || duration <= 0 || time < 5 || time >= duration * .95 || duration - time <= 10) return 0
  return time
}

/** HLS.js orders levels by bandwidth. Cap automatic selection at 480p when possible. */
export function bandwidthCapIndex(levels: readonly { height?: number }[]): number {
  const known = levels.map((level, index) => ({ height: level.height ?? 0, index })).filter(level => level.height > 0)
  if (!known.length) return -1
  const withinCap = known.filter(level => level.height <= 480)
  if (withinCap.length) return withinCap[withinCap.length - 1].index
  return known.reduce((lowest, level) => level.height < lowest.height ? level : lowest).index
}

/** Asset URLs returned by the media API may be absolute, root-relative, or relative to the capability URL. */
export function resolveVideoAsset(asset: string | undefined, originalSrc: string, currentSrc: string): string | undefined {
  if (!asset) return undefined
  if (asset === originalSrc || (asset.startsWith(originalSrc) && ['/','?','#'].includes(asset.charAt(originalSrc.length)))) {
    return currentSrc + asset.slice(originalSrc.length)
  }
  if (!/^(?:[a-z][a-z\d+.-]*:|\/\/|\/)/i.test(asset)) {
    if (asset.startsWith('?') || asset.startsWith('#')) return currentSrc + asset
    return `${currentSrc.replace(/\/$/, '')}/${asset.replace(/^\.\//, '')}`
  }
  // Compare normalized URLs too: the API can return an absolute URL for a relative src.
  try {
    const base = typeof window === 'undefined' ? 'http://localhost' : window.location.href
    const original = new URL(originalSrc, base).href
    const absolute = new URL(asset, base).href
    if (absolute === original || (absolute.startsWith(original) && ['/','?','#'].includes(absolute.charAt(original.length)))) {
      return currentSrc + absolute.slice(original.length)
    }
  } catch { /* Leave an unrelated asset untouched. */ }
  return asset
}

export function googlePreviewUrl(url?: string): string | undefined {
  if (!url) return undefined
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'drive.google.com' || parsed.port || parsed.username || parsed.password ||
        !/^\/file\/d\/[a-zA-Z0-9_-]+\/preview\/?$/.test(parsed.pathname)) return undefined
    return `${parsed.origin}${parsed.pathname}`
  } catch { return undefined }
}

// A parent may renew src without replacing every manifest URL at the same time.
// Remember which capability each individual asset was originally resolved against.
function useAssetOrigin(asset: string | undefined, src: string) {
  const origin = useRef({ asset, src })
  if (origin.current.asset !== asset) origin.current = { asset, src }
  return origin.current.src
}

const MediaControls = lazy(() => import('./MediaControls'))

function Playback(props: EngineProps & { fallback?: boolean }) {
  const { nativeRef, hlsRef, url, kind, saveBandwidth, fallback } = props
  const thumbnailAction = useThumbnailActions(nativeRef, props.onThumbnailAction, `${kind}:${url}`, props.captureRef)
  const [levels, setLevels] = useState<Quality[]>([])
  const [quality, setQuality] = useState(-1)
  const fail = useEffectEvent((code: number) => props.onError(code))
  const restore = useEffectEvent(() => props.onQualities())
  useEffect(() => {
    const video = nativeRef.current
    if (!video) return
    video.volume = props.settings.volume
    video.muted = props.settings.muted
    video.playbackRate = props.settings.rate
    video.defaultPlaybackRate = props.settings.rate
  }, [nativeRef])

  useEffect(() => {
    const video = nativeRef.current
    if (!video || kind !== 'hls') return
    if (video.canPlayType('application/vnd.apple.mpegurl') && (!window.MediaSource || /Apple/.test(navigator.vendor))) {
      video.src = url
      return
    }
    let disposed = false
    let engine: Hls | undefined
    void import('hls.js').then(({ default: Hls }) => {
      if (disposed) return
      if (!Hls.isSupported()) {
        if (video.canPlayType('application/vnd.apple.mpegurl')) video.src = url
        else fail(4)
        return
      }
      engine = new Hls({ enableWorker: true })
      hlsRef.current = engine
      engine.on(Hls.Events.MANIFEST_PARSED, () => {
        if (!engine || disposed) return
        if (saveBandwidth) engine.autoLevelCapping = bandwidthCapIndex(engine.levels)
        setLevels(engine.levels.map(({ width, height, bitrate }) => ({ width, height, bitrate })))
        restore()
        setQuality(engine.manualLevel)
      })
      engine.on(Hls.Events.LEVEL_SWITCHED, () => {
        if (!disposed) video.dispatchEvent(new Event('quality-change'))
      })
      engine.on(Hls.Events.ERROR, (_, data) => {
        if (!disposed && data.fatal) fail(data.type === Hls.ErrorTypes.NETWORK_ERROR ? 2 : 3)
      })
      engine.loadSource(url)
      engine.attachMedia(video)
    }).catch(() => { if (!disposed) fail(4) })
    return () => {
      disposed = true
      if (hlsRef.current === engine) hlsRef.current = null
      engine?.destroy()
    }
  }, [url, kind, nativeRef, hlsRef, saveBandwidth])

  const video: ComponentPropsWithRef<'video'> = {
    ref: nativeRef, loop: props.loop, className: 'folio-video-native', src: kind === 'hls' ? undefined : url,
    poster: props.poster, 'aria-label': props.title, controls: fallback, playsInline: true, preload: 'metadata',
    crossOrigin: props.storyboard ? 'anonymous' : undefined,
    onLoadedMetadata: props.onReady, onCanPlay: props.onReady, onTimeUpdate: props.onProgress, onPause: props.onPause,
    onEnded: props.onEnded, onVolumeChange: props.onSettings, onRateChange: props.onSettings,
    onError: event => props.onError(event.currentTarget.error?.code),
    children: <>
      {props.captions && <track key={props.captions} src={props.captions} kind="subtitles" label="Local subtitles" srcLang="und" default />}
      {props.storyboard && <track key={props.storyboard} src={props.storyboard} kind="metadata" label="thumbnails" default />}
    </>,
  }
  if (fallback) return <div className="folio-video-fallback">
    <video {...video} />
    <div className="folio-video-tools">{props.navigation}{props.subtitleTools}{props.tools}
      {thumbnailAction && thumbnailActionLabels.map(([action, label]) =>
        <button type="button" key={action} onClick={() => thumbnailAction(action)}>{label}</button>)}
    </div>
  </div>
  return <MediaControls downloadUrl={props.downloadUrl} title={props.title} video={video}
    subtitleTools={props.subtitleTools} nativeRef={nativeRef} rate={props.settings.rate} onThumbnailAction={thumbnailAction}>
    {levels.length > 0 && <label>Quality <select aria-label="Video quality" value={quality} onChange={event => {
      const index = Number(event.currentTarget.value)
      if (hlsRef.current) hlsRef.current.nextLevel = index
      setQuality(index)
    }}>
      <option value={-1}>Auto</option>
      {levels.map((level, index) => <option key={index} value={index}>{level.height}p</option>)}
    </select></label>}
    {props.tools}
  </MediaControls>
}

class PlayerBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidCatch(_error: Error, _info: ErrorInfo) { /* Never log capability URLs. */ }
  render() { return this.state.failed ? this.props.fallback : this.props.children }
}

/** Remount on a file/user identity change, but not when a private capability is refreshed. */
export default function VideoPlayer(props: VideoPlayerProps) {
  const identity = JSON.stringify([props.accountId ?? '', props.resumeKey ?? props.src])
  return <PlayerSession key={identity} {...props} />
}

function PlayerSession({ src, hls, poster, title, resumeKey, accountId, directUrl, driveUrl, onRefresh, onNext, onPrevious, storyboard, onThumbnailAction, captureRef }: VideoPlayerProps) {
  const [settings, setSettings] = useState(() => readVideoSettings(accountId))
  const [prepared, setPrepared] = useState<string>()
  const [processing, setProcessing] = useState(false)
  const [loop, setLoop] = useState(false)
  const [captions, setCaptions] = useState<string>()
  const [captionError, setCaptionError] = useState(false)
  const captionInput = useRef<HTMLInputElement>(null)
  useEffect(() => () => { if (captions) URL.revokeObjectURL(captions) }, [captions])
  hls = hls ?? prepared
  const [base, setBase] = useState(src)
  const [liveDirect, setLiveDirect] = useState(directUrl)
  const [choice, setChoice] = useState<SourceChoice>('auto')
  const [noHls, setNoHls] = useState(false)
  const [noDirect, setNoDirect] = useState(false)
  const [revision, setRevision] = useState(0)
  const [error, setError] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const hlsEngine = useRef<Hls>(null)
  const native = useRef<HTMLVideoElement>(null)
  const revisionRef = useRef(0)
  const mounted = useRef(true)
  const refreshInFlight = useRef(false)
  const recoveryAttempted = useRef(false)
  const lastWrite = useRef(0)
  const recoveryPosition = useRef(0)
  const lastProgress = useRef<{ time: number; duration: number } | null>(null)
  const pending = useRef<Snapshot | null>(null)
  const pendingQuality = useRef<Quality | undefined>(undefined)
  const originalProp = useRef(src)
  const oldDirect = useRef(directUrl)
  const saved = useRef(false)
  const hlsOrigin = useAssetOrigin(hls, prepared ? base : src)
  const directOrigin = useAssetOrigin(liveDirect, src)
  const posterOrigin = useAssetOrigin(poster, src)
  const storyboardOrigin = useAssetOrigin(storyboard, src)
  const embed = googlePreviewUrl(driveUrl)
  const hlsUrl = !noHls ? resolveVideoAsset(hls, hlsOrigin, base) : undefined
  const directSource = resolveVideoAsset(liveDirect, directOrigin, base)
  const storyboardUrl = resolveVideoAsset(storyboard, storyboardOrigin, base)
  const effective = choice === 'auto' ? settings.preference : choice
  const showDrive = (effective === 'drive' && !!embed)
  const useHls = !!hlsUrl && effective !== 'original' && !showDrive
  const useDirect = !useHls && !showDrive && !!directSource && !noDirect && effective !== 'player' && effective !== 'original'
  const kind: SourceKind = useHls ? 'hls' : useDirect ? 'direct' : 'proxy'
  const currentUrl = kind === 'hls' ? hlsUrl! : kind === 'direct' ? directSource! : base

  if (!saved.current) {
    saved.current = true
    if (accountId && resumeKey) {
      const time = Number(readStorage(positionKey(accountId, resumeKey)))
      if (Number.isFinite(time) && time >= 5) pending.current = { time, playing: false }
    }
  }

  const snapshot = useCallback((): Snapshot | null => {
    const element = native.current
    if (!element || !Number.isFinite(element.currentTime)) return null
    const engine = hlsEngine.current
    const selected = engine?.levels[engine.manualLevel]
    return {
      time: element.currentTime, playing: !element.paused,
      quality: selected ? { width: selected.width, height: selected.height, bitrate: selected.bitrate } : undefined,
    }
  }, [])
  const saveProgress = useCallback((ended = false) => {
    if (!accountId || !resumeKey || pending.current) return
    const element = native.current
    const current = element ? { time: element.currentTime, duration: element.duration } : lastProgress.current
    if (!current) return
    const time = ended ? 0 : resumePosition(current.time, current.duration)
    writeStorage(positionKey(accountId, resumeKey), time ? String(time) : null)
  }, [accountId, resumeKey])
  const advance = useCallback((preserve = true) => {
    if (preserve) pending.current = pending.current ?? snapshot()
    pendingQuality.current = pending.current?.quality
    // Ignore errors and pause events from the player being replaced.
    revisionRef.current += 1
    setRevision(revisionRef.current)
    setError('')
  }, [snapshot])

  useEffect(() => {
    mounted.current = true
    const pagehide = () => saveProgress()
    window.addEventListener('pagehide', pagehide)
    return () => { saveProgress(); mounted.current = false; window.removeEventListener('pagehide', pagehide) }
  }, [saveProgress])

  // When the parent supplies a new capability for the same file, retain the current playback.
  useEffect(() => {
    if (originalProp.current === src) return
    originalProp.current = src
    advance()
    setBase(src)
    setNoDirect(false)
    recoveryAttempted.current = false
  }, [src, advance])
  useEffect(() => {
    if (oldDirect.current === directUrl) return
    oldDirect.current = directUrl
    if (kind === 'direct') advance()
    setLiveDirect(directUrl)
    setNoDirect(false)
  }, [directUrl, kind, advance])

  function restoreQuality() {
    const value = pendingQuality.current, instance = hlsEngine.current
    if (!value || !instance) return
    const index = instance.levels.findIndex(item => item.height === value.height && item.width === value.width && item.bitrate === value.bitrate)
    if (index >= 0) {
      pendingQuality.current = undefined
      instance.nextLevel = index
    }
  }
  function ready() {
    if (revision !== revisionRef.current) return
    const element = native.current
    const next = pending.current
    if (element && next) {
      const duration = element.duration
      const time = Number.isFinite(duration) && duration > 0 && next.time >= duration - 1 ? 0 : next.time
      try { element.currentTime = Math.max(0, time) } catch { /* A stream can be temporarily unseekable. */ }
      pending.current = null
      if (next.playing) void element.play().catch(() => undefined) // Autoplay policy: leave the controls usable.
    }
    restoreQuality()
  }
  function progress() {
    if (revision !== revisionRef.current || pending.current) return
    const element = native.current
    if (!element) return
    lastProgress.current = { time: element.currentTime, duration: element.duration }
    // A later expiry may renew again, but an immediate failure cannot cause a refresh loop.
    if (recoveryAttempted.current && Math.abs(element.currentTime - recoveryPosition.current) > 5) recoveryAttempted.current = false
    if (Date.now() - lastWrite.current >= 5000) {
      lastWrite.current = Date.now()
      saveProgress()
    }
  }
  function paused() {
    progress()
    if (revision === revisionRef.current) saveProgress()
  }
  function updateSettings() {
    if (revision !== revisionRef.current) return
    const element = native.current
    if (!element) return
    setSettings(previous => {
      const next = { ...previous, volume: element.volume, muted: element.muted, rate: element.playbackRate }
      if (accountId) writeStorage(settingsKey(accountId), JSON.stringify(next))
      return next
    })
  }
  function updatePreference(preference: Preference) {
    advance()
    if (preference === 'bandwidth') {
      if (pending.current) pending.current.quality = undefined
      pendingQuality.current = undefined
    }
    setChoice('auto')
    setNoHls(false)
    setSettings(previous => {
      const next = { ...previous, preference }
      if (accountId) writeStorage(settingsKey(accountId), JSON.stringify(next))
      return next
    })
  }
  function choose(next: SourceChoice) {
    if (next === choice && !error && !noHls && !noDirect) return
    advance()
    setChoice(next)
    setNoHls(false)
    recoveryAttempted.current = false
  }
  async function renew() {
    if (!onRefresh || refreshInFlight.current) return false
    const generation = revisionRef.current
    recoveryPosition.current = snapshot()?.time ?? 0
    refreshInFlight.current = true
    setRefreshing(true)
    try {
      const fresh = await onRefresh()
      if (!mounted.current || generation !== revisionRef.current) return false
      if (!fresh || typeof fresh !== 'string') throw new Error('Empty preview URL')
      advance()
      setBase(fresh)
      // A remux under the capability URL renews with it. An unrelated presigned URL does not.
      setNoDirect(!liveDirect || resolveVideoAsset(liveDirect, directOrigin, fresh) === liveDirect)
      return true
    } catch {
      if (mounted.current && generation === revisionRef.current) setError('Could not renew access. Check your connection or access, then try again.')
      return false
    } finally {
      refreshInFlight.current = false
      if (mounted.current) setRefreshing(false)
    }
  }
  // Private capabilities live for ten minutes. Schedule once per URL, not
  // per render or timeupdate. Expiry recovery still covers suspended tabs.
  const refreshAccess = useEffectEvent(() => { if (!showDrive && !error) void renew() })
  useEffect(() => {
    if (!onRefresh) return
    const timer = setTimeout(refreshAccess, 9 * 60_000)
    return () => clearTimeout(timer)
  }, [base, onRefresh])

  const pinned = kind === 'hls' || (kind === 'direct' && currentUrl.endsWith('/preview.mp4'))
  useEffect(() => {
    if (!pinned) return
    const controller = new AbortController()
    const timer = setInterval(() => {
      void fetch(mediaManifestUrl(base), {
        method: 'HEAD', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
      }).catch(() => {})
    }, 4 * 60_000)
    return () => { clearInterval(timer); controller.abort() }
  }, [base, pinned])

  // A cold unsupported original can fail before its first rendition exists.
  // Only switch automatically after failure, never while direct playback works.
  useEffect(() => {
    if (!error || showDrive || hls || choice !== 'auto' || effective === 'original') return
    const controller = new AbortController()
    void pollMediaManifest(base, controller.signal, result => {
      if (controller.signal.aborted) return
      if (result.state === 'pending') setProcessing(true)
      if (result.state !== 'ready') return
      if (result.hls) setPrepared(result.hls)
      else if (result.remux && result.remux !== directSource) {
        setLiveDirect(result.remux)
        setNoDirect(false)
      } else return
      advance()
    }, { attempts: 8 }).finally(() => { if (!controller.signal.aborted) setProcessing(false) })
    return () => { controller.abort(); setProcessing(false) }
  }, [base, error, hls, choice, effective, showDrive, directSource, advance])

  async function failed(code: number | undefined, sourceKind: SourceKind) {
    if (revision !== revisionRef.current || refreshInFlight.current) return
    if (sourceKind === 'direct') {
      advance()
      setNoDirect(true) // Presigned delivery is optional; retain the authenticated proxy.
      return
    }
    // A network failure may be an expired capability. Never keep retrying a rejected refresh.
    if (onRefresh && !recoveryAttempted.current && (code === 2 || code === undefined)) {
      recoveryAttempted.current = true
      await renew()
      return
    }
    if (sourceKind === 'hls') {
      advance()
      setNoHls(true)
      setNoDirect(true)
      return
    }
    setError('This video could not be played. Retry, choose another source, or download the original.')
  }
  async function retry() {
    if (refreshing) return
    recoveryAttempted.current = true
    if (onRefresh) { await renew(); return }
    advance()
    setNoHls(false)
  }

  const subtitleTools = <>
    <input hidden ref={captionInput} type="file" accept=".vtt,text/vtt" aria-label="Local WebVTT file" onChange={event => {
      const file = event.currentTarget.files?.[0]
      event.currentTarget.value = ''
      if (!file) return
      const valid = /\.vtt$/i.test(file.name) && file.size > 0 && file.size <= 2 * 1024 ** 2
      setCaptionError(!valid)
      if (valid) setCaptions(URL.createObjectURL(file.slice(0, file.size, 'text/vtt')))
    }} />
    <button type="button" onClick={() => captionInput.current?.click()}>{captions ? 'Replace subtitles' : 'Add subtitles'}</button>
    {captionError && <span role="alert">Choose a .vtt file up to 2 MiB.</span>}
  </>
  const navigation = <>
    {onPrevious && <button type="button" onClick={onPrevious}>Previous</button>}
    {onNext && <button type="button" onClick={onNext}>Next</button>}
  </>
  const tools = <>
    {!showDrive && <button type="button" role="checkbox" aria-checked={loop} className="folio-video-loop"
      onClick={() => setLoop(value => !value)}>
      Loop video <span aria-hidden="true">{loop && <Check size={15} />}</span>
    </button>}
    {embed && <a href={embed.replace(/\/preview$/, '/view')} target="_blank" rel="noopener noreferrer">Open in Drive</a>}
    {(hls || embed || directUrl) && <label>Source <select value={choice} onChange={event => choose(event.currentTarget.value as SourceChoice)}>
      <option value="auto">Auto</option><option value="player">9Drive player</option>
      {(hls || directUrl) && <option value="original">Original</option>}
      {embed && <option value="drive">Google Drive player</option>}
    </select></label>}
    {accountId && <label>Preference <select value={settings.preference === 'drive' && !embed || settings.preference === 'bandwidth' && !hls ? 'auto' : settings.preference} onChange={event => updatePreference(event.currentTarget.value as Preference)}>
      <option value="auto">Auto</option>{hls && <option value="bandwidth">Save bandwidth</option>}<option value="original">Original quality</option>
      {embed && <option value="drive">Google Drive player</option>}
    </select></label>}
  </>
  const engine: EngineProps = {
    navigation, tools, subtitleTools, loop, onThumbnailAction, captureRef,
    url: currentUrl, kind, captions, poster: resolveVideoAsset(poster, posterOrigin, base), title, storyboard: storyboardUrl, downloadUrl: base,
    saveBandwidth: effective === 'bandwidth', settings, hlsRef: hlsEngine, nativeRef: native, onReady: ready, onProgress: progress, onPause: paused,
    onEnded: () => { if (revision === revisionRef.current) saveProgress(true) },
    onSettings: updateSettings, onError: code => void failed(code, kind), onQualities: restoreQuality,
  }
  // If the enhanced code could not load, only attempt HLS in the browser's native engine.
  const nativeEngine = kind === 'hls' && typeof document !== 'undefined' && !document.createElement('video').canPlayType('application/vnd.apple.mpegurl')
    ? { ...engine, url: base, kind: 'proxy' as const, onError: (code?: number) => void failed(code, 'proxy') } : engine

  return <section className="folio-video" aria-label={`Video player: ${title}`} onKeyDown={event => {
    // The viewer isolates player keys, but Video.js dismisses its context menu
    // with a document-level Escape listener. Deliver that one key there first.
    const target = event.target as Element
    if (event.key === 'Escape' && target.closest?.('.media-context-menu-popup')) {
      const doc = target.ownerDocument
      const KeyboardEvent = doc.defaultView?.KeyboardEvent
      if (KeyboardEvent) {
        const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        doc.dispatchEvent(escape)
        if (escape.defaultPrevented) event.preventDefault()
      }
    }
    event.stopPropagation()
  }}>
    <div className="folio-video-screen">
      {showDrive ? <div className="folio-video-drive">
        <iframe src={embed} title={`Google Drive player: ${title}`} allow="autoplay; fullscreen; picture-in-picture" allowFullScreen referrerPolicy="no-referrer" />
        <p>Google Drive uses your browser’s Google account. Playback may be unavailable if it lacks access.</p>
        <button type="button" onClick={() => choose('player')}>Play with 9Drive</button>
      </div> : <PlayerBoundary key={revision} fallback={<Playback {...nativeEngine} fallback />}>
        <Suspense fallback={<div className="folio-video-loading">
          {engine.poster ? <>
            <img src={engine.poster} alt="" referrerPolicy="no-referrer" />
            <span className="sr-only" role="status">Loading video player…</span>
          </> : <Skeleton variant="preview" label="Loading video player…" />}
        </div>}>
          <Playback key={revision} {...engine} />
        </Suspense>
      </PlayerBoundary>}
      {(error || refreshing) && <div className="folio-video-message" role={error ? 'alert' : 'status'}>
        <p>{processing ? 'Preparing a compatible video…' : error || 'Renewing video access…'}</p>
        {error && <><button type="button" onClick={() => void retry()} disabled={refreshing}>Retry</button>
          {embed && <button type="button" onClick={() => choose('drive')}>Google Drive player</button>}
          <a href={base} download={title} referrerPolicy="no-referrer">Download original</a></>}
      </div>}
    </div>
    {showDrive && <div className="folio-video-tools">{navigation}{tools}</div>}
  </section>
}
