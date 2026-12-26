import assert from 'node:assert/strict'
import childProcess, { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { watch } from 'node:fs'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { deflateSync } from 'node:zlib'
import sharp from 'sharp'
import { sequenceFrames } from '../src/modules/media-frames/sequence.js'

const exec = promisify(execFile)
const signal = () => new AbortController().signal
const signature = Buffer.from('89504e470d0a1a0a', 'hex')

function crc(data: Buffer): number {
  let value = 0xffffffff
  for (const byte of data) {
    value ^= byte
    for (let i = 0; i < 8; i++) value = (value & 1) ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  }
  return (value ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 'ascii')
  data.copy(out, 8)
  out.writeUInt32BE(crc(out.subarray(4, 8 + data.length)), 8 + data.length)
  return out
}

interface Part {
  x?: number; y?: number; width: number; height: number; colour: [number, number, number, number]
  delay?: number; dispose?: number; blend?: number
}

function imageData(part: Part): Buffer {
  const row = Buffer.alloc(1 + part.width * 4)
  for (let x = 0; x < part.width; x++) row.set(part.colour, 1 + x * 4)
  return deflateSync(Buffer.concat(Array.from({ length: part.height }, () => row)))
}

function apng(width: number, height: number, parts: Part[], options: { hiddenDefault?: boolean; orientation?: number } = {}): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8; ihdr[9] = 6
  const actl = Buffer.alloc(8)
  actl.writeUInt32BE(parts.length, 0) // infinite loop; decoder must use one cycle
  const chunks = [signature, chunk('IHDR', ihdr), chunk('acTL', actl)]
  if (options.orientation) {
    const exif = Buffer.alloc(26)
    exif.write('II', 0); exif.writeUInt16LE(42, 2); exif.writeUInt32LE(8, 4)
    exif.writeUInt16LE(1, 8); exif.writeUInt16LE(0x112, 10); exif.writeUInt16LE(3, 12)
    exif.writeUInt32LE(1, 14); exif.writeUInt16LE(options.orientation, 18)
    chunks.push(chunk('eXIf', exif))
  }
  if (options.hiddenDefault) chunks.push(chunk('IDAT', imageData({ width, height, colour: [0, 0, 255, 255] })))
  let seq = 0
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    const fctl = Buffer.alloc(26)
    fctl.writeUInt32BE(seq++, 0); fctl.writeUInt32BE(part.width, 4); fctl.writeUInt32BE(part.height, 8)
    fctl.writeUInt32BE(part.x ?? 0, 12); fctl.writeUInt32BE(part.y ?? 0, 16)
    fctl.writeUInt16BE(part.delay ?? 1, 20); fctl.writeUInt16BE(1, 22)
    fctl[24] = part.dispose ?? 0; fctl[25] = part.blend ?? 0
    chunks.push(chunk('fcTL', fctl))
    const encoded = imageData(part)
    if (!i && !options.hiddenDefault) chunks.push(chunk('IDAT', encoded))
    else {
      const fdat = Buffer.alloc(encoded.length + 4)
      fdat.writeUInt32BE(seq++, 0); encoded.copy(fdat, 4)
      chunks.push(chunk('fdAT', fdat))
    }
  }
  chunks.push(chunk('IEND', Buffer.alloc(0)))
  return Buffer.concat(chunks)
}

function pixel(frame: { rgba: Buffer; width: number }, x: number, y: number): number[] {
  const offset = (y * frame.width + x) * 4
  return [...frame.rgba.subarray(offset, offset + 4)]
}

let ffmpeg = false
test.before(async () => {
  try { await exec('ffmpeg', ['-version']); ffmpeg = true } catch { /* optional in a local checkout */ }
})

