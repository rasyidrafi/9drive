import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { renderManualFrame } from '../src/modules/renditions/manual-frame.js'

const exec = promisify(execFile)
const signal = () => new AbortController().signal
let available = false, realFfmpeg = '', rotationSupported = false
test.before(async () => {
  try {
    await exec('ffprobe', ['-version'])
    const { stdout } = await exec('ffmpeg', ['-hide_banner', '-encoders'])
    available = stdout.includes('libx264') && stdout.includes(' png ')
    realFfmpeg = execFileSync('which', ['ffmpeg'], { encoding: 'utf8' }).trim()
    rotationSupported = (await exec('ffmpeg', ['-h', 'full'], { maxBuffer: 4 * 1024 * 1024 })).stdout.includes('-display_rotation')
  } catch { /* The real binaries and encoders are optional on developer machines. */ }
})

async function ffmpeg(args: string[]): Promise<void> {
  await exec('ffmpeg', ['-hide_banner', '-nostdin', '-v', 'error', '-y', ...args], { timeout: 90_000, maxBuffer: 2 * 1024 * 1024 })
}

async function temporary(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'rendition-manual-frame-test-'))
  try { await fn(dir) } finally { await rm(dir, { recursive: true, force: true }) }
}

async function hash(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

// Three two-second solid-colour segments (red, lime, blue) at 10fps in a
// single long GOP, so only accurate seeking lands on the intended frame.
async function segmentFixture(path: string): Promise<void> {
  await ffmpeg(['-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=10:d=2',
    '-f', 'lavfi', '-i', 'color=c=lime:s=320x180:r=10:d=2',
    '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=10:d=2',
    '-filter_complex', '[0][1]concat=n=2:v=1:a=0[c1];[c1][2]concat=n=2:v=1:a=0',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-threads:v', '1', '-g', '250', path])
}

async function centerColor(image: Buffer): Promise<[number, number, number]> {
  const metadata = await sharp(image).metadata()
  assert.equal(metadata.format, 'webp')
  const width = metadata.width!, height = metadata.height!
  const raw = await sharp(image).extract({
    left: Math.floor(width / 2), top: Math.floor(height / 2), width: 1, height: 1,
  }).raw().toBuffer()
  return [raw[0], raw[1], raw[2]]
}

function assertDominant([r, g, b]: [number, number, number], channel: 'red' | 'lime' | 'blue'): void {
  const values = { red: r, lime: g, blue: b }
  const others = Object.entries(values).filter(([name]) => name !== channel).map(([, v]) => v)
  assert.ok(values[channel] > 150, `${channel} dominant in rgb(${r},${g},${b})`)
  assert.ok(others.every(v => v < 100), `${channel} dominant in rgb(${r},${g},${b})`)
}

async function dimensions(image: Buffer): Promise<[number, number]> {
  const metadata = await sharp(image).metadata()
  assert.equal(metadata.format, 'webp')
  assert.equal(metadata.pages ?? 1, 1, 'still webp')
  return [metadata.width!, metadata.height!]
}

test('extracts the displayed frame at the timestamp from both outputs', async t => {
  if (!available) return t.skip('FFmpeg, ffprobe, libx264 and PNG required')
  await temporary(async dir => {
    const input = join(dir, 'segments.mp4')
    await segmentFixture(input)
    const before = await hash(input)
    const filesBefore = await readdir(dir)
    const cases: [number, 'red' | 'lime' | 'blue'][] = [
      [0, 'red'],
      [1_000, 'red'],
      [1_950, 'red'], // displayed frame is the one at 1.9s, not the next at 2.0s
      [2_000, 'lime'], // exact segment boundary
      [3_000, 'lime'],
      [5_000, 'blue'],
      [5_999, 'blue'], // last displayed frame interval
    ]
    for (const [timestampMs, color] of cases) {
      const { thumbnail, poster } = await renderManualFrame(input, { mimeType: 'video/mp4', timestampMs, signal: signal() })
      assert.ok(Buffer.isBuffer(thumbnail) && Buffer.isBuffer(poster))
      assert.deepEqual(await dimensions(thumbnail), [320, 180], 'thumbnail never enlarges')
      assert.deepEqual(await dimensions(poster), [320, 180], 'poster never enlarges')
      assertDominant(await centerColor(thumbnail), color)
      assertDominant(await centerColor(poster), color)
    }
    assert.equal(await hash(input), before, 'input is not modified')
    assert.deepEqual(await readdir(dir), filesBefore, 'no temporary files are left behind')
  })
})

test('bounds long edges at 384 and 1280 without enlarging, including odd sizes', async t => {
  if (!available) return t.skip('FFmpeg, ffprobe, libx264 and PNG required')
  await temporary(async dir => {
    const cases: [string, string[], [number, number], [number, number]][] = [
      ['fhd.mp4', ['testsrc2=size=1920x1080:rate=10:duration=1', '-pix_fmt', 'yuv420p'], [384, 216], [1280, 720]],
      ['portrait.mp4', ['testsrc2=size=720x1280:rate=10:duration=1', '-pix_fmt', 'yuv420p'], [216, 384], [720, 1280]],
      // Odd display size: outputs stay even and never exceed the source.
      ['odd.mp4', ['testsrc2=size=401x299:rate=10:duration=1', '-pix_fmt', 'yuv444p'], [384, 286], [400, 298]],
      ['small.mp4', ['testsrc2=size=160x90:rate=10:duration=1', '-pix_fmt', 'yuv420p'], [160, 90], [160, 90]],
    ]
    for (const [name, lavfi, thumbDims, posterDims] of cases) {
      const input = join(dir, name)
      await ffmpeg(['-f', 'lavfi', '-i', lavfi[0], '-c:v', 'libx264', '-preset', 'ultrafast', '-threads:v', '1', ...lavfi.slice(1), input])
      const { thumbnail, poster } = await renderManualFrame(input, { mimeType: 'video/mp4', timestampMs: 500, signal: signal() })
      assert.deepEqual(await dimensions(thumbnail), thumbDims, `${name} thumbnail`)
      assert.deepEqual(await dimensions(poster), posterDims, `${name} poster`)
      assert.ok(thumbnail.length > 0 && poster.length >= thumbnail.length)
    }
  })
})

test('preserves displayed aspect for anamorphic (non-square pixel) sources', async t => {
  if (!available) return t.skip('FFmpeg, ffprobe, libx264 and PNG required')
  await temporary(async dir => {
    const input = join(dir, 'anamorphic.mp4')
    await ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=400x300:rate=10:duration=1', '-vf', 'setsar=2/1',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-threads:v', '1', input])
    const { thumbnail, poster } = await renderManualFrame(input, { mimeType: 'video/mp4', timestampMs: 500, signal: signal() })
    // Displayed size is 800x300; square-pixel outputs keep that aspect.
    assert.deepEqual(await dimensions(thumbnail), [384, 144])
    assert.deepEqual(await dimensions(poster), [800, 300])
  })
})

test('applies container display rotation', async t => {
  if (!available || !rotationSupported) return t.skip('FFmpeg with display rotation required')
  await temporary(async dir => {
    const base = join(dir, 'base.mp4'), input = join(dir, 'rotated.mp4')
    await ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=10:duration=2',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-threads:v', '1', base])
    await ffmpeg(['-display_rotation', '90', '-i', base, '-c', 'copy', input])
    const { thumbnail, poster } = await renderManualFrame(input, { mimeType: 'video/mp4', timestampMs: 1_000, signal: signal() })
    assert.deepEqual(await dimensions(thumbnail), [216, 384])
    assert.deepEqual(await dimensions(poster), [360, 640])
  })
})

