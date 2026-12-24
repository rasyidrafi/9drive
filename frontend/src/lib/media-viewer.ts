// Keep the filmstrip bounded even when the gallery contains thousands of items.
export function filmstripIndices(index: number, count: number, limit = 15) {
  const size = Math.min(count, limit)
  const start = Math.max(0, Math.min(count - size, index - Math.floor(size / 2)))
  return Array.from({ length: size }, (_, offset) => start + offset)
}

export function constrainPan(width: number, height: number, naturalWidth: number, naturalHeight: number, zoom: number, x: number, y: number) {
  if (!naturalWidth || !naturalHeight || zoom <= 1) return { x: 0, y: 0 }
  const scale = Math.min(width / naturalWidth, height / naturalHeight) * zoom
  function clamp(value: number, excess: number) {
    const limit = Math.max(0, excess / 2)
    return Math.min(limit, Math.max(-limit, value))
  }
  return { x: clamp(x, naturalWidth * scale - width), y: clamp(y, naturalHeight * scale - height) }
}
