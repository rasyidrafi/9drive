import { Component, lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import './shared-video.css'
import './video-player.css'
import type { VideoPlayerProps as SharedVideoProps } from './VideoPlayer'
import { thumbnailActionLabels, useThumbnailActions } from './video-thumbnail'

const VideoPlayer = lazy(() => import('./VideoPlayer'))

function NativeFallback({ src, poster, title, onRefresh, onThumbnailAction, captureRef }: SharedVideoProps) {
  const [url, setUrl] = useState(src)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const native = useRef<HTMLVideoElement>(null)
  const thumbnailAction = useThumbnailActions(native, onThumbnailAction, JSON.stringify([url, attempt]), captureRef)
  useEffect(() => setUrl(src), [src])
  async function retry() {
    try {
      if (onRefresh) setUrl(await onRefresh())
      setAttempt(value => value + 1)
      setFailed(false)
    } catch { setFailed(true) }
  }
  return <div className="shared-video-fallback">
    <video ref={native} key={attempt} src={url} poster={poster} controls playsInline preload="metadata"
      aria-label={title} onError={() => setFailed(true)} />
    {thumbnailAction && <div className="folio-video-tools">
      {thumbnailActionLabels.map(([action, label]) => <button key={action} type="button" onClick={() => thumbnailAction(action)}>{label}</button>)}
    </div>}
    {failed && <div className="shared-video-error" role="alert">Unable to play this video. <button type="button" onClick={() => void retry()}>Retry</button></div>}
  </div>
}

class PlayerBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() { return this.state.failed ? this.props.fallback : this.props.children }
}

/** The large player chunk is only requested when a video is opened. */
export function SharedVideoPlayer(props: SharedVideoProps) {
  const root = useRef<HTMLDivElement>(null)
  const generation = useRef(0)
  useEffect(() => {
    const element = root.current
    const current = ++generation.current
    return () => {
      const videos = [...(element?.querySelectorAll('video') ?? [])]
      const frames = [...(element?.querySelectorAll('iframe') ?? [])]
      // Let the player persist its last position in its own unmount cleanup
      // before load() resets currentTime. StrictMode may immediately remount.
      queueMicrotask(() => {
        if (generation.current !== current) return
        videos.forEach(video => {
          try { video.pause() } catch { /* The element may already be detached. */ }
          video.removeAttribute('src')
          try { video.load() } catch { /* Continue releasing the remaining elements. */ }
        })
        frames.forEach(frame => frame.removeAttribute('src'))
      })
    }
  }, [])
  return <div ref={root} className="shared-video" data-media-player>
    {props.poster && <img className="shared-video-poster" src={props.poster} alt="" referrerPolicy="no-referrer" />}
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