test('rejects invalid, beyond-duration, missing and unsupported inputs', async t => {
  if (!available) return t.skip('FFmpeg, ffprobe, libx264 and PNG required')
  await temporary(async dir => {
    const input = join(dir, 'segments.mp4')
    await segmentFixture(input)
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await assert.rejects(renderManualFrame(input, { mimeType: 'video/mp4', timestampMs: bad, signal: signal() }), /invalid timestamp/)
    }
    await assert.rejects(renderManualFrame(input, { mimeType: 'video/mp4', timestampMs: 6_000, signal: signal() }), /beyond video duration/)
    await assert.rejects(renderManualFrame(input, { mimeType: 'video/mp4', timestampMs: 60_000, signal: signal() }), /beyond video duration/)
    await assert.rejects(renderManualFrame(join(dir, 'missing.mp4'), { mimeType: 'video/mp4', timestampMs: 0, signal: signal() }), /invalid video input/)
    await writeFile(join(dir, 'empty.mp4'), '')
    await assert.rejects(renderManualFrame(join(dir, 'empty.mp4'), { mimeType: 'video/mp4', timestampMs: 0, signal: signal() }), /invalid video input/)
    const garbage = join(dir, 'garbage.mp4')
    await writeFile(garbage, 'not a video')
    await assert.rejects(renderManualFrame(garbage, { mimeType: 'video/mp4', timestampMs: 0, signal: signal() }), /probe failed/)
    const audio = join(dir, 'audio.m4a')
    await ffmpeg(['-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono', '-t', '4', '-c:a', 'aac', audio])
    await assert.rejects(renderManualFrame(audio, { mimeType: 'video/mp4', timestampMs: 0, signal: signal() }), /video stream missing/)
  })
})

