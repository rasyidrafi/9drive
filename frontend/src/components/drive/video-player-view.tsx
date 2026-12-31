import { Select } from '@/components/ui/select'
import {
  Component, Suspense, lazy, useEffect, useRef, useState,
  type ChangeEvent, type ComponentPropsWithRef, type ErrorInfo, type KeyboardEvent, type ReactNode, type RefObject,
} from 'react'
import { Skeleton } from '../ui/skeleton'
import { thumbnailActionLabels, useThumbnailActions } from './video-thumbnail'
import { useHlsPlayback } from './video-player-hls'
import { useStoryboard } from './video-storyboard'
import { LoopButton, useVideoFrameControls } from './video-player-frame-controls'
import type { VideoPlayerSession } from './video-player-lifecycle'
import {
  hasText, type EngineProps, type Preference, type Quality, type Settings, type SourceChoice, type VideoPlayerProps,
} from './video-player-utils'

const MediaControls = lazy(() => import('./MediaControls'))

function levelKey(level: Quality): string {
  return `${level.width}x${level.height}:${level.bitrate ?? 'unknown'}`
}

type QualitySelectProps = {
  levels: Quality[]
  quality: number
  hlsRef: EngineProps['hlsRef']
  onQuality: (value: number) => void
}

function QualitySelect({ levels, quality, hlsRef, onQuality }: QualitySelectProps) {
  return <label>Quality <Select variant="bare" width="fit" aria-label="Video quality" value={quality} onChange={event => {
    const index = Number(event.currentTarget.value)
    if (hlsRef.current) hlsRef.current.nextLevel = index
    onQuality(index)
  }}>
    <option value={-1}>Auto</option>
    {levels.map((level, index) => <option key={levelKey(level)} value={index}>{level.height}p</option>)}
  </Select></label>
}

export function Playback(props: EngineProps & { fallback?: boolean; handledSeek: RefObject<number | null> }) {
  const { nativeRef, hlsRef, url, kind, saveBandwidth, fallback, handledSeek } = props
  const storyboard = useStoryboard(props.storyboard, { playback: props.playback, spriteGrant: props.spriteGrant })
  const frames = useVideoFrameControls({ nativeRef, source: `${kind}:${url}`, handled: handledSeek })
  const thumbnailAction = useThumbnailActions(nativeRef, {
    onAction: props.onThumbnailAction, sourceKey: `${kind}:${url}`, captureRef: props.captureRef,
  })
  const { levels, quality, setQuality } = useHlsPlayback({
    nativeRef, hlsRef, url, kind, saveBandwidth, playback: props.playback, onError: props.onError, onQualities: props.onQualities,
  })
  const { volume, muted, rate } = props.settings
  useEffect(() => {
    const video = nativeRef.current
    if (!video) return
    video.volume = volume
    video.muted = muted
    video.playbackRate = rate
    video.defaultPlaybackRate = rate
  }, [nativeRef, volume, muted, rate])
  const tracks = <>
    {hasText(props.captions) && <track key={props.captions} src={props.captions} kind="captions" label="Local subtitles" srcLang="und" default />}
    {hasText(storyboard) && <track key={storyboard} src={storyboard} kind="metadata" label="thumbnails" default />}
  </>
  const video: ComponentPropsWithRef<'video'> = {
    ref: nativeRef, loop: props.loop, className: 'folio-video-native', src: kind === 'hls' ? undefined : url,
    poster: props.poster, 'aria-label': props.title, controls: fallback, playsInline: true, preload: 'metadata',
    crossOrigin: hasText(props.storyboard) ? 'anonymous' : undefined,
    onLoadedMetadata: props.onReady, onCanPlay: props.onReady, onTimeUpdate: props.onProgress, onPause: props.onPause,
    onEnded: props.onEnded, onVolumeChange: props.onSettings, onRateChange: props.onSettings,
    onError: event => props.onError(event.currentTarget.error?.code),
  }
  if (fallback) return <div className="folio-video-fallback">
    <div className="folio-video-native-surface"><video {...video}>
      {hasText(props.captions) && <track key={props.captions} src={props.captions} kind="captions" label="Local subtitles" srcLang="und" default />}
      {hasText(storyboard) && <track key={storyboard} src={storyboard} kind="metadata" label="thumbnails" default />}
    </video>{frames.overlay}</div>
    {frames.timeline}
    <div className="folio-video-tools">{props.navigation}{props.subtitleTools}{props.tools}
      {thumbnailAction && thumbnailActionLabels.map(([action, label]) =>
        <button type="button" key={action} onClick={() => thumbnailAction(action)}>{label}</button>)}
    </div>
  </div>
  return <MediaControls downloadUrl={props.downloadUrl} onDownloadOriginal={props.onDownloadOriginal} title={props.title} video={{ ...video, children: tracks }}
    subtitleTools={props.subtitleTools} nativeRef={nativeRef} rate={props.settings.rate} onThumbnailAction={thumbnailAction}
    overlay={frames.overlay} timeline={frames.timeline}>
    {levels.length > 0 && <QualitySelect levels={levels} quality={quality} hlsRef={hlsRef} onQuality={setQuality} />}
    {props.tools}
  </MediaControls>
}

class PlayerBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidCatch(_error: Error, _info: ErrorInfo) { /* WHY: Never log capability URLs. */ }
  render() { return this.state.failed ? this.props.fallback : this.props.children }
}

function SubtitleTools({ captions, captionError, captionInput, selectCaption }: {
  captions?: string
  captionError: boolean
  captionInput: RefObject<HTMLInputElement | null>
  selectCaption: (event: ChangeEvent<HTMLInputElement>) => void
}) {
  return <>
    <input hidden ref={captionInput} type="file" accept=".vtt,text/vtt" aria-label="Local WebVTT file" onChange={selectCaption} />
    <button type="button" onClick={() => captionInput.current?.click()}>{hasText(captions) ? 'Replace subtitles' : 'Add subtitles'}</button>
    {captionError && <span role="alert">Choose a .vtt file up to 2 MiB.</span>}
  </>
}

function NavigationTools({ onPrevious, onNext }: Pick<VideoPlayerProps, 'onPrevious' | 'onNext'>) {
  return <>
    {onPrevious !== undefined && <button type="button" onClick={onPrevious}>Previous</button>}
    {onNext !== undefined && <button type="button" onClick={onNext}>Next</button>}
  </>
}

type SourceSelectInput = {
  hls?: string
  embed?: string
  directUrl?: string
  choice: SourceChoice
  onChoose: (choice: SourceChoice) => void
}

function SourceSelect({ hls, embed, directUrl, choice, onChoose }: SourceSelectInput) {
  if (!hasText(hls) && !hasText(embed) && !hasText(directUrl)) return null
  return <label>Source <Select variant="bare" width="fit" value={choice} onChange={event => onChoose(event.currentTarget.value as SourceChoice)}>
    <option value="auto">Auto</option><option value="player">9Drive player</option>
    {(hasText(hls) || hasText(directUrl)) && <option value="original">Original</option>}
    {hasText(embed) && <option value="drive">Google Drive player</option>}
  </Select></label>
}

function preferenceValue(settings: Settings, availability: { hasHls: boolean; hasEmbed: boolean }): Preference {
  if (settings.preference === 'drive' && !availability.hasEmbed) return 'auto'
  if (settings.preference === 'bandwidth' && !availability.hasHls) return 'auto'
  return settings.preference
}

type PreferenceSelectInput = {
  accountId?: string
  settings: Settings
  hls?: string
  embed?: string
  onChange: (preference: Preference) => void
}

function PreferenceSelect({ accountId, settings, hls, embed, onChange }: PreferenceSelectInput) {
  if (!hasText(accountId)) return null
  const hasHls = hasText(hls)
  const hasEmbed = hasText(embed)
  return <label>Preference <Select variant="bare" width="fit" value={preferenceValue(settings, { hasHls, hasEmbed })} onChange={event => onChange(event.currentTarget.value as Preference)}>
    <option value="auto">Auto</option>{hasHls && <option value="bandwidth">Save bandwidth</option>}<option value="original">Original quality</option>
    {hasEmbed && <option value="drive">Google Drive player</option>}
  </Select></label>
}

function VideoTools({ session, loop, onToggleLoop }: { session: VideoPlayerSession; loop: boolean; onToggleLoop: () => void }) {
  const { props, settings, selection, assets, sources, settingsActions, sourceActions } = session
  const embed = sources.embed
  return <>
    {!sources.showDrive && <LoopButton loop={loop} onToggle={onToggleLoop} />}
    {hasText(embed) && <a href={embed.replace(/\/preview$/, '/view')} target="_blank" rel="noopener noreferrer">Open in Drive</a>}
    <SourceSelect hls={assets.resolvedHls} embed={embed} directUrl={props.directUrl} choice={selection.choice} onChoose={sourceActions.choose} />
    <PreferenceSelect accountId={props.accountId} settings={settings.settings} hls={assets.resolvedHls} embed={embed} onChange={settingsActions.updatePreference} />
  </>
}

function DrivePanel({ embed, title, onPlayer }: { embed: string; title: string; onPlayer: () => void }) {
  // WHY: Cross-origin Drive previews need their Google session, not popups or top-level navigation.
  return <div className="folio-video-drive">
    <iframe src={embed} title={`Google Drive player: ${title}`} sandbox="allow-scripts allow-same-origin" allow="autoplay; fullscreen; picture-in-picture" allowFullScreen referrerPolicy="no-referrer" />
    <p>Google Drive uses your browser’s Google account. Playback may be unavailable if it lacks access.</p>
    <button type="button" onClick={onPlayer}>Play with 9Drive</button>
  </div>
}

