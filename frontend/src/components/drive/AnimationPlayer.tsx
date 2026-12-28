import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react'
import MediaControls from './MediaControls'
import { AnimationSurface } from './animation-surface'
import { FrameStepButtons, LoopButton } from './video-player-frame-controls'
import { useAnimationPlayer } from './animation-playback'
import type { AnimationFrame } from './animation-decode'
import { DetectionMarkers, TimedOverlay, useTimedDetections } from './timed-detections'
import type { ThumbnailAction, ThumbnailActionHandler } from './video-thumbnail'
import './animation-player.css'

export type AnimationPlayerProps = {
  src?: string
  poster?: string
  delaysMs?: number[]
  mimeType: string
  title: string
  captureRef: RefObject<(() => boolean) | null>
  onThumbnailAction: ThumbnailActionHandler
  onAnimated: (animated: boolean) => void
}

const maxPreviewDimension = 1280
const previewQuality = 0.85
function framePreview(canvas: HTMLCanvasElement): string | undefined {
  if (canvas.width === 0 || canvas.height === 0) return undefined
  try {
    const scale = Math.min(1, maxPreviewDimension / Math.max(canvas.width, canvas.height))
    const preview = canvas.ownerDocument.createElement('canvas')
    preview.width = Math.max(1, Math.round(canvas.width * scale))
    preview.height = Math.max(1, Math.round(canvas.height * scale))
    const context = preview.getContext('2d')
    if (!context) return undefined
    context.drawImage(canvas, 0, 0, preview.width, preview.height)
    const src = preview.toDataURL('image/webp', previewQuality)
    return src.startsWith('data:image/') ? src : undefined
  } catch {
    return undefined
  }
}

function useStageSize(stageRef: RefObject<HTMLCanvasElement | null>, enabled: boolean) {
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const stage = stageRef.current
    if (!stage || !enabled) return
    const update = () => setStageSize({ width: stage.clientWidth, height: stage.clientHeight })
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(stage)
    return () => observer.disconnect()
  }, [enabled, stageRef])
  return stageSize
}

function useDrawAnimationFrame(options: {
  canvasRef: RefObject<HTMLCanvasElement | null>
  frame: AnimationFrame | undefined
}) {
  const { canvasRef, frame } = options
  useLayoutEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !frame?.source) return
    const width = 'displayWidth' in frame.source ? frame.source.displayWidth : frame.source.width
    const height = 'displayHeight' in frame.source ? frame.source.displayHeight : frame.source.height
    if (canvas.width !== width) canvas.width = width
    if (canvas.height !== height) canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) return
    context.clearRect(0, 0, canvas.width, canvas.height)
    context.drawImage(frame.source, 0, 0, canvas.width, canvas.height)
  }, [canvasRef, frame])
}

function containedRect(options: { stage: { width: number; height: number }; width: number; height: number }) {
  const { stage, width, height } = options
  const scale = Math.min(stage.width > 0 ? stage.width / width : 1, stage.height > 0 ? stage.height / height : 1)
  const rectWidth = width * scale
  const rectHeight = height * scale
  return { left: (stage.width - rectWidth) / 2, top: (stage.height - rectHeight) / 2, width: rectWidth, height: rectHeight }
}

export function AnimationPlayer(props: AnimationPlayerProps) {
  const { src, mimeType, title, captureRef, onThumbnailAction, onAnimated } = props
  const player = useAnimationPlayer({ src, mimeType, onAnimated, delaysMs: props.delaysMs })
  const { clip, rate, loop, frame, frameStartMs, waiting, durationMs, pause, seekToTime } = player
  const frameReady = clip !== undefined && !waiting
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const handledSeek = useRef<number | null>(null)
  const { seek } = useTimedDetections()
  const stageSize = useStageSize(canvasRef, clip !== undefined)
  useDrawAnimationFrame({ canvasRef, frame })

  useEffect(() => {
    if (!seek || seek.id === handledSeek.current || !durationMs) return
    handledSeek.current = seek.id
    pause()
    seekToTime(seek.timestampMs)
  }, [durationMs, pause, seekToTime, seek])

  const captureFrame = useCallback(() => {
    const canvas = canvasRef.current
    if (!frameReady || !canvas || !frame) return false
    pause()
    onThumbnailAction('frame', { timestampMs: frame.startMs, src: framePreview(canvas) })
    return true
  }, [frameReady, frame, onThumbnailAction, pause])

  useImperativeHandle(captureRef, () => captureFrame, [captureFrame])

  const act = useCallback(
    (action: ThumbnailAction) => {
      if (action === 'frame') {
        captureFrame()
        return
      }
      onThumbnailAction(action)
    },
    [captureFrame, onThumbnailAction],
  )

  if (player.failed) return null

  const rect = clip && containedRect({ stage: stageSize, width: clip.width, height: clip.height })
  return (
    <div className="shared-video" data-media-player>
      <section className="folio-video" aria-label={`Animation player: ${title}`}>
        <div className="folio-video-screen">
          <MediaControls title={title} nativeRef={canvasRef} downloadUrl={src} rate={rate}
            onRateChange={player.setRate} onThumbnailAction={frameReady ? act : undefined} subtitleTools={null}
            surface={<>
              {!frame && props.poster !== undefined && props.poster !== '' && <img className="media-video-poster" data-visible="true" src={props.poster} alt="" referrerPolicy="no-referrer" />}
              <AnimationSurface canvasRef={canvasRef} player={player} />
            </>}
            timeline={<DetectionMarkers durationMs={player.durationMs} currentMs={frameStartMs} />}
            overlay={frameReady && <div className="folio-video-frame-overlay" style={rect}>
              <TimedOverlay timestampMs={frameStartMs} />
            </div>}>
            <LoopButton loop={loop} onToggle={() => player.setLoop(!loop)} />
            <FrameStepButtons disabled={!frameReady} step={player.step} />
          </MediaControls>
        </div>
      </section>
    </div>
  )
}
