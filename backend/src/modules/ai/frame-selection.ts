import sharp from 'sharp'
import { rankFrames } from '../media-frames/frame-score.js'
import type { Frame } from '../media-frames/sample.js'

function pixels(frame: Frame) {
  return sharp(frame.rgba, { raw: { width: frame.width, height: frame.height, channels: 4 } })
}

async function preview(frame: Frame): Promise<Frame> {
  if (Math.max(frame.width, frame.height) <= 384) return frame
  const { data, info } = await pixels(frame).resize(384, 384, { fit: 'inside' }).raw()
    .timeout({ seconds: 5 }).toBuffer({ resolveWithObject: true })
  return { rgba: data, width: info.width, height: info.height, time: frame.time }
}

// Compare colour as well as luminance. For OCR retain even local edits (a
// changed digit may be invisible in the ranking preview).
function duplicate(a: Frame, b: Frame, exact: boolean) {
  if (a.width !== b.width || a.height !== b.height) return false
  if (exact) return a.rgba.equals(b.rgba)
  let difference = 0
  const limit = a.rgba.length * 2
  for (let i = 0; i < a.rgba.length; i++) {
    difference += Math.abs(a.rgba[i] - b.rgba[i])
    if (difference > limit) return false
  }
  return true
}

export async function selectFrames(frames: Frame[], task: string, video: boolean, signal: AbortSignal, singleFrame = false) {
  const small: Frame[] = []
  for (const frame of frames) {
    signal.throwIfAborted()
    small.push(await preview(frame))
  }
  // Video starts at the first sample and favours coverage, not poster appeal.
  const order = video ? frames.map((_, i) => i) : rankFrames(small).map(row => small.indexOf(row.frame))
  const selected: number[] = []
  const exact = task === 'image.ocr'
  const compare = exact ? frames : small
  const span = frames.at(-1)!.time - frames[0].time
  const distance = (i: number, j: number) => span > 0
    ? Math.abs(frames[i].time - frames[j].time) / span : Math.abs(i - j) / frames.length
  while (selected.length < (singleFrame || task === 'image.caption' ? 1 : 4)) {
    let best = -1, score = -Infinity
    for (const [rank, i] of order.entries()) {
      if (selected.some(j => duplicate(compare[i], compare[j], exact))) continue
      const spacing = selected.length ? Math.min(...selected.map(j => distance(i, j))) : 0
      const value = spacing - (video ? 0 : rank / (2 * frames.length))
      if (value > score) { best = i; score = value }
    }
    if (best < 0) break
    selected.push(best)
  }
  const output: Buffer[] = []
  for (const i of selected.sort((a, b) => a - b)) {
    signal.throwIfAborted()
    const encoded = await pixels(frames[i]).webp({ quality: 75 }).timeout({ seconds: 5 }).toBuffer()
    if (!output.some(bytes => bytes.equals(encoded))) output.push(encoded)
  }
  return output
}
