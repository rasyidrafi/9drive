import { useCallback, useImperativeHandle, useLayoutEffect, useRef, type RefObject } from 'react'

export type ThumbnailAction = 'frame' | 'position' | 'restore'
export type ThumbnailFrame = { timestampMs: number; src?: string }
export type ThumbnailActionHandler = (action: ThumbnailAction, frame?: ThumbnailFrame) => void
export const thumbnailActionLabels = [
  ['frame', 'Use this frame as thumbnail'],
  ['position', 'Reposition thumbnail'],
  ['restore', 'Restore automatic thumbnail'],
] as const

type PresentedFrame = { mediaTime: number; currentTime: number; observedAt: number; video: HTMLVideoElement; src: string }
const maxFrameAgeMs = 250
const maxPreviewDimension = 1280
const previewQuality = .85
const playingPositionToleranceSeconds = .25
const pausedPositionToleranceSeconds = .05
const millisecondsPerSecond = 1000
const frameResetEvents = ['seeking', 'emptied', 'loadstart'] as const

function framePreview(video: HTMLVideoElement): string | undefined {
  if (video.seeking || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return undefined
  try {
    const scale = Math.min(1, maxPreviewDimension / Math.max(video.videoWidth, video.videoHeight))
    const canvas = video.ownerDocument.createElement('canvas')
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale))
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale))
    const context = canvas.getContext('2d')
    if (!context) return undefined
    context.drawImage(video, 0, 0, canvas.width, canvas.height)
    const src = canvas.toDataURL('image/jpeg', previewQuality)
    return src.startsWith('data:image/') ? src : undefined
  } catch { return undefined }
}

function observePresentedFrames(video: HTMLVideoElement, presented: RefObject<PresentedFrame | null>) {
  let disposed = false
  let generation = 0
  let frameRequest: number | undefined
  const cancelFrame = () => {
    if (frameRequest !== undefined && typeof video.cancelVideoFrameCallback === 'function') video.cancelVideoFrameCallback(frameRequest)
  }
  const schedule = () => {
    if (disposed || typeof video.requestVideoFrameCallback !== 'function') return
    const requestedFor = generation
    frameRequest = video.requestVideoFrameCallback((now, metadata) => {
      if (disposed || requestedFor !== generation) return
      if (!video.seeking && Number.isFinite(metadata.mediaTime) && Number.isFinite(video.currentTime)) {
        presented.current = { mediaTime: metadata.mediaTime, currentTime: video.currentTime, observedAt: now, video, src: video.currentSrc }
      }
      schedule()
    })
  }
  const invalidate = () => {
    generation += 1
    presented.current = null
    cancelFrame()
    schedule()
  }
  for (const event of frameResetEvents) video.addEventListener(event, invalidate)
  schedule()
  return () => {
    disposed = true
    cancelFrame()
    for (const event of frameResetEvents) video.removeEventListener(event, invalidate)
    presented.current = null
  }
}

function isFrameCurrent(frame: PresentedFrame, { video, wasPlaying }: { video: HTMLVideoElement; wasPlaying: boolean }) {
  if (frame.video !== video || frame.src !== video.currentSrc || video.seeking) return false
  const tolerance = wasPlaying ? playingPositionToleranceSeconds * Math.max(1, Math.abs(video.playbackRate)) : pausedPositionToleranceSeconds
  if (Math.abs(video.currentTime - frame.currentTime) > tolerance) return false
  const age = performance.now() - frame.observedAt
  return !wasPlaying || (age >= 0 && age <= maxFrameAgeMs)
}

function captureThumbnailFrame(video: HTMLVideoElement, frame: PresentedFrame | null): ThumbnailFrame | undefined {
  const wasPlaying = !video.paused
  video.pause()
  if (!Number.isFinite(video.currentTime)) return undefined
  const seconds = frame && isFrameCurrent(frame, { video, wasPlaying }) ? frame.mediaTime : video.currentTime
  const chosen = Math.round(seconds * millisecondsPerSecond)
  // WHY: At ended the playback clock is one past the final presentable frame.
  const lastMs = Number.isFinite(video.duration) && video.duration > 0 ? Math.ceil(video.duration * millisecondsPerSecond) - 1 : Infinity
  return { timestampMs: Math.max(0, Math.min(chosen, lastMs)), src: framePreview(video) }
}

type ThumbnailActionOptions = {
  onAction?: ThumbnailActionHandler
  sourceKey: string
  captureRef?: RefObject<(() => boolean) | null>
}

export function useThumbnailActions(
  videoRef: RefObject<HTMLVideoElement | null>,
  { onAction, sourceKey, captureRef }: ThumbnailActionOptions,
): ((action: ThumbnailAction) => void) | undefined {
  const presented = useRef<PresentedFrame | null>(null)
  const enabled = onAction !== undefined
  useLayoutEffect(() => {
    const video = videoRef.current
    if (enabled && video) return observePresentedFrames(video, presented)
  }, [enabled, sourceKey, videoRef])

  const act = useCallback((action: ThumbnailAction) => {
    if (!onAction) return
    if (action !== 'frame') { onAction(action); return }
    const video = videoRef.current
    if (!video) return
    const frame = captureThumbnailFrame(video, presented.current)
    if (frame) onAction('frame', frame)
  }, [onAction, videoRef])
  useImperativeHandle(captureRef, () => () => {
    const video = videoRef.current
    if (!enabled || !video || video.readyState < 2 || video.seeking || !Number.isFinite(video.currentTime)) return false
    act('frame')
    return true
  }, [act, enabled, videoRef])
  return enabled ? act : undefined
}
