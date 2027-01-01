import { describe, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BudgetExceeded } from '../src/modules/media-frames/budget.js'
import { describeFaceFrame } from '../src/modules/media-frames/face-events.js'
import { sampleVideo } from '../src/modules/media-frames/sample.js'
import { videoFrames } from '../src/modules/media-frames/video-reader.js'
import { MediaWorkerError } from '../src/modules/media-renderer/types.js'

const PALETTE = [
  [210, 85, 45],
  [20, 150, 190],
  [180, 60, 120],
  [80, 60, 220],
  [250, 250, 250],
  [10, 10, 10],
  [112, 112, 112],
  [235, 205, 35],
  [40, 208, 90],
  [208, 40, 168],
  [240, 150, 30],
  [20, 200, 200],
  [128, 0, 128],
  [255, 0, 0],
  [0, 255, 0],
  [0, 0, 255],
]

function rgba(
  width: number,
  height: number,
  key = 0,
  { checker = 2 }: { checker?: number } = {},
): Buffer {
  const output = Buffer.alloc(width * height * 4)
  const first = PALETTE[key % PALETTE.length] ?? PALETTE[0]!
  const second = PALETTE[(key * 3 + 1) % PALETTE.length] ?? PALETTE[1]!
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const even = (Math.floor(x / checker) + Math.floor(y / checker) + key) % 2 === 0
      const color = even ? first : second
      const offset = (y * width + x) * 4
      output[offset] = color[0]!
      output[offset + 1] = color[1]!
      output[offset + 2] = color[2]!
      output[offset + 3] = 255
    }
  }
  return output
}

const HELPER_PRELUDE = `
const PALETTE = ${JSON.stringify(PALETTE)}
function rgba(width, height, key = 0, checker = 2) {
  const output = Buffer.alloc(width * height * 4)
  const first = PALETTE[key % PALETTE.length]
  const second = PALETTE[(key * 3 + 1) % PALETTE.length]
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const even = (Math.floor(x / checker) + Math.floor(y / checker) + key) % 2 === 0
      const color = even ? first : second
      const offset = (y * width + x) * 4
      output[offset] = color[0]
      output[offset + 1] = color[1]
      output[offset + 2] = color[2]
      output[offset + 3] = 255
    }
  }
  return output
}
function observation(ordinal, region, width, height, time, timestampMs, short, low) {
  return Buffer.concat([
    Buffer.from('O ' + ordinal + ' ' + region + ' ' + width + ' ' + height + ' ' + time + ' ' + timestampMs + ' ' + short + '\\n'),
    low,
  ])
}
function detailed(width, height, time, timestampMs, bytes) {
  return Buffer.concat([
    Buffer.from('F ' + width + ' ' + height + ' ' + time + ' ' + timestampMs + '\\n'),
    bytes,
  ])
}
async function decision() {
  const byte = await input(1)
  return byte[0]
}
`

async function fixture(body?: (dir: string) => string) {
  const dir = await mkdtemp(join(tmpdir(), 'video-events-'))
  const previousPath = process.env.PATH
  process.env.PATH = dir
  onTestFinished(async () => {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
    await rm(dir, { recursive: true, force: true })
  })
  if (body) {
    const source = `#!${process.execPath}
'use strict'
const fs = require('node:fs')
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const out = data => new Promise((resolve, reject) => process.stdout.write(data, error => error ? reject(error) : resolve()))
const chunks = process.stdin[Symbol.asyncIterator]()
let buffered = Buffer.alloc(0)
async function input(size) {
  while (buffered.length < size) {
    const next = await chunks.next()
    if (next.done) throw Error('unexpected input EOF')
    buffered = Buffer.concat([buffered, next.value])
  }
  const result = buffered.subarray(0, size)
  buffered = buffered.subarray(size)
  return result
}
function check(value) { if (!value) throw Error('fixture check failed') }
${HELPER_PRELUDE}
;(async () => { ${body ? body(dir) : ''} })().catch(() => { process.exitCode = 23 }).finally(() => process.stdin.destroy())
`
    await writeFile(join(dir, '9drive-video'), source, { mode: 0o755 })
  }
  return dir
}

function eventOptions(overrides: Record<string, unknown> = {}) {
  return {
    total: 64,
    adaptiveFace: true,
    faceSampling: 'events-v1' as const,
    signal: new AbortController().signal,
    read: async () => Buffer.alloc(1),
    ...overrides,
  }
}