test('APNG uses real delays, composes blend/disposal, and keeps straight alpha', async t => {
  if (!ffmpeg) return t.skip('ffmpeg unavailable')
  const input = apng(4, 3, [
    { width: 4, height: 3, colour: [255, 0, 0, 255], delay: 1 },
    { width: 2, height: 2, colour: [0, 0, 255, 128], delay: 3, blend: 1, dispose: 2 },
    { x: 3, y: 2, width: 1, height: 1, colour: [0, 255, 0, 128], delay: 2, dispose: 1 },
    { x: 2, y: 1, width: 1, height: 1, colour: [255, 255, 255, 255], delay: 4 },
  ])
  const frames = await sequenceFrames(input, { mime: 'image/png', signal: signal() })
  assert.deepEqual(frames.map(frame => frame.time), [0, 0.1, 0.4, 0.6])
  assert.deepEqual(frames.map(frame => frame.timestampMs), [0, 1000, 4000, 6000])
  assert.ok(frames.every(frame => frame.width === 4 && frame.height === 3 && frame.rgba.length === 48))
  assert.deepEqual(pixel(frames[0], 0, 0), [255, 0, 0, 255])
  const blended = pixel(frames[1], 0, 0)
  assert.ok(Math.abs(blended[0] - 127) <= 1 && blended[1] === 0 && Math.abs(blended[2] - 128) <= 1 && blended[3] === 255)
  assert.deepEqual(pixel(frames[1], 3, 2), [255, 0, 0, 255])
  assert.deepEqual(pixel(frames[2], 0, 0), [255, 0, 0, 255], 'restore previous removes the blue rectangle')
  assert.deepEqual(pixel(frames[2], 3, 2), [0, 255, 0, 128], 'source replaces rather than blends')
  assert.equal(pixel(frames[3], 3, 2)[3], 0, 'background disposal clears the green rectangle')
  assert.deepEqual(pixel(frames[3], 2, 1), [255, 255, 255, 255])
})

test('APNG uses 100 ms for a zero delay and preserves valid short delays', async t => {
  if (!ffmpeg) return t.skip('ffmpeg unavailable')
  const input = apng(2, 2, Array.from({ length: 4 }, (_, i) => ({
    width: 2, height: 2, colour: [i * 40, 0, 0, 255] as [number, number, number, number],
  })))
  let offset = 8
  let frame = 0
  while (offset < input.length) {
    const length = input.readUInt32BE(offset)
    if (input.toString('ascii', offset + 4, offset + 8) === 'fcTL') {
      if (frame === 0) { input.writeUInt16BE(0, offset + 28); input.writeUInt16BE(0, offset + 30) }
      if (frame === 1) { input.writeUInt16BE(1, offset + 28); input.writeUInt16BE(200, offset + 30) }
      if (frame === 2) { input.writeUInt16BE(1, offset + 28); input.writeUInt16BE(0, offset + 30) }
      if (frame === 3) { input.writeUInt16BE(1, offset + 28); input.writeUInt16BE(2, offset + 30) }
      input.writeUInt32BE(crc(input.subarray(offset + 4, offset + 8 + length)), offset + 8 + length)
      frame++
    }
    offset += length + 12
  }
  const frames = await sequenceFrames(input, { mime: 'image/png', signal: signal() })
  assert.equal(frames[0].time, 0)
  // The two very brief frames lie between target times, but their actual
  // 5 ms and 10 ms delays still contribute to the final frame's timestamp.
  assert.ok(frames.some(candidate => Math.abs(candidate.time - 0.115 / 0.615) < 1e-8))
  assert.ok(frames.some(candidate => Math.abs(candidate.timestampMs - 115) <= 1))
  const last = frames.at(-1)!
  assert.equal(pixel(last, 0, 0)[0], 120, 'planned times and decoded frame indices stay aligned')
})

test('APNG excludes a non-animated default image and honours EXIF rotation', async t => {
  if (!ffmpeg) return t.skip('ffmpeg unavailable')
  const input = apng(4, 2, [
    { width: 4, height: 2, colour: [255, 0, 0, 255] },
    { x: 3, y: 0, width: 1, height: 1, colour: [0, 255, 0, 255] },
  ], { hiddenDefault: true, orientation: 6 })
  const frames = await sequenceFrames(input, { mime: 'image/png', signal: signal() })
  assert.deepEqual(frames.map(frame => [frame.width, frame.height, frame.time]), [[2, 4, 0], [2, 4, 0.5]])
  assert.deepEqual(frames.map(frame => frame.timestampMs), [0, 1000])
  assert.deepEqual(pixel(frames[0], 0, 0), [255, 0, 0, 255], 'blue default image is not a timed frame')
  assert.deepEqual(pixel(frames[1], 1, 3), [0, 255, 0, 255])
})

