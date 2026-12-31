import { Component, lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import './shared-video.css'
import './video-player.css'
import { hasText } from './video-player-utils'
import type { VideoPlayerProps as SharedVideoProps } from './VideoPlayer'
import { useVideoPoster } from './video-poster'
import { LoopButton, useVideoFrameControls } from './video-player-frame-controls'
import { thumbnailActionLabels, useThumbnailActions } from './video-thumbnail'

const VideoPlayer = lazy(() => import('./VideoPlayer'))

function NativeFallback(props: SharedVideoProps) {
  const [original, setOriginal] = useState(false)
  const { hls, remux, manifestState, safeOriginal } = props
  if (original) return <NativePlayback {...props} />
  if (hasText(remux)) return <NativePlayback {...props} src={remux} onRefresh={undefined} />
  if (!hasText(hls) && (safeOriginal === true || manifestState === undefined)) return <NativePlayback {...props} />
  return <div className="shared-video-fallback">
    <p role="status">Unable to open the preview player.</p>
    <button type="button" onClick={() => setOriginal(true)}>Play Original</button>
  </div>
}

function NativePlayback({ src, poster, title, onRefresh, onThumbnailAction, captureRef }: SharedVideoProps) {
  const [renewed, setRenewed] = useState<{ original: string; url: string }>()
  const url = renewed?.original === src ? renewed.url : src
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const native = useRef<HTMLVideoElement>(null)
  const handledSeek = useRef<number | null>(null)
  const [loop, setLoop] = useState(false)
  const sourceKey = JSON.stringify([url, attempt])
  const frames = useVideoFrameControls({ nativeRef: native, source: sourceKey, handled: handledSeek })
  const thumbnailAction = useThumbnailActions(native, {
    onAction: onThumbnailAction, sourceKey, captureRef,
  })
  async function retry() {
    try {
      if (onRefresh) setRenewed({ original: src, url: await onRefresh() })
      setAttempt(value => value + 1)
      setFailed(false)
    } catch { setFailed(true) }
  }
  return <div className="shared-video-fallback">
    <div className="folio-video-native-surface">
      <video ref={native} key={attempt} src={url} poster={poster} controls loop={loop} playsInline preload="metadata"
        aria-label={title} onError={() => setFailed(true)} />
      {frames.overlay}
    </div>
    {frames.timeline}
    <div className="folio-video-tools">
      <LoopButton loop={loop} onToggle={() => setLoop(value => !value)} />
      {thumbnailAction && thumbnailActionLabels.map(([action, label]) => <button key={action} type="button" onClick={() => thumbnailAction(action)}>{label}</button>)}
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
