import { previewEdge, maxSamples } from './timeline.js'
import type { Frame } from './types.js'

// Scoring is deliberately independent of the decoder and encoder. All analysis is
// on at most 96x96 pixels; source previews and the number of samples are bounded
// by the renderer contract. The bins, thresholds and rounding below are fixed so
// the same input does not depend on platform-specific image libraries.
const PREVIEW_EDGE = 96
const SPATIAL_GRID = 4
const round = (n: number) => Math.round(n * 1_000_000) / 1_000_000
const clamp = (n: number) => Math.max(0, Math.min(1, n))

type Preview = {
  frame: Frame
  width: number
  height: number
  // Unassociated color. RGB is zero wherever alpha is zero.
  r: Uint8Array
  g: Uint8Array
  b: Uint8Array
  a: Uint8Array
}

type Crop = { left: number; top: number; right: number; bottom: number }
type Metrics = {
  preview: Preview
  empty: boolean
  emptyQuality: number
  histogram: Float64Array
  spatial: Float64Array
  sharpness: number
  detail: number
  exposure: number
}

function valid(frame: Frame): boolean {
  return frame != null && Buffer.isBuffer(frame.rgba)
    && Number.isInteger(frame.width) && frame.width > 0 && frame.width <= previewEdge
    && Number.isInteger(frame.height) && frame.height > 0 && frame.height <= previewEdge
    && frame.rgba.length === frame.width * frame.height * 4
    && Number.isFinite(frame.time) && frame.time >= 0 && frame.time <= 1
}

/** Box reduction in premultiplied alpha; invisible RGB cannot contaminate a pixel. */
function preview(frame: Frame): Preview {
  const scale = Math.min(1, PREVIEW_EDGE / Math.max(frame.width, frame.height))
  const width = Math.max(1, Math.floor(frame.width * scale))
  const height = Math.max(1, Math.floor(frame.height * scale))
  const length = width * height
  const r = new Uint8Array(length), g = new Uint8Array(length)
  const b = new Uint8Array(length), a = new Uint8Array(length)
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor(y * frame.height / height)
    const y1 = Math.floor((y + 1) * frame.height / height)
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor(x * frame.width / width)
      const x1 = Math.floor((x + 1) * frame.width / width)
      let alpha = 0, red = 0, green = 0, blue = 0
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const i = (sy * frame.width + sx) * 4
          const weight = frame.rgba[i + 3]
          alpha += weight
          red += frame.rgba[i] * weight
          green += frame.rgba[i + 1] * weight
          blue += frame.rgba[i + 2] * weight
        }
      }
      const i = y * width + x
      a[i] = Math.round(alpha / ((x1 - x0) * (y1 - y0)))
      if (a[i] && alpha) {
        r[i] = Math.round(red / alpha)
        g[i] = Math.round(green / alpha)
        b[i] = Math.round(blue / alpha)
      }
    }
  }
  return { frame, width, height, r, g, b, a }
}

// A bar must be consistently near opaque black or opaque white across *every*
// frame and a full row/column. Transparent margins may be an intentional
// canvas and must count toward alpha coverage; they are not assumed to be bars.
// Only matching opposing strips are removed, at most a quarter per side.
function stableBar(previews: Preview[], position: number, row: boolean): number {
  let kind = -1
  for (const p of previews) {
    const count = row ? p.width : p.height
    for (let n = 0; n < count; n++) {
      const i = row ? position * p.width + n : n * p.width + position
      let pixelKind = -1
      if (p.a[i] >= 250 && p.r[i] <= 12 && p.g[i] <= 12 && p.b[i] <= 12) pixelKind = 1
      else if (p.a[i] >= 250 && p.r[i] >= 243 && p.g[i] >= 243 && p.b[i] >= 243) pixelKind = 2
      if (pixelKind < 0 || (kind >= 0 && pixelKind !== kind)) return -1
      kind = pixelKind
    }
  }
  return kind
}

function commonCrop(previews: Preview[]): Crop | null {
  const { width, height } = previews[0]
  const crop = { left: 0, top: 0, right: width, bottom: height }
  if (previews.some(p => p.width !== width || p.height !== height)) return null
  if (previews.length < 2) return crop

  function strips(size: number, row: boolean): [number, number] {
    if (size < 8) return [0, 0]
    const kind = stableBar(previews, 0, row)
    if (kind < 0 || stableBar(previews, size - 1, row) !== kind) return [0, 0]
    let start = 0, end = 0
    const limit = Math.floor(size / 4)
    while (start < limit && stableBar(previews, start, row) === kind) start++
    while (end < limit && stableBar(previews, size - 1 - end, row) === kind) end++
    return [start, end]
  }
  const [top, bottom] = strips(height, true)
  const [left, right] = strips(width, false)
  return { left, top, right: width - right, bottom: height - bottom }
}