test('APNG colour profiles are converted to sRGB on the composited frame', async t => {
  if (!ffmpeg) return t.skip('ffmpeg unavailable')
  const reference = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#ff331180' } })
    .withIccProfile('p3').png().toBuffer()
  const expected = await sharp(reference).toColourspace('srgb').ensureAlpha().raw().toBuffer()
  const rawP3 = await sharp(reference).keepIccProfile().raw().toBuffer()
  const colour = [...rawP3.subarray(0, 4)] as [number, number, number, number]
  const profileAt = reference.indexOf('iCCP') - 4
  assert.ok(profileAt > 0)
  const profileEnd = profileAt + 12 + reference.readUInt32BE(profileAt)
  const profile = reference.subarray(profileAt, profileEnd)
  const input = apng(2, 2, [
    { width: 2, height: 2, colour },
    { width: 2, height: 2, colour },
  ])
  const withProfile = Buffer.concat([input.subarray(0, 33), profile, input.subarray(33)])
  const frames = await sequenceFrames(withProfile, { mime: 'image/png', signal: signal() })
  assert.equal(frames.length, 2)
  for (const frame of frames) assert.deepEqual(frame.rgba, expected)
})

test('APNG scales down only, and bounds a long cycle to at most 240 decoded frames', async t => {
  if (!ffmpeg) return t.skip('ffmpeg unavailable')
  const large = apng(640, 200, [
    { width: 640, height: 200, colour: [255, 0, 0, 255] },
    { width: 640, height: 200, colour: [0, 255, 0, 255] },
  ])
  const scaled = await sequenceFrames(large, { mime: 'image/png', signal: signal() })
  assert.deepEqual(scaled.map(f => [f.width, f.height]), [[384, 120], [384, 120]])
  const long = apng(1, 1, Array.from({ length: 300 }, (_, i) => ({ width: 1, height: 1, colour: [i % 256, 0, 0, 255] as [number, number, number, number] })))
  const bounded = await sequenceFrames(long, { mime: 'image/png', signal: signal() })
  assert.ok(bounded.length >= 3 && bounded.length <= 8)
  assert.ok(bounded.at(-1)!.time > 0.6 && bounded.at(-1)!.time < 236 / 300)
  for (const frame of bounded) assert.equal(frame.rgba[0], Math.round(frame.time * 300) % 256)
  for (const frame of bounded) assert.equal(frame.timestampMs, Math.round(frame.time * 300) * 1000)
})

test('static formats stay on the still path and MIME/container mismatches fail closed', async () => {
  const png = await sharp({ create: { width: 10, height: 8, channels: 3, background: 'red' } }).png().toBuffer()
  const avif = await sharp({ create: { width: 10, height: 8, channels: 4, background: '#ff000080' } }).avif().toBuffer()
  assert.deepEqual(await sequenceFrames(png, { mime: 'image/png', signal: signal() }), [])
  assert.deepEqual(await sequenceFrames(avif, { mime: 'image/avif', signal: signal() }), [])
  assert.deepEqual(await sequenceFrames(png, { mime: 'image/webp', signal: signal() }), [])
  await assert.rejects(sequenceFrames(avif, { mime: 'image/png', signal: signal() }))
  await assert.rejects(sequenceFrames(png, { mime: 'image/avif', signal: signal() }))
  await assert.rejects(sequenceFrames(png, { mime: 'image/png', signal: AbortSignal.abort() }))
})

test('malformed APNG metadata, CRCs, huge canvases and oversized input fail before decoding', async () => {
  const original = apng(3, 3, [
    { width: 3, height: 3, colour: [255, 0, 0, 255] },
    { width: 1, height: 1, colour: [0, 0, 255, 255] },
  ])
  const badCrc = Buffer.from(original)
  badCrc[badCrc.indexOf('fcTL') + 4] ^= 1
  await assert.rejects(sequenceFrames(badCrc, { mime: 'image/png', signal: signal() }))
  const truncated = original.subarray(0, original.length - 5)
  await assert.rejects(sequenceFrames(truncated, { mime: 'image/png', signal: signal() }))
  const huge = Buffer.from(original)
  huge.writeUInt32BE(50_000, 16); huge.writeUInt32BE(50_000, 20)
  huge.writeUInt32BE(crc(huge.subarray(12, 29)), 29)
  await assert.rejects(sequenceFrames(huge, { mime: 'image/png', signal: signal() }))
  await assert.rejects(sequenceFrames(Buffer.alloc(16 * 1024 * 1024 + 1), { mime: 'image/png', signal: signal() }))
})

