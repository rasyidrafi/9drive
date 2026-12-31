export function constrainPan({
  width,
  height,
  naturalWidth,
  naturalHeight,
  zoom,
  offsetX,
  offsetY,
}: {
  width: number
  height: number
  naturalWidth: number
  naturalHeight: number
  zoom: number
  offsetX: number
  offsetY: number
}) {
  if (!naturalWidth || !naturalHeight || zoom <= 1) return { left: 0, top: 0 }
  const scale = Math.min(width / naturalWidth, height / naturalHeight) * zoom
  function clamp(value: number, excess: number) {
    const limit = Math.max(0, excess / 2)
    return Math.min(limit, Math.max(-limit, value))
  }
  return {
    left: clamp(offsetX, naturalWidth * scale - width),
    top: clamp(offsetY, naturalHeight * scale - height),
  }
}