test('fragmented observations, decisions, detailed frames and ranges round trip', async () => {
  const low = rgba(2, 2, 0)
  await fixture(() => `
    check(process.argv.length === 5 && process.argv[2] === '64' && process.argv[3] === '1536' && process.argv[4] === 'face-events-v1')
    await out('V'); await pause(3); await out(' 1\\n')
    await out('R 2 5\\n')
    check((await input(5)).equals(Buffer.from([2, 3, 4, 5, 6])))
    const low = rgba(2, 2, 0)
    const lowHeader = Buffer.from('O 0 0 2 2 0.25 1000 0\\n')
    await out(lowHeader.subarray(0, 4)); await pause(3)
    await out(Buffer.concat([lowHeader.subarray(4), low.subarray(0, 5)])); await pause(3)
    await out(low.subarray(5))
    check((await decision()) === 1)
    await out('D '); await pause(3); await out('320x180\\n')
    const detail = rgba(4, 4, 0)
    const frameHeader = Buffer.from('F 4 4 0.25 1000\\n')
    await out(frameHeader.subarray(0, 3)); await pause(3)
    await out(Buffer.concat([frameHeader.subarray(3), detail.subarray(0, 7)])); await pause(3)
    await out(detail.subarray(7))
    await out(observation(1, 0, 2, 2, 0.25, 1000, 0, low))
    check((await decision()) === 0)
  `)
  const dimensions: Array<{ width: number; height: number }> = []
  const ranges: number[][] = []
  const frames = await videoFrames({
    ...eventOptions({ edge: 1536 }),
    onDimensions: (value) => dimensions.push(value),
    read: async ({ start, end, total }) => {
      ranges.push([start, end, total])
      return Buffer.from([2, 3, 4, 5, 6])
    },
  })
  assert.deepEqual(ranges, [[2, 6, 64]])
  assert.deepEqual(dimensions, [{ width: 320, height: 180 }])
  assert.equal(frames.length, 1)
  const frame = frames[0]!
  const expectedDetail = rgba(4, 4, 0)
  assert.deepEqual(frame.rgba, expectedDetail)
  assert.equal(frame.width, 4)
  assert.equal(frame.height, 4)
  assert.equal(frame.time, 0.25)
  assert.equal(frame.timestampMs, 1000)
  const metadata = frame.faceSampling
  assert.ok(metadata)
  assert.equal(metadata.mode, 'events-v1')
  assert.equal(metadata.candidateId, 'face-proposal-1')
  assert.equal(metadata.ordinal, 0)
  assert.equal(metadata.timestampMs, 1000)
  assert.equal(metadata.durationMs, 0)
  assert.equal(metadata.regionId, '0')
  assert.equal(metadata.action, 'promote')
  assert.equal(metadata.reason, 'opening')
  assert.equal(metadata.importance, 0.7)
  assert.equal(metadata.quality, describeFaceFrame({ rgba: low, width: 2, height: 2 }).quality)
  assert.deepEqual(metadata.descriptor, describeFaceFrame({ rgba: low, width: 2, height: 2 }))
  assert.equal(metadata.eventId, 1)
  assert.equal(metadata.eventKind, 'opening')
  assert.equal(metadata.stateId, 1)
  assert.equal(metadata.previousStateId, null)
  assert.equal(metadata.segmentId, 0)
  assert.equal(metadata.aba, false)
  assert.equal(metadata.matchedEventId, null)
  assert.equal(metadata.matchedStateId, null)
  assert.equal(metadata.matchedTimestampMs, null)
  assert.equal(metadata.matchedOrdinal, null)
  assert.equal(metadata.interveningEventId, null)
  assert.equal(metadata.interveningStateId, null)
  assert.equal(metadata.replacesEventId, null)
  assert.equal(metadata.promoted, true)
  assert.equal(metadata.fallback, false)
})

test('dimensions report is accepted once after the first promotion and before its F', async () => {
  const dimensions: Array<{ width: number; height: number }> = []
  await fixture(() => `
    await out('V 1\\n')
    await out(observation(0, 0, 2, 2, 0.25, 1000, 0, rgba(2, 2, 0)))
    check((await decision()) === 1)
    await out('D 320x180\\n')
    await out(detailed(2, 2, 0.25, 1000, rgba(2, 2, 0)))
  `)
  const frames = await videoFrames({
    ...eventOptions(),
    onDimensions: (value) => dimensions.push(value),
  })
  assert.equal(frames.length, 1)
  assert.deepEqual(dimensions, [{ width: 320, height: 180 }])
})

