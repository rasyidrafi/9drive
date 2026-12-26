import { endianness } from 'node:os'
import { BYTE_LEVELS, BYTE_MAX, RGB_CHANNELS, RGBA_CHANNELS } from './frame-score-preview.js'
import type { Crop, Dimensions, Preview } from './frame-score-preview.js'

export const SPATIAL_GRID = 4
const SCORE_PRECISION = 1_000_000
const LUMA = { red: 54, green: 183, blue: 19, black: 16, white: 239, shadowEnd: 32, highlightStart: 223, ramp: 32 }
const COLOR_BIN_BITS = 2
const COLOR_BIN_SHIFT = 6
const COLOR_BINS = 1 << COLOR_BIN_BITS
const ENTROPY_BIN_SHIFT = 4
const ENTROPY_BINS = 1 << ENTROPY_BIN_SHIFT
const SPREAD = { low: 0.05, high: 0.95 }
const EDGE = { smoothing: 0.001, coherenceGain: 1.8, coverageFloor: 0.1, negligibleMax: 0.0025, negligibleScale: 0.1 }
const EMPTY = { minCoverage: 0.02, extremeFraction: 0.98, maxSpreadBins: 8, coverage: 0.5, tone: 0.2, spread: 0.15, edge: 0.15 }
const DETAIL = { contrastRange: 0.7, contrast: 0.6, entropy: 0.15, edge: 0.25, base: 0.35, coherent: 0.65 }
const EXPOSURE = { targetCoverage: 0.6, penalty: 0.3 }
const BLUR_WEIGHT_SUM = 4
const FLOAT_BYTES = Float64Array.BYTES_PER_ELEMENT
const NATIVE_LITTLE_ENDIAN = endianness() === 'LE'

export const round = (value: number) => Math.round(value * SCORE_PRECISION) / SCORE_PRECISION
export const clamp = (value: number) => Math.max(0, Math.min(1, value))

type Mattes = { dark: Float64Array; light: Float64Array }
type Appearance = { histogram: Float64Array; spatial: Float64Array }
export type Metrics = Appearance & { empty: boolean; emptyQuality: number; sharpness: number; detail: number; exposure: number }

function floatView(size: number) {
  const values = new Float64Array(size)
  return { values, view: new DataView(values.buffer) }
}

function mattes(size: number) {
  const dark = floatView(size), light = floatView(size)
  return { dark: dark.values, light: light.values, darkView: dark.view, lightView: light.view }
}

type WritableMattes = ReturnType<typeof mattes>

function addBin(view: DataView, { bin, weight }: { bin: number; weight: number }) {
  const offset = bin * FLOAT_BYTES
  view.setFloat64(offset, view.getFloat64(offset, NATIVE_LITTLE_ENDIAN) + weight, NATIVE_LITTLE_ENDIAN)
}

function percentileBin(histogram: Float64Array, target: number): number {
  let sum = 0
  for (const [index, count] of histogram.entries()) {
    sum += count
    if (sum >= target) return index
  }
  return histogram.length - 1
}

function histogramSpread(histogram: Float64Array, total: number): number {
  if (total <= 0) return 0
  return (percentileBin(histogram, total * SPREAD.high) - percentileBin(histogram, total * SPREAD.low)) / BYTE_MAX
}

function entropy16(histogram: Float64Array, total: number): number {
  if (!total) return 0
  let value = 0
  for (const count of histogram) {
    if (count) {
      const proportion = count / total
      value -= proportion * Math.log2(proportion)
    }
  }
  return value / Math.log2(ENTROPY_BINS)
}

// WHY: A separable [1,2,1] blur with replicated borders avoids rewarding noise.
function blur(source: Float64Array, { width, height }: Dimensions): Float64Array {
  const temp = new Float64Array(source.length), out = new Float64Array(source.length)
  for (let row = 0; row < height; row++) for (let column = 0; column < width; column++) {
    const base = row * width
    temp[base + column] = (source[base + Math.max(0, column - 1)] + 2 * source[base + column]
      + source[base + Math.min(width - 1, column + 1)]) / BLUR_WEIGHT_SUM
  }
  for (let row = 0; row < height; row++) for (let column = 0; column < width; column++) {
    const base = row * width
    out[base + column] = (temp[Math.max(0, row - 1) * width + column] + 2 * temp[base + column]
      + temp[Math.min(height - 1, row + 1) * width + column]) / BLUR_WEIGHT_SUM
  }
  return out
}

function gradient({ dark, light }: Mattes, { width, height }: Dimensions): number {
  let sum = 0, count = 0
  for (let row = 0; row < height; row++) for (let column = 0; column < width; column++) {
    const base = row * width
    if (column + 1 < width) {
      sum += (Math.abs(dark[base + column] - dark[base + column + 1]) + Math.abs(light[base + column] - light[base + column + 1])) / 2
      count++
    }
    if (row + 1 < height) {
      sum += (Math.abs(dark[base + column] - dark[base + column + width]) + Math.abs(light[base + column] - light[base + column + width])) / 2
      count++
    }
  }
  return count ? sum / count : 0
}

