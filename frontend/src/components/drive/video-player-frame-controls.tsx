import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Check } from 'lucide-react'
import { DetectionMarkers, TimedOverlay, useTimedDetections } from './timed-detections'
import { containedVideoRect, defaultFrameSeconds, frameInterval, frameStepTarget } from './video-player-frames'

type Rect = NonNullable<ReturnType<typeof containedVideoRect>>
type Frame = { host: HTMLElement; source: string; timestampMs: number }
const msPerSecond = 1000

function watchFrames({ video, present, clear }: {
  video: HTMLVideoElement
  present: (frame: VideoFrameCallbackMetadata, interval?: number) => void
  clear: () => void
}) {
  if (typeof video.requestVideoFrameCallback !== 'function' || typeof video.cancelVideoFrameCallback !== 'function') return
  const cancel = video.cancelVideoFrameCallback.bind(video)
  let previous: VideoFrameCallbackMetadata | undefined
  let handle: number
  function next(_now: DOMHighResTimeStamp, frame: VideoFrameCallbackMetadata) {
    handle = video.requestVideoFrameCallback(next)
    if (video.seeking) return
    present(frame, frameInterval(previous, frame))
    previous = frame
  }
  function reset() {
    previous = undefined
    clear()
  }
  handle = video.requestVideoFrameCallback(next)
  const events = ['seeking', 'emptied', 'loadstart']
  events.forEach(event => video.addEventListener(event, reset))
  return () => {
    events.forEach(event => video.removeEventListener(event, reset))
    cancel(handle)
  }
}

function observeVideo(video: HTMLVideoElement, update: (size: { width: number; height: number }) => void) {
  const events = ['loadedmetadata', 'durationchange', 'resize', 'emptied']
  let size: { width: number; height: number } | undefined
  const measure = () => update(size ?? { width: video.clientWidth, height: video.clientHeight })
  const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(([entry]) => {
    const { width, height } = entry.contentRect
    size = { width, height }
    measure()
  })
  observer?.observe(video)
  events.forEach(event => video.addEventListener(event, measure))
  measure()
  return () => {
    observer?.disconnect()
    events.forEach(event => video.removeEventListener(event, measure))
  }
}

function startFrameTracking({ video, immediate, track }: {
  video: HTMLVideoElement; immediate: boolean; track: () => (() => void) | undefined
}) {
  let stop: (() => void) | undefined
  const start = () => { stop = track() }
  if (immediate || !video.paused) start()
  else video.addEventListener('playing', start, { once: true })
  return () => { video.removeEventListener('playing', start); stop?.() }
}

function useDetectionSeek({ nativeRef, source, seek, handled, clear, presentPaused }: {
  nativeRef: RefObject<HTMLVideoElement | null>
  source: string
  seek: ReturnType<typeof useTimedDetections>['seek']
  handled: RefObject<number | null>
  presentPaused: RefObject<(() => void) | null>
  clear: () => void
}) {
  useEffect(() => {
    const video = nativeRef.current
    if (!video || !seek || seek.id === handled.current) return
    const request = seek
    const element = video
    function apply() {
      if (element.readyState === 0 || handled.current === request.id) return
      element.pause()
      const time = Math.max(0, Math.min(request.timestampMs / msPerSecond, element.duration || Infinity))
      const alreadyThere = time === element.currentTime
      // WHY: Seeking even at zero dismisses the poster and requests the first decoded frame.
      try { element.currentTime = time } catch { return }
      if (!element.seeking && element.currentTime !== time) return
      handled.current = request.id
      if (alreadyThere && !element.seeking) presentPaused.current?.()
      else clear()
    }
    apply()
    element.addEventListener('loadedmetadata', apply)
    element.addEventListener('canplay', apply)
    return () => {
      element.removeEventListener('loadedmetadata', apply)
      element.removeEventListener('canplay', apply)
    }
  }, [nativeRef, source, seek, handled, clear, presentPaused])
}

