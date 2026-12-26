import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type RefObject,
} from 'react'
import { Check, Pause, Play, StepBack, StepForward } from 'lucide-react'
import { useAnimationPlayer, animationPlaybackRates, type AnimationPlayerState } from './animation-playback'
import type { AnimationFrame } from './animation-decode'
import { DetectionMarkers, TimedOverlay, useTimedDetections } from './timed-detections'
import { thumbnailActionLabels, type ThumbnailAction, type ThumbnailActionHandler } from './video-thumbnail'
import './animation-player.css'

export type AnimationPlayerProps = {
  src: string
  mimeType: string
  title: string
  captureRef: RefObject<(() => boolean) | null>
  onThumbnailAction: ThumbnailActionHandler
  onAnimated: (animated: boolean) => void
}

const maxPreviewDimension = 1280
const previewQuality = 0.85
const millisecondsPerSecond = 1000
const seekStepMs = 1
const secondsPerMinute = 60
const millisecondDigits = 3

function formatAnimationTime(timeMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(timeMs / millisecondsPerSecond))
  const minutes = Math.floor(totalSeconds / secondsPerMinute)
  const seconds = totalSeconds % secondsPerMinute
  const milliseconds = Math.floor(timeMs % millisecondsPerSecond)
  return `${minutes}:${String(seconds).padStart(2, '0')}.${String(milliseconds).padStart(millisecondDigits, '0')}`
}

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

type AnimationTransportProps = {
  playing: boolean
  rate: number
  loop: boolean
  onToggle: () => void
  onStep: (direction: -1 | 1) => void
  onRate: (rate: number) => void
  onLoop: (loop: boolean) => void
}

function AnimationTransport({ playing, rate, loop, onToggle, onStep, onRate, onLoop }: AnimationTransportProps) {
  return (
    <>
      <button type="button" aria-label="Previous frame" title="Previous frame" onClick={() => onStep(-1)}>
        <StepBack size={16} aria-hidden="true" />
      </button>
      <button
        type="button"
        aria-label={playing ? 'Pause animation' : 'Play animation'}
        title={playing ? 'Pause' : 'Play'}
        onClick={onToggle}
      >
        {playing ? <Pause size={16} aria-hidden="true" /> : <Play size={16} aria-hidden="true" />}
      </button>
      <button type="button" aria-label="Next frame" title="Next frame" onClick={() => onStep(1)}>
        <StepForward size={16} aria-hidden="true" />
      </button>
      <label>
        Speed{' '}
        <select
          aria-label="Animation speed"
          value={rate}
          onChange={(event: ChangeEvent<HTMLSelectElement>) => onRate(Number(event.currentTarget.value))}
        >
          {animationPlaybackRates(rate).map((value) => (
            <option key={value} value={value}>
              {value}×
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        role="checkbox"
        aria-checked={loop}
        aria-label="Loop animation"
        className="animation-loop"
        onClick={() => onLoop(!loop)}
      >
        Loop <span aria-hidden="true">{loop && <Check size={15} />}</span>
      </button>
    </>
  )
}


function useStageSize(stageRef: RefObject<HTMLDivElement | null>, enabled: boolean) {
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
  clip: AnimationPlayerState['clip']
  frame: AnimationFrame | undefined
}) {
  const { canvasRef, clip, frame } = options
  useLayoutEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !clip || !frame) return
    canvas.width = clip.width
    canvas.height = clip.height
    const context = canvas.getContext('2d')
    if (!context) return
    context.clearRect(0, 0, canvas.width, canvas.height)
    context.drawImage(frame.source, 0, 0, canvas.width, canvas.height)
  }, [canvasRef, clip, frame])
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
  const player = useAnimationPlayer({ src, mimeType, onAnimated })
  const { clip, playing, rate, loop, timeMs, frameIndex, frameStartMs } = player
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const handledSeek = useRef<number | null>(null)
  const { seek } = useTimedDetections()
  const stageSize = useStageSize(stageRef, clip !== undefined)
  const frame = clip?.frames.at(frameIndex)
  useDrawAnimationFrame({ canvasRef, clip, frame })

  useEffect(() => {
    if (!seek || seek.id === handledSeek.current || !clip) return
    handledSeek.current = seek.id
    player.pause()
    player.seekToTime(seek.timestampMs)
  }, [clip, player.pause, player.seekToTime, seek])

  const captureFrame = useCallback(() => {
    const canvas = canvasRef.current
    if (!clip || !canvas || !frame) return false
    player.pause()
    onThumbnailAction('frame', { timestampMs: frame.startMs, src: framePreview(canvas) })
    return true
  }, [clip, frame, onThumbnailAction, player.pause])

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

  if (!clip || !frame) return null

  const rect = containedRect({ stage: stageSize, width: clip.width, height: clip.height })
  const positionMs = Math.min(Math.max(timeMs, 0), clip.durationMs)

  return (
    <section className="folio-animation" data-media-player aria-label={`Animation player: ${title}`}>
      <div className="animation-stage" ref={stageRef}>
        <canvas ref={canvasRef} className="animation-canvas" aria-hidden="true" />
        <div
          className="animation-frame-rect"
          style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}
        >
          <TimedOverlay timestampMs={frameStartMs} />
        </div>
      </div>
      <div className="animation-controls">
        <AnimationTransport
          playing={playing}
          rate={rate}
          loop={loop}
          onToggle={player.toggle}
          onStep={player.step}
          onRate={player.setRate}
          onLoop={player.setLoop}
        />
        <span className="animation-time">
          {formatAnimationTime(positionMs)} / {formatAnimationTime(clip.durationMs)}
        </span>
      </div>
      <div className="animation-timeline">
        <input
          type="range"
          aria-label="Seek animation timeline"
          min={0}
          max={clip.durationMs}
          step={seekStepMs}
          value={Math.round(positionMs)}
          onChange={(event: ChangeEvent<HTMLInputElement>) => { player.pause(); player.seekToTime(Number(event.currentTarget.value)) }}
        />
        <DetectionMarkers durationMs={clip.durationMs} />
      </div>
      <div className="folio-video-tools animation-thumbnail-actions">
        {thumbnailActionLabels.map(([action, label]) => (
          <button key={action} type="button" onClick={() => act(action)}>
            {label}
          </button>
        ))}
      </div>
    </section>
  )
}