describe('dimensions report placement is rejected outside the first promotion', () => {
  const cases: Array<{ name: string; options?: Record<string, unknown>; body: string }> = [
    {
      name: 'immediately after version before any observation',
      options: { onDimensions: () => undefined },
      body: `await out('V 1\\nD 320x180\\n')`,
    },
    {
      name: 'without a dimensions request',
      body: `
        await out('V 1\\n')
        await out(observation(0, 0, 2, 2, 0.25, 1000, 0, rgba(2, 2, 0)))
        check((await decision()) === 1)
        await out('D 320x180\\n')
      `,
    },
    {
      name: 'after a skipped observation',
      options: { onDimensions: () => undefined },
      body: `
        await out('V 1\\n')
        await out(observation(0, 0, 2, 2, 0.25, 1000, 0, Buffer.alloc(16)))
        check((await decision()) === 0)
        await out('D 320x180\\n')
      `,
    },
    {
      name: 'duplicate identical report before F',
      options: { onDimensions: () => undefined },
      body: `
        await out('V 1\\n')
        await out(observation(0, 0, 2, 2, 0.25, 1000, 0, rgba(2, 2, 0)))
        check((await decision()) === 1)
        await out('D 320x180\\nD 320x180\\n')
      `,
    },
    {
      name: 'conflicting duplicate report before F',
      options: { onDimensions: () => undefined },
      body: `
        await out('V 1\\n')
        await out(observation(0, 0, 2, 2, 0.25, 1000, 0, rgba(2, 2, 0)))
        check((await decision()) === 1)
        await out('D 320x180\\nD 640x360\\n')
      `,
    },
    {
      name: 'after the first detailed frame',
      options: { onDimensions: () => undefined },
      body: `
        await out('V 1\\n')
        await out(observation(0, 0, 2, 2, 0.25, 1000, 0, rgba(2, 2, 0)))
        check((await decision()) === 1)
        await out(detailed(2, 2, 0.25, 1000, rgba(2, 2, 0)))
        await out('D 320x180\\n')
      `,
    },
    {
      name: 'after a second promotion decision',
      options: { onDimensions: () => undefined },
      body: `
        await out('V 1\\n')
        await out(observation(0, 0, 96, 54, 0.25, 1000, 0, rgba(96, 54, 0, 4)))
        check((await decision()) === 1)
        await out(detailed(96, 54, 0.25, 1000, rgba(96, 54, 0, 4)))
        await out(observation(1, 0, 96, 54, 0.5, 2000, 0, rgba(96, 54, 1, 4)))
        check((await decision()) === 1)
        await out('D 320x180\\n')
      `,
    },
    {
      name: 'invalid dimensions at the valid position',
      options: { onDimensions: () => undefined },
      body: `
        await out('V 1\\n')
        await out(observation(0, 0, 2, 2, 0.25, 1000, 0, rgba(2, 2, 0)))
        check((await decision()) === 1)
        await out('D 100001x1\\n')
      `,
    },
  ]
  for (const entry of cases) {
    test(entry.name, async () => {
      await fixture(() => entry.body)
      await assert.rejects(
        videoFrames(eventOptions(entry.options ?? {})),
        /video helper output/,
      )
    })
  }
})

test('many distinct observations replace candidates without exceeding twelve detailed slots', async () => {
  await fixture(() => `
    check(process.argv[4] === 'face-events-v1')
    await out('V 1\\n')
    let promotions = 0
    for (let index = 0; index < 16; index++) {
      const low = rgba(96, 54, index, 4)
      await out(observation(index, 0, 96, 54, index === 0 ? 0 : index / 15, index * 200, 0, low))
      const choice = await decision()
      if (choice === 1) {
        promotions++
        await out(detailed(96, 54, index === 0 ? 0 : index / 15, index * 200, rgba(96, 54, index, 4)))
      }
    }
    check(promotions >= 13)
  `)
  const frames = await videoFrames(eventOptions())
  assert.ok(frames.length >= 1 && frames.length <= 12)
  const candidateIds = frames.map((frame) => frame.faceSampling?.candidateId)
  assert.equal(new Set(candidateIds).size, candidateIds.length)
  assert.equal(candidateIds.some((id) => id === null || id === undefined), false)
  assert.ok(frames.some((frame) => (frame.faceSampling?.ordinal ?? 0) >= 12))
  assert.ok(frames.some((frame) => frame.faceSampling?.segmentId === 1))
  for (const frame of frames) {
    assert.equal(frame.faceSampling?.mode, 'events-v1')
    assert.equal(frame.faceSampling?.promoted, true)
    assert.equal(frame.faceSampling?.fallback, false)
    assert.equal(frame.faceSampling?.timestampMs, frame.timestampMs)
    assert.ok(frame.faceSampling !== undefined && frame.faceSampling.ordinal <= 15)
  }
})