test('real timed AVIF samples across the primary AV1 track, not its still cover item', async t => {
  if (!ffmpeg) return t.skip('ffmpeg unavailable')
  const dir = await mkdtemp(join(tmpdir(), 'media-avif-sequence-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'timeline.avif')
  try {
    await exec('ffmpeg', [
      '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=black:s=64x48:r=5:d=2',
      '-vf', "drawbox=x=0:y=0:w=iw:h=ih:color=red:t=fill:enable='gte(t,0.4)'",
      '-c:v', 'libaom-av1', '-cpu-used', '8', '-threads', '1', '-loop', '0', '-f', 'avif', path,
    ], { timeout: 20_000 })
  } catch { return t.skip('FFmpeg AVIF encoder unavailable on this host') }
  const input = await readFile(path)
  const frames = await sequenceFrames(input, { mime: 'image/avif', signal: signal() })
  assert.ok(frames.length >= 4 && frames.length <= 6)
  assert.equal(frames[0].time, 0)
  assert.ok(frames.some(frame => frame.time >= 0.25 && frame.time < 0.5))
  assert.ok(frames.some(frame => frame.time >= 0.7), 'samples the late third')
  for (let i = 1; i < frames.length; i++) assert.ok(frames[i].timestampMs >= frames[i - 1].timestampMs)
  assert.ok(pixel(frames[0], 20, 20)[0] < 30)
  assert.ok(pixel(frames.at(-1)!, 20, 20)[0] > 200, 'a later frame is actually red')
  assert.ok(frames.every(frame => frame.width === 64 && frame.height === 48 && frame.rgba.length === 64 * 48 * 4))
  const nclx = input.indexOf('nclx')
  if (nclx >= 0) {
    const wideGamut = Buffer.from(input)
    wideGamut.writeUInt16BE(12, nclx + 4) // Display P3 primaries, not sRGB
    await assert.rejects(sequenceFrames(wideGamut, { mime: 'image/avif', signal: signal() }), /unsupported/)
  }
})

test('timed AVIF uses presentation timestamps rather than frame ordinal', async t => {
  if (!ffmpeg) return t.skip('ffmpeg unavailable')
  const dir = await mkdtemp(join(tmpdir(), 'media-avif-vfr-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'variable.avif')
  try {
    await exec('ffmpeg', [
      '-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=48x32:rate=10:duration=0.6',
      '-vf', "setpts='N*N/10/TB'", '-fps_mode', 'vfr',
      '-c:v', 'libaom-av1', '-cpu-used', '8', '-threads', '1', '-f', 'avif', path,
    ], { timeout: 20_000 })
  } catch { return t.skip('FFmpeg variable-rate AVIF encoder unavailable on this host') }
  const frames = await sequenceFrames(await readFile(path), { mime: 'image/avif', signal: signal() })
  const expected = [0, 0.1 / 2.6, 0.4 / 2.6, 0.9 / 2.6, 1.6 / 2.6]
  assert.equal(frames.length, expected.length)
  frames.forEach((frame, i) => assert.ok(Math.abs(frame.time - expected[i]) < 1e-8))
})

test('timed AVIF alpha track is paired to its primary track, not treated as depth', async t => {
  if (!ffmpeg) return t.skip('ffmpeg unavailable')
  const dir = await mkdtemp(join(tmpdir(), 'media-avif-alpha-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'alpha.avif')
  try {
    await exec('ffmpeg', [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'color=red:s=48x32:r=5:d=2',
      '-f', 'lavfi', '-i', 'color=black:s=48x32:r=5:d=2,format=gray',
      '-filter_complex', "[1:v]drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='gte(t,0.4)',format=gray[a]",
      '-map', '0:v', '-map', '[a]', '-c:v', 'libaom-av1', '-cpu-used', '8',
      '-pix_fmt:v:0', 'yuv420p', '-pix_fmt:v:1', 'gray', '-threads', '1', '-f', 'avif', path,
    ], { timeout: 20_000 })
  } catch { return t.skip('FFmpeg animated AVIF alpha encoder unavailable on this host') }
  const input = await readFile(path)
  const frames = await sequenceFrames(input, { mime: 'image/avif', signal: signal() })
  assert.ok(frames.length >= 4)
  assert.ok(pixel(frames[0], 20, 20)[3] < 8, 'opening alpha must stay transparent')
  assert.ok(pixel(frames.at(-1)!, 20, 20)[3] > 247, 'later alpha is opaque')
  assert.ok(pixel(frames.at(-1)!, 20, 20)[0] > 200, 'colour is from the primary, not alpha')
  const depth = Buffer.from(input)
  const alphaUrn = depth.lastIndexOf('auxiliary:alpha')
  assert.ok(alphaUrn > 0)
  depth.write('auxiliary:depth', alphaUrn)
  await assert.rejects(sequenceFrames(depth, { mime: 'image/avif', signal: signal() }), /unsupported/)
})

test('decoder cancellation kills the subprocess and overflow is bounded', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'media-sequence-child-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const binary = join(dir, 'ffmpeg')
  const pidfile = join(dir, 'pid')
  const argsfile = join(dir, 'args')
  const readyfile = join(dir, 'ready')
  await writeFile(binary, `#!${process.execPath}\nconst fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(pidfile)}, String(process.pid)); fs.writeFileSync(${JSON.stringify(argsfile)}, JSON.stringify(process.argv.slice(2))); fs.writeFileSync(${JSON.stringify(readyfile)}, 'ready'); process.stdin.resume(); setInterval(() => {}, 1000)\n`)
  await chmod(binary, 0o700)
  const before = process.env.PATH
  process.env.PATH = dir
  t.after(() => { process.env.PATH = before })
  const input = apng(2, 2, [
    { width: 2, height: 2, colour: [255, 0, 0, 255] },
    { width: 2, height: 2, colour: [0, 255, 0, 255] },
  ])
  const controller = new AbortController()
  t.after(() => controller.abort())
  const ready = new Promise<void>((resolve, reject) => {
    const watcher = watch(dir, (_event, name) => {
      if (name?.toString() !== 'ready') return
      clearTimeout(timer); watcher.close(); resolve()
    })
    const timer = setTimeout(() => { watcher.close(); reject(new Error('mock decoder did not start')) }, 5_000)
  })
  const promise = sequenceFrames(input, { mime: 'image/png', signal: controller.signal })
  await ready
  controller.abort()
  await assert.rejects(promise, /aborted/)
  const pid = Number(await readFile(pidfile, 'utf8'))
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  const args = JSON.parse(await readFile(argsfile, 'utf8')) as string[]
  for (const [option, value] of [['-protocol_whitelist', 'pipe'], ['-format_whitelist', 'apng'],
    ['-codec_whitelist', 'apng'], ['-threads', '1'], ['-ignore_loop', '1'], ['-i', 'pipe:0']]) {
    assert.equal(args[args.indexOf(option) + 1], value)
  }
  assert.ok(args.includes('-max_alloc') && args.includes('-max_pixels') && args.includes('-nostdin'))
  assert.equal(args.at(-1), 'pipe:1')

  await writeFile(binary, `#!${process.execPath}\nprocess.stdin.resume(); process.stdout.write(Buffer.alloc(4096));\n`)
  await assert.rejects(sequenceFrames(input, { mime: 'image/png', signal: signal() }))
})

test('sequence abort during spawn waits for child close without writing the image', async t => {
  const controller = new AbortController()
  const input = apng(2, 2, [
    { width: 2, height: 2, colour: [255, 0, 0, 255] },
    { width: 2, height: 2, colour: [0, 255, 0, 255] },
  ])
  const writes = t.mock.fn()
  const child = Object.assign(new EventEmitter(), {
    stdin: Object.assign(new EventEmitter(), { destroy() {}, end: writes }),
    stdout: new EventEmitter(),
    kill: t.mock.fn((): boolean => child.emit('error', new Error('kill failed'))),
  })
  t.mock.method(childProcess, 'spawn', () => {
    controller.abort()
    return child
  })
  const result = sequenceFrames(input, { mime: 'image/png', signal: controller.signal })
  const rejected = assert.rejects(result, /image sequence aborted/)
  assert.equal(child.kill.mock.callCount(), 1)
  assert.equal(writes.mock.callCount(), 0)
  const state = await Promise.race([result.then(() => 'done', () => 'failed'), new Promise(resolve => setImmediate(() => resolve('waiting')))])
  assert.equal(state, 'waiting')
  child.emit('close', null)
  await rejected
})