function percentile(histogram: Float64Array, fraction: number, total: number): number {
  if (total <= 0) return 0
  let sum = 0
  for (let i = 0; i < histogram.length; i++) {
    sum += histogram[i]
    if (sum >= total * fraction) return i
  }
  return histogram.length - 1
}

function entropy16(histogram: Float64Array, total: number): number {
  if (!total) return 0
  let value = 0
  for (const count of histogram) {
    if (count) {
      const p = count / total
      value -= p * Math.log2(p)
    }
  }
  return value / 4 // 16 fixed bins: maximum entropy is four bits.
}

// Separable 3x3 [1,2,1] filter, with replicated borders. Unlike a raw pixel
// gradient, the resulting edges do not reward high-frequency noise by itself.
function blur(source: Float64Array, width: number, height: number): Float64Array {
  const temp = new Float64Array(source.length), out = new Float64Array(source.length)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = y * width + x
    temp[i] = (source[y * width + Math.max(0, x - 1)] + 2 * source[i]
      + source[y * width + Math.min(width - 1, x + 1)]) / 4
  }
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = y * width + x
    out[i] = (temp[Math.max(0, y - 1) * width + x] + 2 * temp[i]
      + temp[Math.min(height - 1, y + 1) * width + x]) / 4
  }
  return out
}

function gradient(dark: Float64Array, light: Float64Array, width: number, height: number): number {
  let sum = 0, count = 0
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = y * width + x
    if (x + 1 < width) {
      sum += (Math.abs(dark[i] - dark[i + 1]) + Math.abs(light[i] - light[i + 1])) / 2
      count++
    }
    if (y + 1 < height) {
      sum += (Math.abs(dark[i] - dark[i + width]) + Math.abs(light[i] - light[i + width])) / 2
      count++
    }
  }
  return count ? sum / count : 0
}