test('region changes allow reordered timestamps and expose region metadata', async () => {
  await fixture(() => `
    await out('V 1\\n')
    const first = rgba(96, 54, 0, 4)
    await out(observation(0, 0, 96, 54, 0.5, 5000, 0, first))
    check((await decision()) === 1)
    await out(detailed(96, 54, 0.5, 5000, first))
    const second = rgba(96, 54, 1, 4)
    await out(observation(1, 1, 96, 54, 0.1, 1000, 0, second))
    check((await decision()) === 1)
    await out(detailed(96, 54, 0.1, 1000, second))
  `)
  const frames = await videoFrames(eventOptions())
  assert.deepEqual(frames.map((frame) => frame.timestampMs), [1000, 5000])
  assert.deepEqual(frames.map((frame) => frame.faceSampling?.regionId), ['1', '0'])
  assert.deepEqual(frames.map((frame) => frame.faceSampling?.ordinal), [1, 0])
  assert.equal(frames[0]?.faceSampling?.eventId, 2)
  assert.equal(frames[0]?.faceSampling?.eventKind, 'uncertain-change')
})

test('time gaps use actual timestamps and keep late observations', async () => {
  await fixture(() => `
    await out('V 1\\n')
    const first = rgba(96, 54, 0, 4)
    await out(observation(0, 0, 96, 54, 0, 0, 0, first))
    check((await decision()) === 1)
    await out(detailed(96, 54, 0, 0, first))
    const late = rgba(96, 54, 1, 4)
    await out(observation(1, 0, 96, 54, 0.9, 9000, 0, late))
    check((await decision()) === 1)
    await out(detailed(96, 54, 0.9, 9000, late))
  `)
  const frames = await videoFrames(eventOptions())
  assert.deepEqual(frames.map((frame) => frame.timestampMs), [0, 9000])
  assert.deepEqual(frames.map((frame) => frame.time), [0, 0.9])
  assert.deepEqual(frames.map((frame) => frame.faceSampling?.eventKind), [
    'opening',
    'uncertain-change',
  ])
  assert.equal(frames[1]?.faceSampling?.ordinal, 1)
  assert.equal(frames[1]?.faceSampling?.regionId, '0')
})

test('maximum event range is written completely with backpressure', async () => {
  const size = 512 * 1024
  await fixture(() => `
    await out('V 1\\n')
    await out('R 0 ${size}\\n')
    const data = await input(${size})
    check(data.length === ${size} && data.every(byte => byte === 0xa5))
    const low = Buffer.alloc(4)
    await out(observation(0, 0, 1, 1, 0, 0, 0, low))
    check((await decision()) === 0)
  `)
  let requests = 0
  const frames = await videoFrames({
    ...eventOptions({ total: size }),
    read: async ({ start, end, total }) => {
      requests++
      assert.deepEqual([start, end, total], [0, size - 1, size])
      return Buffer.alloc(size, 0xa5)
    },
  })
  assert.equal(requests, 1)
  assert.deepEqual(frames, [])
})

test('A/B/A observations keep reappearance links in committed metadata', async () => {
  await fixture(() => `
    await out('V 1\\n')
    const views = [rgba(96, 54, 0, 4), rgba(96, 54, 1, 4), rgba(96, 54, 0, 4)]
    for (let index = 0; index < views.length; index++) {
      await out(observation(index, 0, 96, 54, index / 10, index * 100, 0, views[index]))
      check((await decision()) === 1)
      await out(detailed(96, 54, index / 10, index * 100, views[index]))
    }
  `)
  const frames = await sampleVideo({
    total: 64,
    read: async ({ start, end }) => Buffer.alloc(end - start + 1),
    signal: new AbortController().signal,
    edge: 1536,
    adaptiveFace: true,
    faceSampling: 'events-v1',
  })
  assert.deepEqual(frames.map((frame) => frame.timestampMs), [0, 100, 200])
  assert.deepEqual(frames.map((frame) => frame.faceSampling?.eventKind), [
    'opening',
    'scene-cut',
    'reappearance',
  ])
  assert.ok(frames[0]?.rgba.equals(frames[2]?.rgba ?? Buffer.alloc(0)))
  const returning = frames[2]?.faceSampling
  assert.ok(returning)
  assert.equal(returning.aba, true)
  assert.equal(returning.eventId, 3)
  assert.equal(returning.matchedEventId, 1)
  assert.equal(returning.matchedStateId, 1)
  assert.equal(returning.matchedTimestampMs, 0)
  assert.equal(returning.matchedOrdinal, 0)
  assert.equal(returning.interveningEventId, 2)
  assert.equal(returning.interveningStateId, 2)
})

