import { Video, VideoSkin } from '@videojs/react/video'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import '@videojs/react/video/skin.css'
import { useAnimationPlayer } from '@/components/drive/animation-playback'
import { AnimationSurface } from '@/components/drive/animation-surface'
import { VideoPlayer } from '@/components/drive/video-player-fullscreen'
import type { CompressionReviewPlayerProps } from './compression-review-player'

function PlayerSkin({ title, children }: { title: string; children: ReactNode }) {
  return <VideoPlayer><VideoSkin className="compression-review-skin" aria-label={title}>{children}</VideoSkin></VideoPlayer>
}

function VideoPreview({ url, title, onDimensions, onError }: CompressionReviewPlayerProps) {
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)
  return (
    <div className="compression-review-player">
      <PlayerSkin title={title}>
        <Video src={url} preload="auto" playsInline onLoadedData={event => {
          const video = event.currentTarget
          if (video.videoWidth && video.videoHeight) {
            setReady(true)
            onDimensions({ width: video.videoWidth, height: video.videoHeight, durationSeconds: video.duration })
          }
        }} onError={() => { setFailed(true); onError() }} />
      </PlayerSkin>
      {!ready && !failed && <div className="compression-review-player-loading" role="status">Loading preview…</div>}
    </div>
  )
}

function ImagePreview({ url, title, onDimensions, onError }: CompressionReviewPlayerProps) {
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)
  return <div className="compression-review-player">
    <img src={url} alt={title} referrerPolicy="no-referrer" onLoad={event => {
      setReady(true)
      onDimensions({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })
    }} onError={() => { setFailed(true); onError() }} />
    {!ready && !failed && <div className="compression-review-player-loading" role="status">Loading preview…</div>}
  </div>
}

const MS_PER_SECOND = 1000

function AnimationPreview(props: CompressionReviewPlayerProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const player = useAnimationPlayer({
    src: props.url, mimeType: props.mimeType, onAnimated: () => undefined,
    onReady: ({ width, height, decodedMs }) => props.onDimensions({ width, height, durationSeconds: decodedMs / MS_PER_SECOND }),
  })
  const { frame, clip, failed } = player
  useLayoutEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !frame?.source) return
    canvas.width = 'displayWidth' in frame.source ? frame.source.displayWidth : frame.source.width
    canvas.height = 'displayHeight' in frame.source ? frame.source.displayHeight : frame.source.height
    canvas.getContext('2d')?.drawImage(frame.source, 0, 0)
  }, [frame])
  if (failed) return <ImagePreview {...props} />
  return <div className="compression-review-player">
    <PlayerSkin title={props.title}><AnimationSurface canvasRef={canvasRef} player={player} /></PlayerSkin>
    {!clip?.complete && <div className="compression-review-player-loading" role="status">Loading preview…</div>}
  </div>
}

export default function ReviewPlayer(props: CompressionReviewPlayerProps) {
  const mimeType = props.mimeType.split(';')[0].trim().toLowerCase()
  if (mimeType.startsWith('video/')) return <VideoPreview {...props} />
  if (['image/webp', 'image/gif'].includes(mimeType)) return <AnimationPreview {...props} mimeType={mimeType} />
  return <ImagePreview {...props} />
}
