import { previewEdge } from './timeline.js'
import type { Frame } from './types.js'

// WHY: Fixed analysis bounds and rounding keep scores decoder-independent.
const ANALYSIS_EDGE = 96
const BAR = { minAlpha: 250, maxBlack: 12, minWhite: 243, minDimension: 8, maxStripDivisor: 4 }
export const RGB_CHANNELS = 3
export const RGBA_CHANNELS = RGB_CHANNELS + 1
export const BYTE_LEVELS = 256
export const BYTE_MAX = BYTE_LEVELS - 1

export type Dimensions = { width: number; height: number }
export type Crop = { left: number; top: number; right: number; bottom: number }
export type Preview = Dimensions & { frame: Frame; pixels: Buffer }

function isPreviewDimension(value: number): boolean {
  return Number.isInteger(value) && value > 0 && value <= previewEdge
}

export function isValidFrame(frame: Frame | null | undefined): frame is Frame {
  return (
    frame != null &&
    Buffer.isBuffer(frame.rgba) &&
    isPreviewDimension(frame.width) &&
    isPreviewDimension(frame.height) &&
    frame.rgba.length === frame.width * frame.height * RGBA_CHANNELS &&
    Number.isFinite(frame.time) &&
    frame.time >= 0 &&
    frame.time <= 1 &&
    Number.isSafeInteger(frame.timestampMs) &&
    frame.timestampMs >= 0
  )
}

// WHY: Premultiplication prevents invisible RGB from affecting the reduction.
function averagePixel(
  frame: Frame,
  { left, right, top, bottom }: Crop,
): [number, number, number, number] {
  let alpha = 0,
    red = 0,
    green = 0,
    blue = 0
  for (let row = top; row < bottom; row++) {
    for (let column = left; column < right; column++) {
      const offset = (row * frame.width + column) * RGBA_CHANNELS
      const weight = frame.rgba[offset + RGB_CHANNELS]
      alpha += weight
      red += frame.rgba.readUInt8(offset) * weight
      green += frame.rgba[offset + 1] * weight
      blue += frame.rgba[offset + 2] * weight
    }
  }
  const opacity = Math.round(alpha / ((right - left) * (bottom - top)))
  if (opacity && alpha)
    return [Math.round(red / alpha), Math.round(green / alpha), Math.round(blue / alpha), opacity]
  return [0, 0, 0, opacity]
}

export function preview(frame: Frame): Preview {
  const scale = Math.min(1, ANALYSIS_EDGE / Math.max(frame.width, frame.height))
  const width = Math.max(1, Math.floor(frame.width * scale))
  const height = Math.max(1, Math.floor(frame.height * scale))
  const pixels = Buffer.alloc(width * height * RGBA_CHANNELS)
  for (let row = 0; row < height; row++) {
    const top = Math.floor((row * frame.height) / height)
    const bottom = Math.floor(((row + 1) * frame.height) / height)
    for (let column = 0; column < width; column++) {
      const left = Math.floor((column * frame.width) / width)
      const right = Math.floor(((column + 1) * frame.width) / width)
      pixels.set(
        averagePixel(frame, { left, right, top, bottom }),
        (row * width + column) * RGBA_CHANNELS,
      )
    }
  }
  return { frame, width, height, pixels }
}

// WHY: Transparent margins may be intentional canvas and must count toward coverage.
function barPixelKind(pixels: Buffer, offset: number): number {
  if (pixels[offset + RGB_CHANNELS] < BAR.minAlpha) return -1
  const red = pixels.readUInt8(offset),
    green = pixels[offset + 1],
    blue = pixels[offset + 2]
  if (red <= BAR.maxBlack && green <= BAR.maxBlack && blue <= BAR.maxBlack) return 1
  if (red >= BAR.minWhite && green >= BAR.minWhite && blue >= BAR.minWhite) return 2
  return -1
}

function stableBar(
  previews: Preview[],
  { position, row }: { position: number; row: boolean },
): number {
  let kind = -1
  for (const preview of previews) {
    const count = row ? preview.width : preview.height
    for (let index = 0; index < count; index++) {
      const pixel = row ? position * preview.width + index : index * preview.width + position
      const pixelKind = barPixelKind(preview.pixels, pixel * RGBA_CHANNELS)
      if (pixelKind < 0 || (kind >= 0 && pixelKind !== kind)) return -1
      kind = pixelKind
    }
  }
  return kind
}

export function commonCrop(previews: Preview[]): Crop | null {
  const { width, height } = previews[0]
  const crop = { left: 0, top: 0, right: width, bottom: height }
  if (previews.some((preview) => preview.width !== width || preview.height !== height)) return null
  if (previews.length < 2) return crop

  // WHY: Only matching opposing strips stable across every sample count as bars.
  function strips(size: number, row: boolean): [number, number] {
    if (size < BAR.minDimension) return [0, 0]
    const kind = stableBar(previews, { position: 0, row })
    if (kind < 0 || stableBar(previews, { position: size - 1, row }) !== kind) return [0, 0]
    let start = 0,
      end = 0
    const limit = Math.floor(size / BAR.maxStripDivisor)
    while (start < limit && stableBar(previews, { position: start, row }) === kind) start++
    while (end < limit && stableBar(previews, { position: size - 1 - end, row }) === kind) end++
    return [start, end]
  }
  const [top, bottom] = strips(height, true)
  const [left, right] = strips(width, false)
  return { left, top, right: width - right, bottom: height - bottom }
}