test('short flag selects single-segment detection and must stay consistent', async () => {
  await fixture(() => `
    await out('V 1\\n')
    await out(observation(0, 0, 96, 54, 0, 0, 1, rgba(96, 54, 0, 4)))
    check((await decision()) === 1)
    await out(detailed(96, 54, 0, 0, rgba(96, 54, 0, 4)))
    await out(observation(1, 0, 96, 54, 0.1, 100, 1, rgba(96, 54, 1, 4)))
    check((await decision()) === 1)
    await out(detailed(96, 54, 0.1, 100, rgba(96, 54, 1, 4)))
  `)
  const frames = await videoFrames(eventOptions())
  assert.deepEqual(frames.map((frame) => frame.faceSampling?.segmentId), [0, 0])

  await fixture(() => `
    await out('V 1\\n')
    for (let index = 0; index < 14; index++) {
      const bytes = rgba(96, 54, index, 4)
      const time = index === 0 ? 0 : index / 13
      await out(observation(index, 0, 96, 54, time, index * 200, 1, bytes))
      check((await decision()) === 1)
      await out(detailed(96, 54, time, index * 200, bytes))
    }
  `)
  const shortFrames = await videoFrames(eventOptions())
  assert.ok(shortFrames.length >= 1 && shortFrames.length <= 12)
  assert.ok(shortFrames.every((frame) => frame.faceSampling?.segmentId === 0))

  await fixture(() => `
    await out('V 1\\n')
    await out(observation(0, 0, 2, 2, 0, 0, 0, rgba(2, 2, 0)))
    check((await decision()) === 1)
    await out(detailed(2, 2, 0, 0, rgba(2, 2, 0)))
    await out(observation(1, 0, 2, 2, 0.1, 100, 1, rgba(2, 2, 1)))
  `)
  await assert.rejects(videoFrames(eventOptions()), /video helper output/)
})