function measure(p: Preview, crop: Crop): Metrics {
  const width = crop.right - crop.left, height = crop.bottom - crop.top
  const count = width * height
  const colorHistogram = new Float64Array(64) // 4 bins per sRGB channel
  const visibleLuma = new Float64Array(256)
  const darkLuma = new Float64Array(256), lightLuma = new Float64Array(256)
  const darkBins = new Float64Array(16), lightBins = new Float64Array(16)
  const dark = Array.from({ length: 3 }, () => new Float64Array(count))
  const light = Array.from({ length: 3 }, () => new Float64Array(count))
  const channels = Array.from({ length: 6 }, () => new Float64Array(256))
  const spatial = new Float64Array(SPATIAL_GRID * SPATIAL_GRID * 4)
  let alphaTotal = 0, black = 0, white = 0, shadows = 0, highlights = 0

  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y + crop.top) * p.width + x + crop.left
    const alpha = p.a[i] / 255
    // Fixed integer approximation to sRGB luma, rounded to an 8-bit bin.
    const luma = Math.round((54 * p.r[i] + 183 * p.g[i] + 19 * p.b[i]) / 256)
    if (alpha) {
      alphaTotal += alpha
      visibleLuma[luma] += alpha
      if (luma <= 16) black += alpha
      if (luma >= 239) white += alpha
      // Smooth exposure penalties avoid an arbitrary quality cliff at the
      // hard near-empty thresholds of 16 and 239.
      shadows += clamp((32 - luma) / 32) * alpha
      highlights += clamp((luma - 223) / 32) * alpha
      colorHistogram[((p.r[i] >> 6) << 4) | ((p.g[i] >> 6) << 2) | (p.b[i] >> 6)] += alpha
    }
    const local = y * width + x
    const darkValue = luma / 255 * alpha, lightValue = darkValue + 1 - alpha
    const d = Math.round(darkValue * 255), l = Math.round(lightValue * 255)
    darkLuma[d]++; lightLuma[l]++
    darkBins[d >> 4]++; lightBins[l >> 4]++
    const rgb = [p.r[i], p.g[i], p.b[i]]
    for (let c = 0; c < 3; c++) {
      dark[c][local] = rgb[c] / 255 * alpha
      light[c][local] = dark[c][local] + 1 - alpha
      channels[c][Math.round(dark[c][local] * 255)]++
      channels[c + 3][Math.round(light[c][local] * 255)]++
    }
  }
  if (alphaTotal) for (let i = 0; i < colorHistogram.length; i++) colorHistogram[i] /= alphaTotal

  // A fixed 4x4 grid of mean premultiplied RGB and alpha, compared on both
  // backgrounds. For dimensions below four, use the nearest existing pixel.
  for (let gy = 0; gy < SPATIAL_GRID; gy++) for (let gx = 0; gx < SPATIAL_GRID; gx++) {
    const x0 = Math.floor(gx * width / SPATIAL_GRID), y0 = Math.floor(gy * height / SPATIAL_GRID)
    const x1 = Math.max(x0 + 1, Math.floor((gx + 1) * width / SPATIAL_GRID))
    const y1 = Math.max(y0 + 1, Math.floor((gy + 1) * height / SPATIAL_GRID))
    const base = (gy * SPATIAL_GRID + gx) * 4
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const i = (y + crop.top) * p.width + x + crop.left
      const a = p.a[i] / 255
      spatial[base] += p.r[i] / 255 * a
      spatial[base + 1] += p.g[i] / 255 * a
      spatial[base + 2] += p.b[i] / 255 * a
      spatial[base + 3] += a
    }
    const cellCount = (x1 - x0) * (y1 - y0)
    for (let k = 0; k < 4; k++) spatial[base + k] /= cellCount
  }

  const coverage = alphaTotal / count
  // Include chromatic boundaries: two saturated colors can have nearly equal
  // luminance yet form a clear, useful scene.
  let rawEdge = 0, edge = 0
  for (let c = 0; c < 3; c++) {
    rawEdge += gradient(dark[c], light[c], width, height) / 3
    edge += gradient(blur(dark[c], width, height), blur(light[c], width, height), width, height) / 3
  }
  const coherence = clamp((edge + 0.001) / (rawEdge + 0.001) * 1.8)
  // Normalize the outline of transparent shapes by their area, so a white or
  // black logo isn't called an empty frame merely because its visible pixels
  // all have the same luminance.
  const visibleEdge = edge / Math.max(0.1, Math.sqrt(coverage))
  const spread = (percentile(visibleLuma, 0.95, alphaTotal) - percentile(visibleLuma, 0.05, alphaTotal)) / 255
  const extreme = alphaTotal ? Math.max(black, white) / alphaTotal : 1
  // Scale the negligible-edge threshold with image size: a small but clear
  // object in a large canvas should not disappear into the global average.
  const negligibleEdge = Math.min(0.0025, 0.1 / Math.max(width, height))
  const empty = coverage < 0.02 || (extreme > 0.98 && spread <= 8 / 255 && visibleEdge < negligibleEdge)

  const darkSpread = (percentile(darkLuma, 0.95, count) - percentile(darkLuma, 0.05, count)) / 255
  const lightSpread = (percentile(lightLuma, 0.95, count) - percentile(lightLuma, 0.05, count)) / 255
  const channelSpread = Math.max(...channels.map(h => (percentile(h, 0.95, count) - percentile(h, 0.05, count)) / 255))
  const contrast = clamp(Math.max(darkSpread, lightSpread, channelSpread) / 0.7)
  const entropy = (entropy16(darkBins, count) + entropy16(lightBins, count)) / 2
  const edgeScore = clamp(edge * Math.max(width, height) * 2)
  const sharpness = edgeScore * coherence * coherence
  const detail = (0.6 * contrast + 0.15 * entropy + 0.25 * edgeScore) * (0.35 + 0.65 * coherence * coherence)
  const poorExposure = alphaTotal ? Math.max(shadows, highlights) / alphaTotal : 1
  const exposure = clamp(Math.sqrt(coverage / 0.6)) * (1 - 0.3 * poorExposure)
  // All-empty fallback: favor a visible, less extreme result even when many
  // indistinguishable transparent or black candidates repeat in the timeline.
  const emptyQuality = round(0.5 * coverage + 0.2 * (1 - extreme) + 0.15 * spread + 0.15 * edgeScore)
  return { preview: p, empty, emptyQuality, histogram: colorHistogram, spatial,
    sharpness: round(sharpness), detail: round(detail), exposure: round(exposure) }
}