// WHY: Nearly equal-luma colors can still form clear, useful boundaries.
function measureEdges(channels: Mattes[], dimensions: Dimensions) {
  let rawEdge = 0, edge = 0
  for (const { dark, light } of channels) {
    rawEdge += gradient({ dark, light }, dimensions) / RGB_CHANNELS
    edge += gradient({ dark: blur(dark, dimensions), light: blur(light, dimensions) }, dimensions) / RGB_CHANNELS
  }
  return { edge, coherence: clamp((edge + EDGE.smoothing) / (rawEdge + EDGE.smoothing) * EDGE.coherenceGain) }
}

function sample(preview: Preview, { row, column }: { row: number; column: number }) {
  const offset = (row * preview.width + column) * RGBA_CHANNELS
  const { pixels } = preview
  return { red: pixels.readUInt8(offset), green: pixels[offset + 1], blue: pixels[offset + 2], alpha: pixels[offset + RGB_CHANNELS] / BYTE_MAX }
}

// WHY: Premultiplied cell averages let comparison account for both mattes.
function spatialCell(preview: Preview, { left, right, top, bottom }: Crop): number[] {
  let redTotal = 0, greenTotal = 0, blueTotal = 0, alphaTotal = 0
  for (let row = top; row < bottom; row++) for (let column = left; column < right; column++) {
    const { red, green, blue, alpha } = sample(preview, { row, column })
    redTotal += red / BYTE_MAX * alpha
    greenTotal += green / BYTE_MAX * alpha
    blueTotal += blue / BYTE_MAX * alpha
    alphaTotal += alpha
  }
  const count = (right - left) * (bottom - top)
  return [redTotal / count, greenTotal / count, blueTotal / count, alphaTotal / count]
}

function spatialGrid(preview: Preview, crop: Crop): Float64Array {
  const width = crop.right - crop.left, height = crop.bottom - crop.top
  const spatial = new Float64Array(SPATIAL_GRID * SPATIAL_GRID * RGBA_CHANNELS)
  // WHY: A cell smaller than a pixel reuses the nearest existing sample.
  for (let row = 0; row < SPATIAL_GRID; row++) for (let column = 0; column < SPATIAL_GRID; column++) {
    const left = Math.floor(column * width / SPATIAL_GRID), top = Math.floor(row * height / SPATIAL_GRID)
    const right = Math.max(left + 1, Math.floor((column + 1) * width / SPATIAL_GRID))
    const bottom = Math.max(top + 1, Math.floor((row + 1) * height / SPATIAL_GRID))
    const cell = spatialCell(preview, { left: left + crop.left, right: right + crop.left, top: top + crop.top, bottom: bottom + crop.top })
    spatial.set(cell, (row * SPATIAL_GRID + column) * RGBA_CHANNELS)
  }
  return spatial
}

function visibleHistogram() {
  const luma = floatView(BYTE_LEVELS), color = floatView(COLOR_BINS ** RGB_CHANNELS)
  return { luma, color,
    alpha: 0, black: 0, white: 0, shadows: 0, highlights: 0 }
}

function recordVisible(histogram: ReturnType<typeof visibleHistogram>, { pixel, luma }: { pixel: ReturnType<typeof sample>; luma: number }) {
  const { red, green, blue, alpha } = pixel
  histogram.alpha += alpha
  addBin(histogram.luma.view, { bin: luma, weight: alpha })
  if (luma <= LUMA.black) histogram.black += alpha
  if (luma >= LUMA.white) histogram.white += alpha
  // WHY: Smooth ramps avoid a quality cliff at the near-empty thresholds.
  histogram.shadows += clamp((LUMA.shadowEnd - luma) / LUMA.ramp) * alpha
  histogram.highlights += clamp((luma - LUMA.highlightStart) / LUMA.ramp) * alpha
  const colorBin = ((red >> COLOR_BIN_SHIFT) << (2 * COLOR_BIN_BITS))
    | ((green >> COLOR_BIN_SHIFT) << COLOR_BIN_BITS) | (blue >> COLOR_BIN_SHIFT)
  addBin(histogram.color.view, { bin: colorBin, weight: alpha })
}

function recordMattes(histograms: { luma: WritableMattes; bins: WritableMattes }, { luma, alpha }: { luma: number; alpha: number }) {
  const dark = luma / BYTE_MAX * alpha, light = dark + 1 - alpha
  const darkByte = Math.round(dark * BYTE_MAX), lightByte = Math.round(light * BYTE_MAX)
  addBin(histograms.luma.darkView, { bin: darkByte, weight: 1 })
  addBin(histograms.luma.lightView, { bin: lightByte, weight: 1 })
  addBin(histograms.bins.darkView, { bin: darkByte >> ENTROPY_BIN_SHIFT, weight: 1 })
  addBin(histograms.bins.lightView, { bin: lightByte >> ENTROPY_BIN_SHIFT, weight: 1 })
}