function LoadingFallback({ poster }: { poster?: string }) {
  return <div className="folio-video-loading">
    {hasText(poster) ? <>
      <img src={poster} alt="" referrerPolicy="no-referrer" />
      <span className="sr-only" role="status">Loading video player…</span>
    </> : <Skeleton variant="preview" label="Loading video player…" />}
  </div>
}

type VideoMessageInput = {
  error: string
  refreshing: boolean
  processing: boolean
  embed?: string
  base?: string
  title: string
  onRetry: () => void
  onDrive: () => void
  onDownloadOriginal?: () => void
}

function VideoMessage({ error, refreshing, processing, embed, base, title, onRetry, onDrive, onDownloadOriginal }: VideoMessageInput) {
  const hasError = hasText(error)
  if (!hasError && !refreshing) return null
  return <div className="folio-video-message" role={hasError ? 'alert' : 'status'}>
    <p>{processing ? 'Preparing a compatible video…' : hasError ? error : 'Renewing video access…'}</p>
    {hasError && <><button type="button" onClick={onRetry} disabled={refreshing}>Retry</button>
      {hasText(embed) && <button type="button" onClick={onDrive}>Google Drive player</button>}
      {onDownloadOriginal ? <button type="button" onClick={onDownloadOriginal}>Download original</button> : hasText(base) && <a href={base} download={title} referrerPolicy="no-referrer">Download original</a>}</>}
  </div>
}

function handlePlayerKeys(event: KeyboardEvent<HTMLElement>) {
  const target = event.target as Element
  if (event.key === 'Escape' && target.closest('.media-context-menu-popup')) {
    const doc = target.ownerDocument
    const KeyboardEventConstructor = doc.defaultView?.KeyboardEvent
    if (KeyboardEventConstructor) {
      const escape = new KeyboardEventConstructor('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      doc.dispatchEvent(escape)
      if (escape.defaultPrevented) event.preventDefault()
    }
  }
  event.stopPropagation()
}

export function PlayerSessionView({ session }: { session: VideoPlayerSession }) {
  const { props, settings, captions, refs, progress, events, selection, sources, renewal, failures, sourceActions, settingsActions, processing } = session
  const [loop, setLoop] = useState(false)
  const handledSeek = useRef<number | null>(null)
  const toggleLoop = () => setLoop(value => !value)
  const navigation = <NavigationTools onPrevious={props.onPrevious} onNext={props.onNext} />
  const tools = <VideoTools session={session} loop={loop} onToggleLoop={toggleLoop} />
  const subtitleTools = <SubtitleTools captions={captions.captions} captionError={captions.captionError}
    captionInput={captions.captionInput} selectCaption={captions.selectCaption} />
  const downloadUrl = props.downloadUrl === null ? undefined : props.downloadUrl ?? selection.base
  const engine: EngineProps = {
    navigation, tools, subtitleTools, loop, onThumbnailAction: props.onThumbnailAction, onDownloadOriginal: props.onDownloadOriginal, captureRef: props.captureRef,
    url: sources.currentUrl, kind: sources.kind, captions: captions.captions, poster: sources.posterUrl, title: props.title,
    playback: props.playback, spriteGrant: props.spriteGrant,
    storyboard: sources.storyboardUrl, downloadUrl, saveBandwidth: sources.effective === 'bandwidth',
    settings: settings.settings, hlsRef: refs.hlsEngine, nativeRef: refs.native, onReady: events.ready, onProgress: events.onProgress,
    onPause: events.paused, onEnded: () => { if (progress.revision === refs.revisionRef.current) progress.saveProgress(true) },
    onSettings: settingsActions.updateSettings, onError: code => void failures.failed(code, sources.kind), onQualities: events.restoreQuality,
  }
  return <section className="folio-video" aria-label={`Video player: ${props.title}`} onKeyDown={handlePlayerKeys}>
    <div className="folio-video-screen">
      {sources.showDrive && hasText(sources.embed)
        ? <DrivePanel embed={sources.embed} title={props.title} onPlayer={() => sourceActions.choose('player')} />
        : <PlayerBoundary key={progress.revision} fallback={<Playback {...engine} handledSeek={handledSeek} fallback />}>
          <Suspense fallback={<LoadingFallback poster={sources.posterUrl} />}>
            <Playback key={progress.revision} {...engine} handledSeek={handledSeek} />
          </Suspense>
        </PlayerBoundary>}
      <VideoMessage error={progress.error} refreshing={renewal.refreshing} processing={processing} embed={sources.embed}
        base={downloadUrl} title={props.title} onDownloadOriginal={props.onDownloadOriginal} onRetry={() => void failures.retry()} onDrive={() => sourceActions.choose('drive')} />
    </div>
    {sources.showDrive && <div className="folio-video-tools">{navigation}{tools}</div>}
  </section>
}
