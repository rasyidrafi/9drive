export function containedVideoRect({ width, height, videoWidth, videoHeight }: {
  width: number; height: number; videoWidth: number; videoHeight: number
}) {
  if (Math.min(width, height, videoWidth, videoHeight) <= 0) return undefined
  const scale = Math.min(width / videoWidth, height / videoHeight)
  const contentWidth = videoWidth * scale
  const contentHeight = videoHeight * scale
  return { left: (width - contentWidth) / 2, top: (height - contentHeight) / 2, width: contentWidth, height: contentHeight }
}
