const DEFAULT_FILMSTRIP_LIMIT = 15

export function filmstripIndices({
  index,
  count,
  limit = DEFAULT_FILMSTRIP_LIMIT,
}: {
  index: number
  count: number
  limit?: number
}) {
  const size = Math.min(count, limit)
  const start = Math.max(0, Math.min(count - size, index - Math.floor(size / 2)))
  return Array.from({ length: size }, (_item, offset) => start + offset)
}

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