describe('malformed event protocol fails closed', () => {
  const cases: Array<{ name: string; body: string; options?: Record<string, unknown> }> = [
    {
      name: 'missing version',
      body: `await out(observation(0, 0, 2, 2, 0, 0, 0, rgba(2, 2, 0))); await input(1)`,
    },
    { name: 'wrong version', body: `await out('V 2\\n')` },
    { name: 'duplicate version', body: `await out('V 1\\nV 1\\n')` },
    {
      name: 'version after packet',
      body: `await out('V 1\\n' + observation(0, 0, 2, 2, 0, 0, 0, Buffer.alloc(16))); check((await decision()) === 0); await out('V 1\\n')`,
    },
    { name: 'unknown packet', body: `await out('V 1\\nX 0\\n')` },
    { name: 'empty line before version', body: `await out('\\nV 1\\n')` },
    { name: 'invalid range size', body: `await out('V 1\\nR 0 0\\n')` },
    { name: 'range beyond total', body: `await out('V 1\\nR 64 1\\n')` },
    { name: 'range over maximum size', body: `await out('V 1\\nR 0 524289\\n')` },
    {
      name: 'unsolicited frame',
      body: `await out('V 1\\n' + detailed(2, 2, 0, 0, rgba(2, 2, 0)))`,
    },
    {
      name: 'ordinal starts at one',
      body: `await out('V 1\\n' + observation(1, 0, 2, 2, 0, 0, 0, rgba(2, 2, 0)))`,
    },
    {
      name: 'ordinal gap',
      body: `await out('V 1\\n' + observation(0, 0, 2, 2, 0, 0, 0, rgba(2, 2, 0))); check((await decision()) === 1); await out(detailed(2, 2, 0, 0, rgba(2, 2, 0)) + observation(2, 0, 2, 2, 0.1, 100, 0, rgba(2, 2, 1)))`,
    },
    {
      name: 'ordinal over cap',
      body: `await out('V 1\\n' + observation(512, 0, 2, 2, 0, 0, 0, rgba(2, 2, 0)))`,
    },
    {
      name: 'duplicate ordinal',
      body: `await out('V 1\\n' + observation(0, 0, 2, 2, 0, 0, 0, rgba(2, 2, 0))); check((await decision()) === 1); await out(detailed(2, 2, 0, 0, rgba(2, 2, 0)) + observation(0, 0, 2, 2, 0.1, 100, 0, rgba(2, 2, 1)))`,
    },
    {
      name: 'region decreases',
      body: `await out('V 1\\n' + observation(0, 1, 2, 2, 0, 0, 0, rgba(2, 2, 0))); check((await decision()) === 1); await out(detailed(2, 2, 0, 0, rgba(2, 2, 0)) + observation(1, 0, 2, 2, 0.1, 100, 0, rgba(2, 2, 1)))`,
    },
    {
      name: 'negative region',
      body: `await out('V 1\\nO 0 -1 2 2 0 0 0\\n' + rgba(2, 2, 0))`,
    },
    {
      name: 'observation width over ninety-six',
      body: `await out('V 1\\nO 0 0 97 1 0 0 0\\n' + Buffer.alloc(97 * 4))`,
    },
    {
      name: 'observation height over fifty-four',
      body: `await out('V 1\\nO 0 0 1 55 0 0 0\\n' + Buffer.alloc(55 * 4))`,
    },
    {
      name: 'observation zero width',
      body: `await out('V 1\\nO 0 0 0 1 0 0 0\\n')`,
    },
    {
      name: 'observation invalid short flag',
      body: `await out('V 1\\nO 0 0 2 2 0 0 2\\n' + rgba(2, 2, 0))`,
    },
    {
      name: 'observation invalid short flag',
      body: `await out('V 1\\nO 0 0 2 2 0 0 2\\n' + rgba(2, 2, 0))`,
    },
    { name: 'invalid dimensions report', body: `await out('V 1\\nD 100001x1\\n')` },
    { name: 'malformed dimensions report', body: `await out('V 1\\nD 10x\\n')` },
    {
      name: 'observation invalid time',
      body: `await out('V 1\\nO 0 0 2 2 1.5 0 0\\n' + rgba(2, 2, 0))`,
    },
    {
      name: 'observation invalid timestamp',
      body: `await out('V 1\\nO 0 0 2 2 0 -1 0\\n' + rgba(2, 2, 0))`,
    },
    {
      name: 'observation missing field',
      body: `await out('V 1\\nO 0 0 2 2 0 0\\n' + rgba(2, 2, 0))`,
    },
    {
      name: 'oversized header',
      body: `await out('V 1\\n' + 'O'.repeat(130) + '\\n')`,
    },
    {
      name: 'non-ascii header',
      body: `await out(Buffer.concat([Buffer.from('V 1\\n'), Buffer.from([0xd2, 32, 48, 32, 48, 32, 50, 32, 50, 32, 48, 32, 48, 32, 48, 10])]))`,
    },
    {
      name: 'truncated observation payload',
      body: `await out('V 1\\nO 0 0 2 2 0 0 0\\n'); await out(rgba(2, 2, 0).subarray(0, 5))`,
    },
    {
      name: 'truncated observation header',
      body: `await out('V 1\\nO 0 0 2 2 0 0 0')`,
    },
    {
      name: 'frame time mismatch',
      body: `await out('V 1\\n' + observation(0, 0, 2, 2, 0.25, 1000, 0, rgba(2, 2, 0))); check((await decision()) === 1); await out(detailed(2, 2, 0.5, 1000, rgba(2, 2, 0)))`,
    },
    {
      name: 'frame timestamp mismatch',
      body: `await out('V 1\\n' + observation(0, 0, 2, 2, 0.25, 1000, 0, rgba(2, 2, 0))); check((await decision()) === 1); await out(detailed(2, 2, 0.25, 1001, rgba(2, 2, 0)))`,
    },
    {
      name: 'frame dimensions over edge',
      body: `await out('V 1\\n' + observation(0, 0, 2, 2, 0.25, 1000, 0, rgba(2, 2, 0))); check((await decision()) === 1); await out(Buffer.from('F 1537 1 0.25 1000\\n')); await out(Buffer.alloc(1537 * 4))`,
      options: { edge: 1536 },
    },
    {
      name: 'truncated frame payload',
      body: `await out('V 1\\n' + observation(0, 0, 2, 2, 0.25, 1000, 0, rgba(2, 2, 0))); check((await decision()) === 1); await out('F 2 2 0.25 1000\\n'); await out(Buffer.alloc(3))`,
    },
    {
      name: 'duplicate frame for one observation',
      body: `await out('V 1\\n' + observation(0, 0, 2, 2, 0.25, 1000, 0, rgba(2, 2, 0))); check((await decision()) === 1); await out(detailed(2, 2, 0.25, 1000, rgba(2, 2, 0)) + detailed(2, 2, 0.25, 1000, rgba(2, 2, 0)))`,
    },
    {
      name: 'observation before expected detailed frame',
      body: `await out('V 1\\n' + observation(0, 0, 2, 2, 0.25, 1000, 0, rgba(2, 2, 0))); check((await decision()) === 1); await out(observation(1, 0, 2, 2, 0.5, 2000, 0, rgba(2, 2, 1)))`,
    },
    {
      name: 'unsolicited frame after skipped observation',
      body: `await out('V 1\\n' + observation(0, 0, 2, 2, 0.25, 1000, 0, Buffer.alloc(16))); check((await decision()) === 0); await out(detailed(2, 2, 0.25, 1000, rgba(2, 2, 0)))`,
    },
  ]
  for (const entry of cases) {
    test(entry.name, async () => {
      await fixture(() => entry.body)
      await assert.rejects(videoFrames(eventOptions(entry.options ?? {})), /video helper output/)
    })
  }
})