test('pre-abort and mid-flight abort reject without producing output', async t => {
  if (!available) return t.skip('FFmpeg, ffprobe, libx264 and PNG required')
  await temporary(async dir => {
    const input = join(dir, 'segments.mp4')
    await segmentFixture(input)
    const pre = new AbortController()
    pre.abort()
    await assert.rejects(renderManualFrame(input, { mimeType: 'video/mp4', timestampMs: 1_000, signal: pre.signal }), (error: Error) =>
      error.name === 'AbortError' && /aborted/i.test(error.message))
    const controller = new AbortController()
    const running = renderManualFrame(input, { mimeType: 'video/mp4', timestampMs: 1_000, signal: controller.signal })
    controller.abort()
    await assert.rejects(running, (error: Error) => error.name === 'AbortError' && /aborted/i.test(error.message))
    // A fresh signal still renders afterwards; no state was poisoned.
    const { poster } = await renderManualFrame(input, { mimeType: 'video/mp4', timestampMs: 1_000, signal: signal() })
    assertDominant(await centerColor(poster), 'red')
  })
})

test('cancellation kills and reaps the extractor', async t => {
  if (!available) return t.skip('FFmpeg, ffprobe, libx264 and PNG required')
  await temporary(async dir => {
    const input = join(dir, 'source.mp4'), bin = join(dir, 'bin'), pidFile = join(dir, 'pid')
    await ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10:duration=2',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-threads:v', '1', input])
    const before = await hash(input)
    await mkdir(bin)
    const script = `#!/bin/sh\ncase " $* " in *' image2pipe '*) echo $$ > '${pidFile}'; exec /bin/sleep 60;; esac\nexec '${realFfmpeg}' "$@"\n`
    await writeFile(join(bin, 'ffmpeg'), script, { mode: 0o755 })
    const oldPath = process.env.PATH
    process.env.PATH = `${bin}:${oldPath ?? ''}`
    const controller = new AbortController(), running = renderManualFrame(input, { mimeType: 'video/mp4', timestampMs: 500, signal: controller.signal })
    try {
      let pid = 0
      for (let i = 0; i < 400; i++) {
        try { pid = Number(await readFile(pidFile, 'utf8')); break } catch { await new Promise(resolve => setTimeout(resolve, 25)) }
      }
      assert.ok(pid > 0, 'extractor started')
      controller.abort()
      await assert.rejects(running, /aborted/)
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
      assert.equal(await hash(input), before)
    } finally {
      controller.abort()
      await running.catch(() => {})
      if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath
    }
  })
})
