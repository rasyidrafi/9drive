import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { selectFrames } from '../../src/modules/ai/frame-selection.js'
import { frameDigest } from '../../src/modules/ai/input-rendition.js'
import type { Frame } from '../../src/modules/media-frames/sample.js'

const WIDTH = 192
const HEIGHT = 128

function canvas(timestampMs: number, value: number): Frame {
  const rgba = Buffer.alloc(WIDTH * HEIGHT * 4, Buffer.from([value, value, value, 255]))
  return { width: WIDTH, height: HEIGHT, timestampMs, time: 0, rgba }
}

function subject(timestampMs: number, { x, contrast }: { x: number; contrast: number }): Frame {
  const frame = canvas(timestampMs, 110)
  for (let row = 48; row < 64; row++) {
    for (let col = x; col < x + 16; col++) {
      const offset = (row * WIDTH + col) * 4
      const value = 110 + (col % 4 < 2 ? -contrast : contrast)
      frame.rgba.fill(value, offset, offset + 3)
    }
  }
  return frame
}

function render(frames: Frame[], singleFrame = false) {
  return selectFrames(frames, { task: 'face.analysis', video: true, adaptiveFace: !singleFrame, signal: new AbortController().signal, singleFrame })
}

test('small moving subject and a scene cut survive dedupe against a static background', async () => {
  const frames = [canvas(0, 0), canvas(100, 110), subject(800, { x: 48, contrast: 70 }),
    subject(1200, { x: 48, contrast: 70 }), subject(1600, { x: 96, contrast: 70 }), canvas(2400, 185)]
  const selected = await render(frames)
  assert.deepEqual(selected.map(({ timestampMs }) => timestampMs), [100, 800, 1600, 2400])
  assert.deepEqual(await render(frames), selected)
  assert.equal(new Set(selected.map(({ encoded }) => frameDigest(encoded))).size, selected.length)
})

test('adaptive selection keeps distinct exposed frames while excluding black and white frames', async () => {
  const frames = [canvas(0, 0), subject(100, { x: 48, contrast: 8 }),
    subject(120, { x: 64, contrast: 70 }), canvas(600, 255),
    subject(1000, { x: 96, contrast: 65 }), subject(2000, { x: 112, contrast: 60 }), canvas(3000, 175)]
  const selected = await render(frames)
  assert.deepEqual(selected.map(({ timestampMs }) => timestampMs), [100, 120, 1000, 2000, 3000])
  const single = await render(frames, true)
  assert.equal(single.length, 1)
  assert.ok(selected.some(frame => frame.encoded.equals(single[0].encoded)))
})