test('512 observations are accepted and the 513th is rejected', async () => {
  await fixture(() => `
    await out('V 1\\n')
    const low = Buffer.alloc(4)
    for (let ordinal = 0; ordinal < 512; ordinal++) {
      await out(observation(ordinal, 0, 1, 1, 0, ordinal, 0, low))
      check((await decision()) === 0)
    }
  `)
  assert.deepEqual(await videoFrames(eventOptions()), [])

  await fixture(() => `
    await out('V 1\\n')
    const low = Buffer.alloc(4)
    for (let ordinal = 0; ordinal < 513; ordinal++) {
      await out(observation(ordinal, 0, 1, 1, 0, ordinal, 0, low))
      if (ordinal < 512) check((await decision()) === 0)
    }
  `)
  await assert.rejects(videoFrames(eventOptions()), /video helper output/)
})

test('old face-v2 parser rejects the extended event protocol and unchanged legacy output works', async () => {
  await fixture(() => `
    check(process.argv[4] === 'face-v2')
    await out('V 1\\nO 0 0 2 2 0 0 0\\n' + rgba(2, 2, 0))
  `)
  await assert.rejects(
    videoFrames({ total: 1, adaptiveFace: true, read: async () => Buffer.alloc(1), signal: new AbortController().signal }),
    /Invalid video helper output/,
  )

  await fixture(() => `
    check(process.argv.length === 4 && process.argv[2] === '1' && process.argv[3] === '384')
    await out(detailed(1, 1, 0.25, 1000, Buffer.from([1, 2, 3, 255])))
  `)
  const frames = await videoFrames({
    total: 1,
    read: async () => Buffer.alloc(1),
    signal: new AbortController().signal,
  })
  assert.deepEqual(frames, [
    { rgba: Buffer.from([1, 2, 3, 255]), width: 1, height: 1, time: 0.25, timestampMs: 1000 },
  ])

  await fixture(() => `await out('V 1\\n')`)
  await assert.rejects(
    videoFrames({ total: 1, read: async () => Buffer.alloc(1), signal: new AbortController().signal }),
    /Invalid video helper output/,
  )

  await fixture(() => `
    check(process.argv[4] === 'face-v2')
    await out('D 320x180\\nD 640x360\\n')
    await out(detailed(1, 1, 0.25, 1000, Buffer.from([1, 2, 3, 255])))
  `)
  const dimensions: Array<{ width: number; height: number }> = []
  const legacyFrames = await videoFrames({
    total: 1,
    adaptiveFace: true,
    onDimensions: (value) => dimensions.push(value),
    read: async () => Buffer.alloc(1),
    signal: new AbortController().signal,
  })
  assert.equal(legacyFrames.length, 1)
  assert.deepEqual(dimensions, [{ width: 320, height: 180 }])
})

test('event sampling mode requires adaptive face and rejects unknown modes before spawning', async () => {
  const dir = await fixture(dir => `
    fs.writeFileSync(${JSON.stringify(join(dir, 'spawned'))}, '1')
    await out('V 1\\n')
  `)
  for (const faceSampling of ['events-v1', 'events-v2'] as const) {
    await assert.rejects(
      videoFrames({
        total: 64,
        adaptiveFace: faceSampling === 'events-v1' ? false : true,
        faceSampling: faceSampling as never,
        read: async () => {
          throw new Error('must not read')
        },
        signal: new AbortController().signal,
      }),
      faceSampling === 'events-v1' ? /adaptive face/ : /Unknown face sampling mode/,
    )
  }
  await assert.rejects(
    readFile(join(dir, 'spawned'), 'utf8'),
    /ENOENT/,
  )
})

test('sampleVideo forwards event sampling and sorts committed frames by time', async () => {
  await fixture(() => `
    check(process.argv[4] === 'face-events-v1')
    await out('V 1\\n')
    const first = rgba(96, 54, 0, 4)
    await out(observation(0, 0, 96, 54, 0.5, 5000, 0, first))
    check((await decision()) === 1)
    await out(detailed(96, 54, 0.5, 5000, first))
    const second = rgba(96, 54, 1, 4)
    await out(observation(1, 1, 96, 54, 0.1, 1000, 0, second))
    check((await decision()) === 1)
    await out(detailed(96, 54, 0.1, 1000, second))
  `)
  const frames = await sampleVideo({
    total: 64,
    read: async ({ start, end }) => Buffer.alloc(end - start + 1),
    signal: new AbortController().signal,
    edge: 1536,
    adaptiveFace: true,
    faceSampling: 'events-v1',
  })
  assert.deepEqual(frames.map((frame) => frame.timestampMs), [1000, 5000])
})

