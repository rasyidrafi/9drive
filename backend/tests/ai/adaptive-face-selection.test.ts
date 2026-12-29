import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { selectAdaptiveFaceCandidates } from '../../src/modules/ai/frame-face-selection.js'
import { selectFrames } from '../../src/modules/ai/frame-selection.js'
import {
  faceResponseBytes,
  fitAdaptiveFaceCandidates,
  MAX_FACE_BINARY_BYTES,
  MAX_FACE_FRAME_BYTES,
  MAX_FACE_RESPONSE_BYTES,
  withinBudgets,
} from '../../src/modules/ai/frame-wire.js'
import type { Frame } from '../../src/modules/media-frames/sample.js'

function canvas(timestampMs: number, value: number, width = 64, height = 64): Frame {
  return {
    width,
    height,
    timestampMs,
    time: timestampMs / 1000,
    rgba: Buffer.alloc(width * height * 4, Buffer.from([value, value, value, 255])),
  }
}

function adaptive(frames: Frame[], options: { video: boolean; reachableDisplays?: number }) {
  return selectFrames(frames, {
    task: 'face.analysis',
    adaptiveFace: true,
    ...options,
    signal: new AbortController().signal,
  })
}

function encoded(index: number, bytes: number, timestampMs: number, priority = index) {
  return { encoded: Buffer.alloc(bytes), index, timestampMs, priority }
}

test('short animations retain every exact-distinct displayed canvas in presentation order', async () => {
  const selected = await adaptive([
    canvas(300, 30),
    canvas(100, 10),
    canvas(200, 20),
    canvas(50, 10),
    canvas(150, 20, 32, 128),
  ], { video: false, reachableDisplays: 5 })

  assert.deepEqual(selected.map(({ timestampMs }) => timestampMs), [50, 150, 200, 300])
})

test('reachable display count selects the short path before exact deduplication', async () => {
  const frames = Array.from({ length: 13 }, (_, index) => canvas(index * 100, index))
  const selected = await adaptive(frames, { video: false, reachableDisplays: 13 })

  // All-dark canvases trigger the existing exposure fallback for long media.
  assert.equal(selected.length, 1)
  assert.equal(selected[0].timestampMs, 0)
})

test('exact duplicates are removed before ranking every adaptive input', () => {
  const frames = Array.from({ length: 13 }, (_, index) => {
    const original = canvas(index * 100, 50 + index * 10)
    return { original, preview: original, index }
  })
  frames[12] = { ...frames[12], original: frames[0].original, preview: frames[0].preview }

  const selected = selectAdaptiveFaceCandidates(frames, { video: true })

  assert.ok(selected.some(({ index }) => index === 0))
  assert.ok(!selected.some(({ index }) => index === 12))
})

test('adaptive video selects at most eight but delivers them chronologically', async () => {
  const frames = Array.from({ length: 16 }, (_, index) => canvas(index * 100, 50 + index * 10)).reverse()
  const selected = await adaptive(frames, { video: true })
  const timestamps = selected.map(({ timestampMs }) => timestampMs)

  assert.equal(selected.length, 8)
  assert.deepEqual(timestamps, [...timestamps].sort((left, right) => left - right))
})

test('wire fit enforces binary boundary and matches the input route JSON body size', () => {
  const boundary = [
    encoded(0, MAX_FACE_FRAME_BYTES, 0),
    encoded(1, MAX_FACE_FRAME_BYTES, 250),
    encoded(2, MAX_FACE_FRAME_BYTES, 500),
    encoded(3, MAX_FACE_FRAME_BYTES, 750),
    encoded(4, MAX_FACE_BINARY_BYTES - 4 * MAX_FACE_FRAME_BYTES, 1000),
  ]
  const fitted = fitAdaptiveFaceCandidates(boundary, {
    maxFrames: 12,
    timelineStartMs: 0,
    timelineEndMs: 1000,
  })

  assert.equal(fitted.length, 5)
  assert.equal(fitted.reduce((total, frame) => total + frame.encoded.length, 0), MAX_FACE_BINARY_BYTES)
  assert.ok(withinBudgets(fitted))
  const actualRouteBody = Buffer.from(JSON.stringify({ frames: fitted.map(({ encoded: bytes }) => bytes.toString('base64')) }))
  assert.equal(faceResponseBytes(fitted.map(({ encoded: bytes }) => bytes)), actualRouteBody.byteLength)
  assert.ok(actualRouteBody.byteLength <= MAX_FACE_RESPONSE_BYTES)

  const overLimit = [...boundary.slice(0, 4), encoded(4, MAX_FACE_BINARY_BYTES - 4 * MAX_FACE_FRAME_BYTES + 1, 1000)]
  const reduced = fitAdaptiveFaceCandidates(overLimit, {
    maxFrames: 12,
    timelineStartMs: 0,
    timelineEndMs: 1000,
  })
  assert.equal(reduced.length, 4)
  assert.ok(reduced.reduce((total, frame) => total + frame.encoded.length, 0) <= MAX_FACE_BINARY_BYTES)
})

test('fit maximizes count, then quartiles, span, and selector priority', () => {
  const candidates = Array.from({ length: 5 }, (_, index) => encoded(index, 1_800_000, index * 250))
  const fitted = fitAdaptiveFaceCandidates(candidates, {
    maxFrames: 8,
    timelineStartMs: 0,
    timelineEndMs: 1000,
  })

  assert.deepEqual(fitted.map(({ index }) => index), [0, 1, 2, 4])
})

test('lower-ranked candidates replace the selected set only when its bytes do not fit', () => {
  const selected = Array.from({ length: 8 }, (_, index) => encoded(index, 100, index * 10))
  const lowerRanked = encoded(8, 100, 1000, 8)
  const fitted = fitAdaptiveFaceCandidates([...selected, lowerRanked], {
    maxFrames: 8,
    timelineStartMs: 0,
    timelineEndMs: 1000,
  })

  assert.deepEqual(fitted.map(({ index }) => index), selected.map(({ index }) => index))

  const bytePressure = [
    ...selected.map((candidate) => ({ ...candidate, encoded: Buffer.alloc(1_800_000) })),
    { ...lowerRanked, encoded: Buffer.alloc(100) },
  ]
  const replacement = fitAdaptiveFaceCandidates(bytePressure, {
    maxFrames: 8,
    timelineStartMs: 0,
    timelineEndMs: 1000,
  })
  assert.ok(replacement.some(({ index }) => index === lowerRanked.index))
})

test('oversized frames are rejected and no fitting candidate returns a thumbnail size error', () => {
  assert.equal(withinBudgets([encoded(0, MAX_FACE_FRAME_BYTES + 1, 0)]), false)
  assert.throws(
    () => fitAdaptiveFaceCandidates([encoded(0, MAX_FACE_FRAME_BYTES + 1, 0)], {
      maxFrames: 8,
      timelineStartMs: 0,
      timelineEndMs: 0,
    }),
    { status: 413, code: 'THUMBNAIL_TOO_LARGE' },
  )
})
