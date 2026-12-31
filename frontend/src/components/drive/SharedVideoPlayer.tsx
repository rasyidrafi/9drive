import { Component, lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import './shared-video.css'
import './video-player.css'
import { hasText, isVideoPreparing, resolveVideoAsset, sourceIsPlayable, videoPreparationStatus } from './video-player-utils'
import type { VideoPlayerProps as SharedVideoProps } from './VideoPlayer'
import { useVideoPoster } from './video-poster'
import { useVideoFrameControls } from './video-player-frame-controls'
import { useThumbnailActions } from './video-thumbnail'

export function loadVideoPlayer() {
  return import('./VideoPlayer')
}

const VideoPlayer = lazy(loadVideoPlayer)

function NativeFallback(props: SharedVideoProps) {
  const [original, setOriginal] = useState(false)
  const { hls, remux, manifestState, src } = props
  const safeOriginal = manifestState === undefined || props.safeOriginal === true
  const remuxUrl = resolveVideoAsset({ asset: remux, originalSrc: src, currentSrc: src })
  if (!sourceIsPlayable({ manifestState, safeOriginal, hlsUrl: hls, remuxUrl })) {
    return <div className="shared-video-notice"><div className="folio-video-preview-status">
      <span role="status">{videoPreparationStatus(manifestState)}</span>
      {!isVideoPreparing(manifestState) && props.onRetryPreview !== undefined && <button type="button" onClick={props.onRetryPreview}>Check preview</button>}
    </div></div>
  }
  if (original) return <NativePlayback {...props} />
  if (hasText(remuxUrl)) return <NativePlayback {...props} src={remuxUrl} onRefresh={undefined} />
  if (!hasText(hls) && safeOriginal) return <NativePlayback {...props} />
  return <div className="shared-video-notice"><div className="folio-video-preview-status">
    <span role="status">Unable to open the preview player.</span>
    <button type="button" onClick={() => setOriginal(true)}>Play Original</button>
  </div></div>
}

function NativePlayback({ src, poster, title, onRefresh, onThumbnailAction, captureRef }: SharedVideoProps) {
  const [renewed, setRenewed] = useState<{ original: string; url: string }>()
  const url = renewed?.original === src ? renewed.url : src
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const native = useRef<HTMLVideoElement>(null)
  const handledSeek = useRef<number | null>(null)
  const sourceKey = JSON.stringify([url, attempt])
  const frames = useVideoFrameControls({ nativeRef: native, source: sourceKey, handled: handledSeek })
  useThumbnailActions(native, {
    onAction: onThumbnailAction, sourceKey, captureRef,
  })
  async function retry() {
    try {
      if (onRefresh) {
        const fresh = await onRefresh()
        const url = typeof fresh === 'string' ? fresh : fresh.url
        setRenewed({ original: src, url })
      }
      setAttempt(value => value + 1)
      setFailed(false)
    } catch { setFailed(true) }
  }
  return <div className="shared-video-fallback">
    <div className="folio-video-native-surface">
      <video ref={native} key={attempt} src={url} poster={poster} controls playsInline preload="metadata"
        aria-label={title} onError={() => setFailed(true)} />
      {frames.overlay}
    </div>
    {failed && <div className="shared-video-error" role="alert">Unable to play this video. <button type="button" onClick={() => void retry()}>Retry</button></div>}
  </div>
}

class PlayerBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() { return this.state.failed ? this.props.fallback : this.props.children }
}

// DESIGN: Opening a video is the first point that needs the large player chunk.
export function SharedVideoPlayer(input: SharedVideoProps) {
  const poster = useVideoPoster(input)
  const props = { ...input, poster }
  const root = useRef<HTMLDivElement>(null)
  const generation = useRef(0)
  useEffect(() => {
    const element = root.current
    const current = ++generation.current
    return () => {
      const videos = [...(element?.querySelectorAll('video') ?? [])]
      const frames = [...(element?.querySelectorAll('iframe') ?? [])]
      // WHY: Persist playback before load() resets currentTime; StrictMode may immediately remount.
      queueMicrotask(() => {
        if (generation.current !== current) return
        videos.forEach(video => {
          try { video.pause() } catch { /* WHY: The element may already be detached. */ }
          video.removeAttribute('src')
          try { video.load() } catch { /* WHY: A detached element must not prevent release of the others. */ }
        })
        frames.forEach(frame => frame.removeAttribute('src'))
      })
    }
  }, [])
  return <div ref={root} className="shared-video" data-media-player>
    {props.poster !== undefined && props.poster !== '' && <img className="shared-video-poster" src={props.poster} alt="" referrerPolicy="no-referrer" />}
    <div className="shared-video-content">
      <PlayerBoundary fallback={<NativeFallback {...props} />}>
        <Suspense fallback={<div className="shared-video-loading" role="status">
          <span className="sr-only">Loading video player…</span>
        </div>}>
          <VideoPlayer {...props} />
        </Suspense>
      </PlayerBoundary>
    </div>
  </div>
}
