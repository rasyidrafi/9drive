const defaultFramesPerSecond = 30
const maxFramesPerSecond = 240
const minFramesPerSecond = 4
export const defaultFrameSeconds = 1 / defaultFramesPerSecond

export function frameInterval(previous: VideoFrameCallbackMetadata | undefined, next: VideoFrameCallbackMetadata) {
  if (!previous || next.presentedFrames !== previous.presentedFrames + 1) return undefined
  const interval = next.mediaTime - previous.mediaTime
  return interval >= 1 / maxFramesPerSecond && interval <= 1 / minFramesPerSecond ? interval : undefined
}

export function frameStepTarget({ time, duration, interval, direction }: {
  time: number; duration: number; interval: number; direction: -1 | 1
}) {
  if (!Number.isFinite(duration) || duration <= 0) return undefined
  return Math.max(0, Math.min(duration, time + direction * interval))
}

export function containedVideoRect({ width, height, videoWidth, videoHeight }: {
  width: number; height: number; videoWidth: number; videoHeight: number
}) {
  if (Math.min(width, height, videoWidth, videoHeight) <= 0) return undefined
  const scale = Math.min(width / videoWidth, height / videoHeight)
  const contentWidth = videoWidth * scale
  const contentHeight = videoHeight * scale
  return { left: (width - contentWidth) / 2, top: (height - contentHeight) / 2, width: contentWidth, height: contentHeight }
}
