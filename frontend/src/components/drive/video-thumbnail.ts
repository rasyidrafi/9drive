import { useCallback, useEffect, useImperativeHandle, useRef, type RefObject } from 'react'

export type ThumbnailAction = 'frame' | 'position' | 'restore'
export type ThumbnailFrame = { timestampMs: number; src?: string }
export type ThumbnailActionHandler = (action: ThumbnailAction, frame?: ThumbnailFrame) => void
export const thumbnailActionLabels = [
  ['frame', 'Use this frame as thumbnail'],
  ['position', 'Reposition thumbnail'],
  ['restore', 'Restore automatic thumbnail'],
] as const

type PresentedFrame = { mediaTime: number; currentTime: number; observedAt: number }
const maxFrameAgeMs = 250
const maxPreviewDimension = 1280

/** A data URL is optional: drawing cross-origin video may taint the canvas. */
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
    const src = canvas.toDataURL('image/jpeg', .85)
    return src.startsWith('data:image/') ? src : undefined
  } catch { return undefined }
}

/** Track the last presented frame, not just the playback clock. Never seek the video to capture it. */
export function useThumbnailActions(
  videoRef: RefObject<HTMLVideoElement | null>, onAction: ThumbnailActionHandler | undefined, sourceKey: string,
  captureRef?: RefObject<(() => boolean) | null>,
): ((action: ThumbnailAction) => void) | undefined {
  const presented = useRef<PresentedFrame | null>(null)
  const enabled = !!onAction

  useEffect(() => {
    presented.current = null
    const video = videoRef.current
    if (!enabled || !video) return
    let disposed = false
    let generation = 0
    let frameRequest: number | undefined
    const schedule = () => {
      if (disposed || typeof video.requestVideoFrameCallback !== 'function') return
      const requestedFor = generation
      frameRequest = video.requestVideoFrameCallback((now, metadata) => {
        if (disposed || requestedFor !== generation) return
        if (!video.seeking && Number.isFinite(metadata.mediaTime) && Number.isFinite(video.currentTime)) {
          presented.current = { mediaTime: metadata.mediaTime, currentTime: video.currentTime, observedAt: now }
        }
        schedule()
      })
    }
    const invalidate = () => {
      generation += 1
      presented.current = null
      if (frameRequest !== undefined && typeof video.cancelVideoFrameCallback === 'function') video.cancelVideoFrameCallback(frameRequest)
      schedule()
    }
    video.addEventListener('seeking', invalidate)
    video.addEventListener('emptied', invalidate)
    video.addEventListener('loadstart', invalidate)
    schedule()
    return () => {
      disposed = true
      if (frameRequest !== undefined && typeof video.cancelVideoFrameCallback === 'function') video.cancelVideoFrameCallback(frameRequest)
      video.removeEventListener('seeking', invalidate)
      video.removeEventListener('emptied', invalidate)
      video.removeEventListener('loadstart', invalidate)
      presented.current = null
    }
  }, [enabled, sourceKey, videoRef])

  const act = useCallback((action: ThumbnailAction) => {
    if (!onAction) return
    if (action !== 'frame') { onAction(action); return }
    const video = videoRef.current
    if (!video) return
    const wasPlaying = !video.paused
    video.pause()
    const currentTime = video.currentTime
    if (!Number.isFinite(currentTime)) return
    const frame = presented.current
    const age = frame ? performance.now() - frame.observedAt : Infinity
    // A seek, an old callback during playback, or a changed clock invalidates the cached frame.
    // A paused frame remains valid indefinitely as long as its playback position is unchanged.
    const samePosition = frame && Math.abs(currentTime - frame.currentTime) <= (wasPlaying ? .25 * Math.max(1, Math.abs(video.playbackRate)) : .05)
    const fresh = frame && !video.seeking && samePosition && (!wasPlaying || (age >= 0 && age <= maxFrameAgeMs))
    const chosen = Math.round((fresh ? frame.mediaTime : currentTime) * 1000)
    // At ended the playback clock is one past the final presentable frame.
    const lastMs = Number.isFinite(video.duration) && video.duration > 0 ? Math.ceil(video.duration * 1000) - 1 : Infinity
    const timestampMs = Math.max(0, Math.min(chosen, lastMs))
    onAction('frame', { timestampMs, src: framePreview(video) })
  }, [onAction, videoRef])
  useImperativeHandle(captureRef, () => () => {
    const video = videoRef.current
    if (!enabled || !video || video.readyState < 2 || video.seeking || !Number.isFinite(video.currentTime)) return false
    act('frame')
    return true
  }, [act, enabled, videoRef])
  return enabled ? act : undefined
}