describe('event sampling failures and budget behavior', () => {
  test('budget exhaustion keeps fully completed candidates and drops pending ones', async () => {
    await fixture(() => `
      await out('V 1\\n')
      const first = rgba(96, 54, 0, 4)
      await out(observation(0, 0, 96, 54, 0, 0, 0, first))
      check((await decision()) === 1)
      await out(detailed(96, 54, 0, 0, first))
      const second = rgba(96, 54, 1, 4)
      await out(observation(1, 0, 96, 54, 0.1, 100, 0, second))
      check((await decision()) === 1)
      await out('R 0 2\\n')
      await input(2)
    `)
    const frames = await videoFrames({
      ...eventOptions(),
      read: async () => {
        throw new BudgetExceeded()
      },
    })
    assert.equal(frames.length, 1)
    assert.equal(frames[0]?.timestampMs, 0)
    assert.equal(frames[0]?.faceSampling?.ordinal, 0)
  })

  test('budget exhaustion with no completed frames returns an empty list', async () => {
    await fixture(() => `
      await out('V 1\\n')
      await out(observation(0, 0, 2, 2, 0, 0, 0, rgba(2, 2, 0)))
      check((await decision()) === 1)
      await out('R 0 2\\n')
      await input(2)
    `)
    assert.deepEqual(await videoFrames({
      ...eventOptions(),
      read: async () => {
        throw new BudgetExceeded()
      },
    }), [])
  })

  const failures: Array<{ name: string; error: unknown; pattern?: RegExp }> = [
    { name: 'lease lost', error: new MediaWorkerError('LEASE_LOST') },
    { name: 'source changed', error: new MediaWorkerError('SOURCE_CHANGED' as never) },
    { name: 'provider unavailable', error: new Error('provider unavailable') },
    { name: 'short read', error: undefined, pattern: /Incomplete range/ },
  ]
  for (const entry of failures) {
    test(entry.name, async () => {
      await fixture(() => `
        await out('V 1\\n')
        const first = rgba(96, 54, 0, 4)
        await out(observation(0, 0, 96, 54, 0, 0, 0, first))
        check((await decision()) === 1)
        await out(detailed(96, 54, 0, 0, first))
        await out('R 0 2\\n')
        await input(2)
      `)
      const read = entry.pattern
        ? async () => Buffer.alloc(1)
        : async () => {
            throw entry.error
          }
      if (entry.pattern) {
        await assert.rejects(videoFrames({ ...eventOptions(), read }), entry.pattern)
      } else {
        let caught: unknown
        try {
          await videoFrames({ ...eventOptions(), read })
        } catch (error) {
          caught = error
        }
        assert.strictEqual(caught, entry.error)
      }
    })
  }

  test('a clean nonzero helper exit keeps completed candidates', async () => {
    await fixture(() => `
      await out('V 1\\n')
      const first = rgba(96, 54, 0, 4)
      await out(observation(0, 0, 96, 54, 0, 0, 0, first))
      check((await decision()) === 1)
      await out(detailed(96, 54, 0, 0, first))
      process.exit(7)
    `)
    const frames = await videoFrames(eventOptions())
    assert.equal(frames.length, 1)
    assert.equal(frames[0]?.timestampMs, 0)
  })

  test('a clean nonzero helper exit without candidates fails as a helper failure', async () => {
    await fixture(() => `await out('V 1\\n'); process.exit(7)`)
    await assert.rejects(videoFrames(eventOptions()), /Video helper failed/)
  })

  test('missing helper is treated as no video output', async () => {
    await fixture()
    assert.deepEqual(
      await videoFrames({ ...eventOptions(), read: async () => Buffer.alloc(1) }),
      [],
    )
  })

  test('cancellation reaps the helper and propagates its reason', async () => {
    const dir = await fixture(dir => `
      fs.writeFileSync(${JSON.stringify(join(dir, 'pid'))}, String(process.pid))
      await out('V 1\\n')
      await out(observation(0, 0, 2, 2, 0, 0, 0, rgba(2, 2, 0)))
      await pause(30000)
    `)
    const controller = new AbortController()
    const reason = new Error('cancelled event video')
    const result = videoFrames({
      ...eventOptions({ signal: controller.signal }),
      read: async () => Buffer.alloc(1),
    })
    let pid = 0
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        pid = Number(await readFile(join(dir, 'pid'), 'utf8'))
        break
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
    assert.ok(pid > 0)
    await new Promise((resolve) => setTimeout(resolve, 20))
    controller.abort(reason)
    await assert.rejects(result, (error) => error === reason)
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  }, 5000)
})
