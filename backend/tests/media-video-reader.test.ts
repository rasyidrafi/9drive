import { describe, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BudgetExceeded, videoBudget } from '../src/modules/media-frames/budget.js'
import { sampleVideo } from '../src/modules/media-frames/sample.js'
import { videoFrames } from '../src/modules/media-frames/video-reader.js'
import { MediaWorkerError } from '../src/modules/media-renderer/types.js'

// A real subprocess exercises pipe framing, backpressure, exits and signals;
// no native decoder, network, shell, or host installation is required.
async function fixture(body?: (dir: string) => string) {
  const dir = await mkdtemp(join(tmpdir(), 'video-reader-'))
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
;(async () => { ${body(dir)} })().catch(() => { process.exitCode = 23 }).finally(() => process.stdin.destroy())
`
    await writeFile(join(dir, '9drive-video'), source, { mode: 0o755 })
  }
  return dir
}

const completeFrame = `await out(Buffer.concat([Buffer.from('F 1 1 0.25 1000\\n'), Buffer.from([1, 2, 3, 255])]))`

test('missing helper and invalid job sizes never read the source', async () => {
  await fixture()
  let reads = 0
  const read = async () => { reads++; return Buffer.alloc(1) }
  assert.deepEqual(await videoFrames({ total: 1, read, signal: new AbortController().signal }), [])
  for (const size of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN]) {
    await assert.rejects(videoFrames({ total: size, read, signal: new AbortController().signal }), RangeError)
  }
  assert.equal(reads, 0)
})

test('fragmented headers, binary frames, and inclusive random ranges round trip', async () => {
  const source = Buffer.from(Array.from({ length: 64 }, (_, i) => i))
  const previousSecret = process.env.VIDEO_READER_TEST_SECRET
  process.env.VIDEO_READER_TEST_SECRET = 'must-not-reach-decoder'
  onTestFinished(() => {
    if (previousSecret === undefined) delete process.env.VIDEO_READER_TEST_SECRET
    else process.env.VIDEO_READER_TEST_SECRET = previousSecret
  })
  await fixture(() => `
    check(process.argv.length === 4 && process.argv[2] === '64' && process.argv[3] === '384')
    check(process.env.VIDEO_READER_TEST_SECRET === undefined)
    await out('R '); await pause(5); await out('2 5\\n')
    check((await input(5)).equals(Buffer.from([2, 3, 4, 5, 6])))
    const rgba = Buffer.from([0, 10, 2, 255, 7, 8, 9, 255])
    await out('F 2 '); await pause(5); await out('1 0.25 1000\\n')
    await out(rgba.subarray(0, 3)); await pause(5)
    await out(Buffer.concat([rgba.subarray(3), Buffer.from('R 11 4\\n')]))
    check((await input(4)).equals(Buffer.from([11, 12, 13, 14])))
    await out(Buffer.concat([Buffer.from('F 1 1 9e-1 3600\\n'), Buffer.from([20, 21, 22, 23])]))
  `)
  const signal = new AbortController().signal
  const ranges: number[][] = []
  const frames = await videoFrames({ total: source.length, signal, read: async ({ start, end, total, signal: receivedSignal }) => {
    assert.strictEqual(receivedSignal, signal)
    ranges.push([start, end, total])
    return source.subarray(start, end + 1)
  } })
  assert.deepEqual(ranges, [[2, 6, 64], [11, 14, 64]])
  assert.deepEqual(frames, [
    { rgba: Buffer.from([0, 10, 2, 255, 7, 8, 9, 255]), width: 2, height: 1, time: 0.25, timestampMs: 1000 },
    { rgba: Buffer.from([20, 21, 22, 23]), width: 1, height: 1, time: 0.9, timestampMs: 3600 },
  ])
})

test('the sampler forwards the detailed edge and sorts decoded candidates by time', async () => {
  await fixture(() => `
    check(process.argv[2] === '4' && process.argv[3] === '1536' && process.argv[4] === 'face-v2')
    await out('R 1 1\\n'); check((await input(1))[0] === 2)
    await out(Buffer.concat([Buffer.from('F 1 1 0.75 3000\\n'), Buffer.from([5, 6, 7, 255])]))
    ${completeFrame}
  `)
  const signal = new AbortController().signal
  const frames = await sampleVideo({
    total: 4,
    signal,
    edge: 1536,
    adaptiveFace: true,
    read: async (range) => {
      assert.deepEqual(range, { start: 1, end: 3, total: 4, signal })
      assert.strictEqual(range.signal, signal)
      return Buffer.from([2, 3, 4])
    },
  })
  assert.deepEqual(frames.map(({ time, timestampMs }) => [time, timestampMs]), [[0.25, 1000], [0.75, 3000]])
})

test('adaptive face v2 forwards its explicit mode and accepts twelve candidates', async () => {
  await fixture(() => `
    check(process.argv[4] === 'face-v2')
    const frames = []
    for (let i = 0; i < 12; i++) frames.push(Buffer.concat([Buffer.from('F 1 1 0.5 ' + (1000 + i) + '\\n'), Buffer.from([i, 0, 0, 255])]))
    await out(Buffer.concat(frames))
  `)
  const frames = await videoFrames({
    total: 1,
    read: async () => Buffer.alloc(1),
    signal: new AbortController().signal,
    adaptiveFace: true,
  })
  assert.deepEqual(frames.map(frame => frame.rgba[0]), Array.from({ length: 12 }, (_, index) => index))
})

test('adaptive face v2 rejects malformed or failed helper output', async () => {
  await fixture(() => `${completeFrame}; await out('not-a-frame\\n')`)
  await assert.rejects(videoFrames({
    total: 1,
    read: async () => Buffer.alloc(1),
    signal: new AbortController().signal,
    adaptiveFace: true,
  }), /Invalid video helper output/)
  await fixture(() => `${completeFrame}; process.exit(7)`)
  // WHY: A non-zero helper exit after complete frames keeps the partial
  // samples instead of failing the whole job; only zero frames still throw.
  const frames = await videoFrames({
    total: 1,
    read: async () => Buffer.alloc(1),
    signal: new AbortController().signal,
    adaptiveFace: true,
  })
  assert.deepEqual(frames.map(frame => frame.timestampMs), [1000])
})

test('adaptive face v2 preserves completed candidates at provider budget exhaustion', async () => {
  await fixture(() => `${completeFrame}; await out('R 0 1\\n'); await input(1)`)
  const frames = await videoFrames({
    total: 1,
    read: async () => { throw new BudgetExceeded() },
    signal: new AbortController().signal,
    adaptiveFace: true,
  })
  assert.deepEqual(frames.map(frame => frame.timestampMs), [1000])
})

test('the maximum permitted range is written completely with backpressure', async () => {
  const size = 512 * 1024
  await fixture(() => `
    await out('R 0 ${size}\\n')
    const data = await input(${size})
    check(data.length === ${size} && data.every(byte => byte === 0xa5))
    ${completeFrame}
  `)
  let requests = 0
  const frames = await videoFrames({ total: size, signal: new AbortController().signal, read: async ({ start, end, total }) => {
    requests++
    assert.deepEqual([start, end, total], [0, size - 1, size])
    return Buffer.alloc(size, 0xa5)
  } })
  assert.equal(requests, 1)
  assert.equal(frames.length, 1)
  assert.deepEqual(frames[0].rgba, Buffer.from([1, 2, 3, 255]))
})

test('the shared budget cache is reused by helper reads and fallback', async () => {
  await fixture(() => `
    await out('R 0 4\\n'); check((await input(4)).equals(Buffer.from([0, 1, 2, 3])))
    await out('R 2 3\\n'); check((await input(3)).equals(Buffer.from([2, 3, 4])))
    ${completeFrame}
  `)
  const source = Buffer.alloc(1024 * 1024)
  for (let i = 0; i < source.length; i++) source[i] = i & 255
  const ranges: number[][] = []
  const signal = new AbortController().signal
  const cachedRead = videoBudget({ total: source.length, read: async ({ start, end, total }) => {
    ranges.push([start, end, total])
    return source.subarray(start, end + 1)
  } })
  const frames = await videoFrames({ total: source.length, read: cachedRead, signal })
  const fallback = await cachedRead({ start: 0, end: 512 * 1024 - 1, total: source.length, signal })
  assert.equal(frames.length, 1)
  assert.deepEqual(fallback, source.subarray(0, 512 * 1024))
  assert.deepEqual(ranges, [[0, 512 * 1024 - 1, source.length]])
})

test('large safe integer offsets remain exact', async () => {
  const total = Number.MAX_SAFE_INTEGER
  const offset = total - 1
  await fixture(() => `
    check(process.argv[2] === '${total}')
    await out('R ${offset} 1\\n'); check((await input(1))[0] === 42)
    ${completeFrame}
  `)
  const ranges: number[][] = []
  const frames = await videoFrames({ total, signal: new AbortController().signal, read: async ({ start, end, total: size }) => {
    ranges.push([start, end, size]); return Buffer.from([42])
  } })
  assert.deepEqual(ranges, [[offset, offset, total]])
  assert.equal(frames.length, 1)
})

describe('budget exhaustion keeps candidates but every other read failure propagates', () => {
  test('budget exhaustion', async () => {
    await fixture(() => `${completeFrame}; await out('R 0 1\\n'); await input(1)`)
    const frames = await videoFrames({ total: 4, read: async () => { throw new BudgetExceeded() }, signal: new AbortController().signal })
    assert.deepEqual(frames, [{ rgba: Buffer.from([1, 2, 3, 255]), width: 1, height: 1, time: 0.25, timestampMs: 1000 }])
  })
  for (const error of [new MediaWorkerError('LEASE_LOST'), new Error('provider unavailable'), Symbol('read failure'), undefined]) {
    test(String(error), async () => {
      await fixture(() => `${completeFrame}; await out('R 0 1\\n'); await input(1)`)
      let caught: unknown
      let threw = false
      try { await videoFrames({ total: 4, read: async () => { throw error }, signal: new AbortController().signal }) } catch (e) { threw = true; caught = e }
      assert.equal(threw, true)
      assert.strictEqual(caught, error)
    })
  }
  test('a short read is an input failure even with a prior candidate', async () => {
    await fixture(() => `${completeFrame}; await out('R 0 2\\n'); await input(2)`)
    await assert.rejects(videoFrames({ total: 4, read: async () => Buffer.alloc(1), signal: new AbortController().signal }), /Incomplete range/)
  })
  test('a provider failure still propagates if the helper exits during the read', async () => {
    await fixture(() => `${completeFrame}; await out('R 0 1\\n'); await pause(75); process.exit(2)`)
    const lost = new MediaWorkerError('LEASE_LOST')
    let started = false
    await assert.rejects(videoFrames({ total: 4, signal: new AbortController().signal, read: async () => {
      started = true
      await new Promise(resolve => setTimeout(resolve, 150))
      throw lost
    } }), error => error === lost)
    assert.equal(started, true)
  })
})

describe('invalid requests and frames stop safely without discarding completed frames', () => {
  const invalid = [
    'R 0 0\n', 'R 0 524289\n', 'R 15 2\n', 'R 9007199254740992 1\n',
    'R -1 1\n', 'R 0 1.0\n', 'R ' + '0'.repeat(200) + ' 1\n',
    'F 0 1 0 0\n', 'F 385 1 0 0\n', 'F 1 385 0 0\n', 'F 1 1 NaN 0\n', 'F 1 1 0.25\n', 'F 1 1 0.25 -1\n', 'F 1 1 0.25 1.5\n', 'F 1 1 0.25 9007199254740992\n',
    'F 1 1 1e999 0\n', 'F 1 1 -0.1 0\n', 'F 1 1 1.0001 0\n', 'F 1 1 0 0\nabc',
  ]
  for (const line of invalid) {
    test(JSON.stringify(line), async () => {
      await fixture(() => `${completeFrame}; await out(${JSON.stringify(line)})`)
      let reads = 0
      const frames = await videoFrames({ total: 16, read: async () => { reads++; return Buffer.alloc(1) }, signal: new AbortController().signal })
      assert.equal(reads, 0)
      assert.deepEqual(frames, [{ rgba: Buffer.from([1, 2, 3, 255]), width: 1, height: 1, time: 0.25, timestampMs: 1000 }])
    })
  }
  test('non-ASCII header bytes cannot masquerade as ASCII', async () => {
    await fixture(() => `${completeFrame}; await out(Buffer.from([0xd2, 32, 48, 32, 49, 10]))`)
    let reads = 0
    const frames = await videoFrames({ total: 16, read: async () => { reads++; return Buffer.alloc(1) }, signal: new AbortController().signal })
    assert.equal(reads, 0)
    assert.equal(frames.length, 1)
  })
})

describe('nonzero exits, incomplete output, and excess frames return only completed candidates', () => {
  test('nonzero exit', async () => {
    await fixture(() => `${completeFrame}; process.exit(7)`)
    const frames = await videoFrames({ total: 1, read: async () => Buffer.alloc(1), signal: new AbortController().signal })
    assert.equal(frames.length, 1)
  })
  test('incomplete output', async () => {
    await fixture(() => `${completeFrame}; await out('F 2 2 0.5 2000\\nabc')`)
    const frames = await videoFrames({ total: 1, read: async () => Buffer.alloc(1), signal: new AbortController().signal })
    assert.equal(frames.length, 1)
  })
  test('candidate cap', async () => {
    await fixture(() => `
      const frames = []
      for (let i = 0; i < 12; i++) frames.push(Buffer.concat([Buffer.from('F 1 1 0.5 2000\\n'), Buffer.from([i, 0, 0, 255])]))
      await out(Buffer.concat(frames))
    `)
    const frames = await videoFrames({ total: 1, read: async () => Buffer.alloc(1), signal: new AbortController().signal })
    assert.deepEqual(frames.map(frame => frame.rgba[0]), [0, 1, 2, 3, 4, 5, 6, 7])
  })
  test('largest frame spans multiple pipe chunks', async () => {
    await fixture(() => `await out('F 384 384 1 4000\\n'); await out(Buffer.alloc(384 * 384 * 4, 0x51))`)
    const frames = await videoFrames({ total: 1, read: async () => Buffer.alloc(1), signal: new AbortController().signal })
    assert.deepEqual([frames.length, frames[0]?.width, frames[0]?.height, frames[0]?.time, frames[0]?.timestampMs], [1, 384, 384, 1, 4000])
    assert.equal(frames[0].rgba.length, 384 * 384 * 4)
    assert.ok(frames[0].rgba.every(byte => byte === 0x51))
  })
  test('a decoder that closes its input preserves earlier frames', async () => {
    await fixture(() => `${completeFrame}; await out('R 0 524288\\n'); process.stdin.destroy(); await pause(25)`)
    const frames = await videoFrames({ total: 524288, read: async () => Buffer.alloc(524288), signal: new AbortController().signal })
    assert.deepEqual(frames, [{ rgba: Buffer.from([1, 2, 3, 255]), width: 1, height: 1, time: 0.25, timestampMs: 1000 }])
  })
})

test('cancellation kills and reaps the helper even if the provider ignores its signal', async () => {
  const dir = await fixture(dir => `
    fs.writeFileSync(${JSON.stringify(join(dir, 'pid'))}, String(process.pid))
    await out('R 0 1\\n'); await input(1)
  `)
  const controller = new AbortController()
  const reason = new Error('cancelled')
  let started!: () => void
  const reading = new Promise<void>(resolve => { started = resolve })
  const result = videoFrames({ total: 1, read: async () => { started(); return new Promise<Buffer>(() => {}) }, signal: controller.signal })
  await reading
  const pid = Number(await readFile(join(dir, 'pid'), 'utf8'))
  controller.abort(reason)
  await assert.rejects(result, error => error === reason)
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
}, 5000)

test('cancellation interrupts a blocked pipe write and reaps the helper', async () => {
  const dir = await fixture(dir => `
    fs.writeFileSync(${JSON.stringify(join(dir, 'pid'))}, String(process.pid))
    await out('R 0 524288\\n'); await pause(30000)
  `)
  const controller = new AbortController()
  const reason = new Error('cancelled')
  let started!: () => void
  const reading = new Promise<void>(resolve => { started = resolve })
  const result = videoFrames({ total: 524288, read: async () => { started(); return Buffer.alloc(524288) }, signal: controller.signal })
  await reading
  const pid = Number(await readFile(join(dir, 'pid'), 'utf8'))
  await new Promise(resolve => setTimeout(resolve, 20))
  controller.abort(reason)
  await assert.rejects(result, error => error === reason)
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
}, 5000)

test('already-cancelled work does not spawn or read', async () => {
  const controller = new AbortController()
  const reason = new Error('cancelled')
  controller.abort(reason)
  let reads = 0
  await assert.rejects(videoFrames({ total: 1, read: async () => { reads++; return Buffer.alloc(1) }, signal: controller.signal }), error => error === reason)
  assert.equal(reads, 0)
})
