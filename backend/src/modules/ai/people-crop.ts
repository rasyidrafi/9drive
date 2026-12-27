// DESIGN: Pure crop geometry shared by built-in and external People workers.

export const EDGE = 192
export const HEADROOM = 0.35
export const BOX_COORDINATE_COUNT = 4

export type FaceBox = [number, number, number, number]
export type CropRect = { left: number; top: number; width: number; height: number }
export type FrameSize = { width: number; height: number }

function clamp(value: number, { min, max }: { min: number; max: number }): number {
  return Math.min(max, Math.max(min, value))
}

function squareEdge(
  { start, end }: { start: number; end: number },
  { side, frameEdge }: { side: number; frameEdge: number },
): number {
  const centered = clamp(Math.floor((start + end) / 2 - side / 2), { min: 0, max: frameEdge - side })
  if (centered > start) return start
  if (centered + side < end) return end - side
  return centered
}

export function cropRect([left, top, right, bottom]: FaceBox, { width, height }: FrameSize): CropRect {
  const faceLeft = Math.floor(left * width)
  const faceTop = Math.floor(top * height)
  const faceRight = Math.ceil(right * width)
  const faceBottom = Math.ceil(bottom * height)
  const faceWidth = faceRight - faceLeft
  const faceHeight = faceBottom - faceTop

  const side = Math.ceil(Math.max(faceWidth, faceHeight) * (1 + 2 * HEADROOM))
  if (side <= width && side <= height) {
    const cropLeft = squareEdge({ start: faceLeft, end: faceRight }, { side, frameEdge: width })
    const cropTop = squareEdge({ start: faceTop, end: faceBottom }, { side, frameEdge: height })
    return { left: cropLeft, top: cropTop, width: side, height: side }
  }

  const padX = HEADROOM * faceWidth
  const padY = HEADROOM * faceHeight
  const cropLeft = clamp(Math.floor(faceLeft - padX), { min: 0, max: width - 1 })
  const cropTop = clamp(Math.floor(faceTop - padY), { min: 0, max: height - 1 })
  const cropRight = clamp(Math.ceil(faceRight + padX), { min: cropLeft + 1, max: width })
  const cropBottom = clamp(Math.ceil(faceBottom + padY), { min: cropTop + 1, max: height })
  return { left: cropLeft, top: cropTop, width: cropRight - cropLeft, height: cropBottom - cropTop }
}

export function parseBox(box: readonly number[]): FaceBox {
  const input: unknown = box
  if (!Array.isArray(input) || box.length !== BOX_COORDINATE_COUNT) throw new Error('Invalid face region.')
  const [left, top, right, bottom] = box
  const values = [left, top, right, bottom]
  if (
    !values.every(
      (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1,
    )
  ) {
    throw new Error('Invalid face region.')
  }
  if (!(left < right && top < bottom)) throw new Error('Invalid face region.')
  return [left, top, right, bottom]
}