function comparison(a: Metrics, b: Metrics): { similarity: number; duplicate: boolean } {
  let histogram = 0, difference = 0
  for (let i = 0; i < a.histogram.length; i++) histogram += Math.min(a.histogram[i], b.histogram[i])
  for (let i = 0; i < a.spatial.length; i += 4) {
    const alphaDifference = a.spatial[i + 3] - b.spatial[i + 3]
    for (let c = 0; c < 3; c++) {
      const channelDifference = a.spatial[i + c] - b.spatial[i + c]
      // First term is the black matte; second is the white matte.
      difference += (Math.abs(channelDifference) + Math.abs(alphaDifference - channelDifference)) / 2
    }
  }
  difference /= SPATIAL_GRID * SPATIAL_GRID * 3
  return {
    similarity: round(0.55 * histogram + 0.45 * clamp(1 - difference / 0.3)),
    duplicate: histogram >= 0.9 && difference <= 0.04,
  }
}

/** Approximate temporal coverage with Voronoi intervals, splitting equal times. */
function timeWeights(metrics: Metrics[]): number[] {
  const times = [...new Set(metrics.map(m => m.preview.frame.time))].sort((a, b) => a - b)
  const weights = new Map<number, number>()
  for (let i = 0; i < times.length; i++) {
    const left = i ? (times[i - 1] + times[i]) / 2 : 0
    const right = i + 1 < times.length ? (times[i] + times[i + 1]) / 2 : 1
    const duplicates = metrics.filter(m => m.preview.frame.time === times[i]).length
    weights.set(times[i], (right - left) / duplicates)
  }
  return metrics.map(m => weights.get(m.preview.frame.time)!)
}

/**
 * Rank viable samples without modifying or re-decoding them. Invalid candidates are
 * ignored; no valid candidate, or more than the renderer's eight-candidate
 * budget, is a caller error. A valid uniform frame is always a valid result.
 */
export function rankFrames(frames: readonly Frame[]) {
  const candidates = frames.filter(valid)
  if (!candidates.length) throw new RangeError('No valid frame candidates')
  if (candidates.length > maxSamples) throw new RangeError('Too many frame candidates')
  const previews = candidates.map(preview)
  const crop = commonCrop(previews)
  const metrics = previews.map(p => measure(p, crop ?? { left: 0, top: 0, right: p.width, bottom: p.height }))
  const viable = metrics.map((m, i) => m.empty ? -1 : i).filter(i => i >= 0)
  // If all frames are near-empty, rank all of them rather than inventing a
  // frame or forcing a retry. Otherwise empty frames cannot beat viable ones.
  const eligible = viable.length ? viable : metrics.map((_, i) => i)
  const weights = timeWeights(metrics)
  const similarities = metrics.map(() => new Float64Array(metrics.length))
  const parent = metrics.map((_, i) => i)
  const root = (i: number): number => {
    while (parent[i] !== i) i = parent[i]
    return i
  }
  for (let i = 0; i < eligible.length; i++) for (let j = i + 1; j < eligible.length; j++) {
    const a = eligible[i], b = eligible[j]
    const result = comparison(metrics[a], metrics[b])
    similarities[a][b] = similarities[b][a] = result.similarity
    if (result.duplicate) parent[root(a)] = root(b)
  }
  const groups = new Map<number, number[]>()
  for (const i of eligible) {
    const key = root(i), members = groups.get(key) ?? []
    members.push(i); groups.set(key, members)
  }

  function representation(index: number): number {
    let weighted = 0, total = 0
    for (const members of groups.values()) {
      const others = members.filter(i => i !== index)
      if (!others.length) continue
      // No group can contribute more than 35% of the timeline, irrespective
      // of how often a title card or frozen overlay was sampled.
      const weight = Math.min(0.35, others.reduce((sum, i) => sum + weights[i], 0))
      const similarity = others.reduce((sum, i) => sum + similarities[index][i], 0) / others.length
      weighted += weight * similarity
      total += weight
    }
    return round(total ? weighted / total : 0.5)
  }

  return eligible.map(i => {
    const m = metrics[i], time = m.preview.frame.time
    const centrality = 1 - 2 * Math.abs(time - 0.5)
    const score = round(0.35 * representation(i) + 0.25 * m.sharpness + 0.20 * m.detail
      + 0.15 * m.exposure + 0.05 * centrality)
    // Decimal timestamps symmetric around the midpoint should tie despite
    // sub-ULP binary floating-point differences (e.g. 0.3 versus 0.7).
    const distance = Math.round(Math.abs(time - 0.5) * 1e12) / 1e12
    return { frame: m.preview.frame, group: root(i), score, distance, quality: viable.length ? 0 : m.emptyQuality }
  }).sort((a, b) => b.quality - a.quality || b.score - a.score || a.distance - b.distance || a.frame.time - b.frame.time)
    .map(({ frame, group, score }) => ({ frame, group, score }))
}