function usePresentedVideo({ nativeRef, source, timestamps }: {
  nativeRef: RefObject<HTMLVideoElement | null>
  source: string
  timestamps: Set<number>
}) {
  const [frame, setFrame] = useState<Frame>()
  const presentPaused = useRef<(() => void) | null>(null)
  const clearFrame = useCallback(() => setFrame(undefined), [])
  const [surface, setSurface] = useState<{ rect?: Rect; duration: number; source: string }>()
  const interval = useRef(defaultFrameSeconds)
  const mediaTime = useRef<number | undefined>(undefined)
  useEffect(() => {
    const video = nativeRef.current
    const host = video?.parentElement
    if (!video || !host) return
    interval.current = defaultFrameSeconds
    mediaTime.current = undefined
    const unobserve = observeVideo(video, size => {
      const rect = containedVideoRect({ ...size, videoWidth: video.videoWidth, videoHeight: video.videoHeight })
      setSurface({ source, rect, duration: video.duration })
    })
    let pausedSeek = false
    let hasOverlay = true
    const clear = () => {
      mediaTime.current = undefined
      pausedSeek = false
      if (hasOverlay) setFrame(undefined)
      hasOverlay = false
    }
    const present = (seconds: number) => {
      const timestampMs = Math.round(seconds * msPerSecond)
      if (timestamps.has(timestampMs)) {
        hasOverlay = true
        setFrame({ host, source, timestampMs })
      } else if (hasOverlay) clear()
      mediaTime.current = seconds
    }
    // WHY: A paused seek may complete without another video frame callback.
    const onSeeked = () => {
      if (video.paused && !video.seeking && video.readyState >= video.HAVE_CURRENT_DATA) {
        pausedSeek = true
        present(video.currentTime)
      }
    }
    const track = () => watchFrames({ video, clear, present: (metadata, seconds) => {
      if (seconds !== undefined) interval.current = seconds
      // WHY: A decoded frame can start just before the requested millisecond. Keep the paused playhead authoritative.
      present(pausedSeek && video.paused ? video.currentTime : metadata.mediaTime)
    } })
    presentPaused.current = onSeeked
    video.addEventListener('seeked', onSeeked)
    video.addEventListener('seeking', clear)
    video.addEventListener('playing', clear)
    const unwatch = startFrameTracking({ video, immediate: timestamps.size > 0, track })
    return () => {
      presentPaused.current = null
      unobserve()
      unwatch()
      video.removeEventListener('seeked', onSeeked)
      video.removeEventListener('seeking', clear)
      video.removeEventListener('playing', clear)
    }
  }, [nativeRef, source, timestamps])
  function step(direction: -1 | 1) {
    const element = nativeRef.current
    if (!element) return
    element.pause()
    const target = frameStepTarget({ time: mediaTime.current ?? element.currentTime, duration: element.duration, interval: interval.current, direction })
    if (target === undefined || target === element.currentTime) return
    try { element.currentTime = target } catch { return }
    mediaTime.current = undefined
    setFrame(undefined)
  }
  return {
    frame: frame?.source === source ? frame : undefined,
    surface: surface?.source === source ? surface : undefined,
    step, clearFrame, presentPaused,
  }
}

export function useVideoFrameControls({ nativeRef, source, handled }: {
  nativeRef: RefObject<HTMLVideoElement | null>
  source: string
  handled: RefObject<number | null>
}) {
  const { markers, seek } = useTimedDetections()
  const timestamps = useMemo(() => new Set(markers.filter(box => box.isFace).map(box => box.timestampMs)), [markers])
  const { frame, surface, step, clearFrame, presentPaused } = usePresentedVideo({ nativeRef, source, timestamps })
  useDetectionSeek({ nativeRef, source, seek, handled, clear: clearFrame, presentPaused })
  const duration = surface?.duration ?? 0
  const durationMs = Number.isFinite(duration) && duration > 0 ? duration * msPerSecond : 0
  const overlay = surface?.rect && frame && <VideoFrameOverlay frame={frame} rect={surface.rect} />
  const timeline = timestamps.size > 0 && durationMs > 0 && <VideoDetectionTimeline durationMs={durationMs} frame={frame} />
  return { overlay, timeline, steps: <FrameStepButtons disabled={durationMs <= 0} step={step} /> }
}

function VideoFrameOverlay({ frame, rect }: { frame: Frame; rect: Rect }) {
  return createPortal(<div className="folio-video-frame-overlay" style={rect}>
    <TimedOverlay timestampMs={frame.timestampMs} />
  </div>, frame.host)
}

function VideoDetectionTimeline({ durationMs, frame }: { durationMs: number; frame?: Frame }) {
  return <div className="folio-video-detection-timeline" onPointerDown={event => event.stopPropagation()}
    onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}>
    <DetectionMarkers durationMs={durationMs} currentMs={frame?.timestampMs} />
  </div>
}

export function FrameStepButtons({ disabled, step }: { disabled: boolean; step: (direction: -1 | 1) => void }) {
  return <>
    <button type="button" disabled={disabled} title="Step back approximately one frame" onClick={() => step(-1)}>Previous frame</button>
    <button type="button" disabled={disabled} title="Step forward approximately one frame" onClick={() => step(1)}>Next frame</button>
  </>
}

export function LoopButton({ loop, onToggle }: { loop: boolean; onToggle: () => void }) {
  return <button type="button" role="checkbox" aria-checked={loop} className="folio-video-loop" onClick={onToggle}>
    Loop video <span aria-hidden="true">{loop && <Check size={15} />}</span>
  </button>
}