function recordChannel(values: WritableMattes, { byte, alpha, histograms, offset }: { byte: number; alpha: number; histograms: WritableMattes; offset: number }) {
  const darkValue = byte / BYTE_MAX * alpha, lightValue = darkValue + 1 - alpha
  values.darkView.setFloat64(offset, darkValue, NATIVE_LITTLE_ENDIAN)
  values.lightView.setFloat64(offset, lightValue, NATIVE_LITTLE_ENDIAN)
  addBin(histograms.darkView, { bin: Math.round(darkValue * BYTE_MAX), weight: 1 })
  addBin(histograms.lightView, { bin: Math.round(lightValue * BYTE_MAX), weight: 1 })
}

function makeChannel(size: number) {
  return { values: mattes(size), histogram: mattes(BYTE_LEVELS) }
}

function collect(preview: Preview, crop: Crop) {
  const width = crop.right - crop.left, height = crop.bottom - crop.top
  const visible = visibleHistogram()
  const histograms = { luma: mattes(BYTE_LEVELS), bins: mattes(ENTROPY_BINS) }
  const size = width * height
  const redChannel = makeChannel(size), greenChannel = makeChannel(size), blueChannel = makeChannel(size)
  for (let row = 0; row < height; row++) for (let column = 0; column < width; column++) {
    const pixel = sample(preview, { row: row + crop.top, column: column + crop.left })
    const { red, green, blue, alpha } = pixel
    const luma = Math.round((LUMA.red * red + LUMA.green * green + LUMA.blue * blue) / BYTE_LEVELS)
    if (alpha) recordVisible(visible, { pixel, luma })
    recordMattes(histograms, { luma, alpha })
    const offset = (row * width + column) * FLOAT_BYTES
    recordChannel(redChannel.values, { byte: red, alpha, histograms: redChannel.histogram, offset })
    recordChannel(greenChannel.values, { byte: green, alpha, histograms: greenChannel.histogram, offset })
    recordChannel(blueChannel.values, { byte: blue, alpha, histograms: blueChannel.histogram, offset })
  }
  return { width, height, visible, histograms, channels: [redChannel, greenChannel, blueChannel] }
}

function rateContent({ visible, width, height }: ReturnType<typeof collect>, edge: number) {
  const coverage = visible.alpha / (width * height)
  const spread = histogramSpread(visible.luma.values, visible.alpha)
  const extreme = visible.alpha ? Math.max(visible.black, visible.white) / visible.alpha : 1
  // WHY: Area normalization preserves the outline of a nearly uniform logo on transparency.
  const visibleEdge = edge / Math.max(EDGE.coverageFloor, Math.sqrt(coverage))
  // WHY: A small clear object should not disappear into the global edge average.
  const negligibleEdge = Math.min(EDGE.negligibleMax, EDGE.negligibleScale / Math.max(width, height))
  const empty = coverage < EMPTY.minCoverage
    || (extreme > EMPTY.extremeFraction && spread <= EMPTY.maxSpreadBins / BYTE_MAX && visibleEdge < negligibleEdge)
  const edgeScore = clamp(edge * Math.max(width, height) * 2)
  const poorExposure = visible.alpha ? Math.max(visible.shadows, visible.highlights) / visible.alpha : 1
  const exposure = clamp(Math.sqrt(coverage / EXPOSURE.targetCoverage)) * (1 - EXPOSURE.penalty * poorExposure)
  // WHY: When every frame is near-empty, favor visible, less extreme candidates.
  const emptyQuality = round(EMPTY.coverage * coverage + EMPTY.tone * (1 - extreme) + EMPTY.spread * spread + EMPTY.edge * edgeScore)
  return { empty, emptyQuality, edgeScore, exposure }
}

function rateDetail({ width, height, histograms, channels }: ReturnType<typeof collect>, { coherence, edgeScore }: { coherence: number; edgeScore: number }) {
  const count = width * height
  const darkSpread = histogramSpread(histograms.luma.dark, count)
  const lightSpread = histogramSpread(histograms.luma.light, count)
  const channelSpread = Math.max(...channels.map(({ histogram }) => histogramSpread(histogram.dark, count)),
    ...channels.map(({ histogram }) => histogramSpread(histogram.light, count)))
  const contrast = clamp(Math.max(darkSpread, lightSpread, channelSpread) / DETAIL.contrastRange)
  const entropy = (entropy16(histograms.bins.dark, count) + entropy16(histograms.bins.light, count)) / 2
  return (DETAIL.contrast * contrast + DETAIL.entropy * entropy + DETAIL.edge * edgeScore) * (DETAIL.base + DETAIL.coherent * coherence * coherence)
}

export function measure(preview: Preview, crop: Crop): Metrics {
  const samples = collect(preview, crop)
  const { visible, channels } = samples
  const color = visible.color.values
  const histogram = visible.alpha ? color.map(count => count / visible.alpha) : color
  const spatial = spatialGrid(preview, crop)
  const { edge, coherence } = measureEdges(channels.map(({ values }) => values), samples)
  const { edgeScore, empty, emptyQuality, exposure } = rateContent(samples, edge)
  const sharpness = edgeScore * coherence * coherence
  const detail = rateDetail(samples, { coherence, edgeScore })
  return { empty, emptyQuality, histogram, spatial, sharpness: round(sharpness), detail: round(detail), exposure: round(exposure) }
}
