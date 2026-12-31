import { Select } from '@/components/ui/select'
import {
  Component, Suspense, lazy, useEffect, useRef, useState,
  type ChangeEvent, type ComponentPropsWithRef, type ErrorInfo, type KeyboardEvent, type ReactNode, type RefObject,
} from 'react'
import { video1080, video720 } from '@/lib/video-quality'
import { Skeleton } from '../ui/skeleton'
import { thumbnailActionLabels, useThumbnailActions } from './video-thumbnail'
import { useHlsPlayback } from './video-player-hls'
import { useStoryboard } from './video-storyboard'
import { LoopButton, useVideoFrameControls } from './video-player-frame-controls'
import type { VideoPlayerSession } from './video-player-lifecycle'
import {
  hasText, type EngineProps, type VideoPlayerProps,
} from './video-player-utils'

const MediaControls = lazy(() => import('./MediaControls'))

export function Playback(props: EngineProps & { fallback?: boolean; handledSeek: RefObject<number | null> }) {
  const { nativeRef, hlsRef, url, kind, tier, fallback, handledSeek } = props
  const storyboard = useStoryboard(props.storyboard, { playback: props.playback, spriteGrant: props.spriteGrant })
  const frames = useVideoFrameControls({ nativeRef, source: `${kind}:${url}`, handled: handledSeek })
  const thumbnailAction = useThumbnailActions(nativeRef, {
    onAction: props.onThumbnailAction, sourceKey: `${kind}:${url}`, captureRef: props.captureRef,
  })
  useHlsPlayback({
    nativeRef, hlsRef, url, kind, tier, playback: props.playback, onError: props.onError, startPosition: props.startPosition,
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

function videoQualities({ props, sources }: VideoPlayerSession) {
  return hasText(sources.hlsUrl) ? props.qualities ?? props.playback?.variants?.map(variant => variant.height) ?? [] : []
}

function topQualityLabel(tiers: number[]): string {
  if (tiers.includes(video1080)) return '1080p'
  return tiers.includes(video720) ? '720p' : 'Preview'
}

function canSelect720(tiers: number[]): boolean {
  return tiers.includes(video1080) && tiers.includes(video720)
}

function isQualityChoice(value: string) {
  return value === 'preview' || value === '720' || value === 'original' || value === 'drive'
}

function QualitySelect({ session }: { session: VideoPlayerSession }) {
  const { selection, sources, sourceActions } = session
  if (sources.blocked || (!hasText(sources.hlsUrl) && !hasText(sources.remuxUrl) && !hasText(sources.embed) && selection.choice === 'preview')) return null
  const tiers = videoQualities(session)
  return <label>Quality <Select variant="bare" width="fit" aria-label="Video quality" value={selection.choice} onChange={event => {
    const choice = event.currentTarget.value
    if (isQualityChoice(choice)) sourceActions.choose(choice)
  }}>
    <option value="preview">{topQualityLabel(tiers)}</option>
    {canSelect720(tiers) && <option value="720">720p</option>}
    <option value="original">Original</option>
    {hasText(sources.embed) && <option value="drive">Google Drive player</option>}
  </Select></label>
}

function VideoTools({ session, loop, onToggleLoop }: { session: VideoPlayerSession; loop: boolean; onToggleLoop: () => void }) {
  const { sources } = session
  const embed = sources.embed
  return <>
    {!sources.showDrive && !sources.blocked && <LoopButton loop={loop} onToggle={onToggleLoop} />}
    <QualitySelect session={session} />
    {!sources.blocked && hasText(embed) && <a href={embed.replace(/\/preview$/, '/view')} target="_blank" rel="noopener noreferrer">Open in Drive</a>}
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

function LoadingFallback({ poster, status }: { poster?: string; status?: string }) {
  const label = status ?? 'Loading video player…'
  return <div className="folio-video-loading">
    {hasText(poster) ? <img src={poster} alt="" referrerPolicy="no-referrer" /> : <Skeleton variant="preview" label={label} />}
    {hasText(status) ? <span className="folio-video-preview-status" role="status">{status}</span>
      : hasText(poster) && <span className="sr-only" role="status">{label}</span>}
  </div>
}

type VideoMessageInput = {
  error: string
  refreshing: boolean
  embed?: string
  base?: string
  title: string
  onRetry: () => void
  onOriginal?: () => void
  on720?: () => void
  onDrive: () => void
  onDownloadOriginal?: () => void
}

function RecoveryOptions({ embed, base, title, onOriginal, on720, onDrive, onDownloadOriginal }: Omit<VideoMessageInput, 'error' | 'refreshing' | 'onRetry'>) {
  return <>
    {on720 !== undefined && <button type="button" onClick={on720}>Try 720p</button>}
    {onOriginal !== undefined && <button type="button" onClick={onOriginal}>Play Original</button>}
    {hasText(embed) && <button type="button" onClick={onDrive}>Google Drive player</button>}
    {onDownloadOriginal ? <button type="button" onClick={onDownloadOriginal}>Download original</button>
      : hasText(base) && <a href={base} download={title} referrerPolicy="no-referrer">Download original</a>}
  </>
}

function VideoMessage({ error, refreshing, onRetry, ...options }: VideoMessageInput) {
  const hasError = hasText(error)
  if (!hasError && !refreshing) return null
  return <div className="folio-video-message" role={hasError ? 'alert' : 'status'}>
    <p>{hasError ? error : 'Renewing video access…'}</p>
    {hasError && <><button type="button" onClick={onRetry} disabled={refreshing}>Retry</button><RecoveryOptions {...options} /></>}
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

function waitingForPreview({ props }: VideoPlayerSession): boolean {
  return props.manifestState === 'loading' || props.manifestState === 'pending'
}

function SessionPlayback({ session, engine, handledSeek }: { session: VideoPlayerSession; engine: EngineProps; handledSeek: RefObject<number | null> }) {
  const { props, sources, sourceActions, progress } = session
  if (sources.showDrive && hasText(sources.embed)) return <DrivePanel embed={sources.embed} title={props.title} onPlayer={() => sourceActions.choose('preview')} />
  if (sources.blocked) return <LoadingFallback poster={sources.posterUrl} status={waitingForPreview(session)
    ? 'Video is preparing…' : props.manifestState === 'failed' ? 'Video preparation failed.' : 'Video preview is unavailable.'} />
  return <PlayerBoundary key={progress.revision} fallback={<Playback {...engine} handledSeek={handledSeek} fallback />}>
    <Suspense fallback={<LoadingFallback poster={sources.posterUrl} />}>
      <Playback key={progress.revision} {...engine} handledSeek={handledSeek} />
    </Suspense>
  </PlayerBoundary>
}

function SessionMessage({ session, downloadUrl }: { session: VideoPlayerSession; downloadUrl?: string }) {
  const { props, selection, sources, progress, renewal, failures, sourceActions } = session
  const canLower = selection.choice === 'preview' && canSelect720(videoQualities(session))
  return <VideoMessage error={progress.error} refreshing={renewal.refreshing} embed={sources.blocked ? undefined : sources.embed}
    base={sources.blocked ? undefined : downloadUrl} title={props.title} onDownloadOriginal={props.onDownloadOriginal} onRetry={() => void failures.retry()}
    onOriginal={!sources.blocked && selection.choice !== 'original' ? () => sourceActions.choose('original') : undefined}
    on720={!sources.blocked && canLower ? () => sourceActions.choose('720') : undefined} onDrive={() => sourceActions.choose('drive')} />
}

function StandaloneTools({ session, navigation, tools }: { session: VideoPlayerSession; navigation: ReactNode; tools: ReactNode }) {
  const { sources, props } = session
  if (!sources.showDrive && !sources.blocked) return null
  const retry = sources.blocked && !waitingForPreview(session) ? props.onRetryPreview : undefined
  return <div className="folio-video-tools">{navigation}{tools}
    {retry !== undefined && <button type="button" onClick={retry}>Check preview</button>}
  </div>
}

export function PlayerSessionView({ session }: { session: VideoPlayerSession }) {
  const { props, settings, captions, refs, progress, events, selection, sources, failures, settingsActions } = session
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
    storyboard: sources.storyboardUrl, downloadUrl, tier: selection.choice === '720' ? video720 : video1080,
    settings: settings.settings, hlsRef: refs.hlsEngine, nativeRef: refs.native, onReady: events.ready, onProgress: events.onProgress,
    onPause: events.paused, onEnded: () => { if (progress.revision === refs.revisionRef.current) progress.saveProgress(true) },
    startPosition: () => refs.pending.current?.time ?? -1,
    onSettings: settingsActions.updateSettings, onError: code => void failures.failed(code, sources.kind),
  }
  return <section className="folio-video" aria-label={`Video player: ${props.title}`} onKeyDown={handlePlayerKeys}>
    <div className="folio-video-screen">
      <SessionPlayback session={session} engine={engine} handledSeek={handledSeek} />
      <SessionMessage session={session} downloadUrl={downloadUrl} />
    </div>
    <StandaloneTools session={session} navigation={navigation} tools={tools} />
  </section>
}
