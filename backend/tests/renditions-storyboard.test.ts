import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { renderStoryboard } from '../src/modules/renditions/storyboard.js'

const execFileP = promisify(execFile)
const signal = () => new AbortController().signal

let ffmpeg = false
test.before(async () => {
  try {
    await execFileP('ffmpeg', ['-version'])
    await execFileP('ffprobe', ['-version'])
    const { stdout } = await execFileP('ffmpeg', ['-hide_banner', '-encoders'])
    ffmpeg = stdout.includes('libwebp')
  } catch { /* optional on hosts without FFmpeg/libwebp */ }
})

async function makeVideo(dir: string, name: string, source: string, args: string[]): Promise<string> {
  const path = join(dir, name)
  await execFileP('ffmpeg', [
    '-y', '-v', 'error', '-f', 'lavfi', '-i', source, ...args, path,
  ], { maxBuffer: 1024 * 1024 })
  return path
}

interface Cue {
  start: number
  end: number
  x: number
  y: number
  width: number
  height: number
}

function parseVtt(vtt: string): Cue[] {
  assert.ok(vtt.startsWith('WEBVTT\n\n'), 'WebVTT header')
  assert.ok(vtt.endsWith('\n'), 'trailing newline')
  const blocks = vtt.trim().split('\n\n')
  assert.equal(blocks[0], 'WEBVTT')
  return blocks.slice(1).map(block => {
    const [timing, image, ...extra] = block.split('\n')
    assert.equal(extra.length, 0)
    const match = /^(\d{2}):(\d{2}):(\d{2})\.(\d{3}) --> (\d{2}):(\d{2}):(\d{2})\.(\d{3})$/.exec(timing)
    assert.ok(match, `valid timing line: ${timing}`)
    const toMs = (h: string, m: string, s: string, ms: string) =>
      Number(h) * 3_600_000 + Number(m) * 60_000 + Number(s) * 1000 + Number(ms)
    const ref = /^storyboard\.webp#xywh=(\d+),(\d+),(\d+),(\d+)$/.exec(image)
    assert.ok(ref, `relative sprite reference: ${image}`)
    return {
      start: toMs(match[1], match[2], match[3], match[4]),
      end: toMs(match[5], match[6], match[7], match[8]),
      x: Number(ref[1]), y: Number(ref[2]), width: Number(ref[3]), height: Number(ref[4]),
    }
  })
}

test('renders a real FFmpeg WebP sprite and relative WebVTT cue map', async t => {
  if (!ffmpeg) return t.skip('ffmpeg with libwebp not available')
  const dir = await mkdtemp(join(tmpdir(), 'storyboard-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const video = await makeVideo(dir, 'sample.mp4', 'testsrc2=s=320x180:r=10:d=12', [
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
  ])
  const out = join(dir, 'nested', 'output')
  assert.equal(await renderStoryboard(video, { outputDir: out, signal: signal() }), 'storyboard.vtt')
  assert.deepEqual(await readdir(out).then(files => files.sort()), ['storyboard.vtt', 'storyboard.webp'])

  const vtt = await readFile(join(out, 'storyboard.vtt'), 'utf8')
  assert.ok(!vtt.includes(dir), 'VTT does not contain local paths')
  assert.ok(!vtt.includes('file:'), 'VTT uses a relative reference')
  const cues = parseVtt(vtt)
  assert.deepEqual(cues.map(cue => [cue.start, cue.end]), [
    [0, 5_000], [5_000, 10_000], [10_000, 12_000],
  ])
  assert.deepEqual(cues.map(cue => [cue.x, cue.y, cue.width, cue.height]), [
    [0, 0, 160, 90], [160, 0, 160, 90], [320, 0, 160, 90],
  ])

  const spritePath = join(out, 'storyboard.webp')
  const metadata = await sharp(spritePath).metadata()
  assert.equal(metadata.format, 'webp')
  assert.equal(metadata.width, 480)
  assert.equal(metadata.height, 90)
  assert.equal(metadata.pages ?? 1, 1)
  for (const cue of cues) {
    assert.ok(cue.x + cue.width <= metadata.width)
    assert.ok(cue.y + cue.height <= metadata.height)
  }

  // Each referenced cell contains a real, distinct decoded frame, not padding.
  const hashes = new Set<string>()
  for (const cue of cues) {
    const tile = await sharp(spritePath).extract({
      left: cue.x, top: cue.y, width: cue.width, height: cue.height,
    }).raw().toBuffer()
    hashes.add(createHash('sha256').update(tile).digest('hex'))
  }
  assert.equal(hashes.size, cues.length)
})

test('fits a portrait video into uniform tiles and clamps the final cue', async t => {
  if (!ffmpeg) return t.skip('ffmpeg with libwebp not available')
  const dir = await mkdtemp(join(tmpdir(), 'storyboard-portrait-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const video = await makeVideo(dir, 'portrait.mp4', 'testsrc2=s=180x320:r=10:d=6', [
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
  ])
  const out = join(dir, 'out')
  assert.equal(await renderStoryboard(video, { outputDir: out, signal: signal() }), 'storyboard.vtt')
  const cues = parseVtt(await readFile(join(out, 'storyboard.vtt'), 'utf8'))
  assert.deepEqual(cues.map(cue => [cue.start, cue.end, cue.x, cue.y, cue.width, cue.height]), [
    [0, 5_000, 0, 0, 160, 90],
    [5_000, 6_000, 160, 0, 160, 90],
  ])
  const metadata = await sharp(join(out, 'storyboard.webp')).metadata()
  assert.deepEqual([metadata.format, metadata.width, metadata.height], ['webp', 320, 90])
})

test('supports WebM input and VP9 decoding', async t => {
  if (!ffmpeg) return t.skip('ffmpeg with libwebp not available')
  const dir = await mkdtemp(join(tmpdir(), 'storyboard-webm-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const video = await makeVideo(dir, 'sample.webm', 'testsrc2=s=160x90:r=5:d=7', [
    '-c:v', 'libvpx-vp9', '-b:v', '100k', '-pix_fmt', 'yuv420p',
  ])
  const out = join(dir, 'out')
  assert.equal(await renderStoryboard(video, { outputDir: out, signal: signal() }), 'storyboard.vtt')
  const cues = parseVtt(await readFile(join(out, 'storyboard.vtt'), 'utf8'))
  assert.deepEqual(cues.map(cue => [cue.start, cue.end, cue.x, cue.y]), [
    [0, 5_000, 0, 0], [5_000, 7_000, 160, 0],
  ])
  const metadata = await sharp(join(out, 'storyboard.webp')).metadata()
  assert.deepEqual([metadata.format, metadata.width, metadata.height], ['webp', 320, 90])
})

test('caps long videos at 100 tiles in a 10x10 sprite and covers the full timeline', async t => {
  if (!ffmpeg) return t.skip('ffmpeg with libwebp not available')
  const dir = await mkdtemp(join(tmpdir(), 'storyboard-long-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const video = await makeVideo(dir, 'long.mp4', 'color=c=blue:s=160x90:r=1:d=600', [
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
  ])
  const out = join(dir, 'out')
  assert.equal(await renderStoryboard(video, { outputDir: out, signal: signal() }), 'storyboard.vtt')
  const cues = parseVtt(await readFile(join(out, 'storyboard.vtt'), 'utf8'))
  assert.equal(cues.length, 100)
  assert.equal(cues[0].start, 0)
  assert.equal(cues[0].end, 6_000)
  assert.equal(cues.at(-1)?.start, 594_000)
  assert.equal(cues.at(-1)?.end, 600_000)
  assert.equal(Math.max(...cues.map(cue => cue.x)), 1_440)
  assert.equal(Math.max(...cues.map(cue => cue.y)), 810)
  const metadata = await sharp(join(out, 'storyboard.webp')).metadata()
  assert.deepEqual([metadata.format, metadata.width, metadata.height], ['webp', 1600, 900])
})

test('returns undefined and writes nothing for unsupported or missing video', async t => {
  if (!ffmpeg) return t.skip('ffmpeg with libwebp not available')
  const dir = await mkdtemp(join(tmpdir(), 'storyboard-unsupported-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const out = join(dir, 'out')
  assert.equal(await renderStoryboard(join(dir, 'missing.mp4'), { outputDir: out, signal: signal() }), undefined)
  await writeFile(join(dir, 'garbage.mp4'), 'not a video')
  assert.equal(await renderStoryboard(join(dir, 'garbage.mp4'), { outputDir: out, signal: signal() }), undefined)

  const audio = await makeVideo(dir, 'audio.m4a', 'anullsrc=r=44100:cl=mono', [
    '-t', '4', '-c:a', 'aac',
  ])
  assert.equal(await renderStoryboard(audio, { outputDir: out, signal: signal() }), undefined)
  await assert.rejects(readdir(out), /ENOENT/, 'output directory is not created for skipped videos')
})

test('aborting rejects with AbortError and never publishes partial outputs', async t => {
  if (!ffmpeg) return t.skip('ffmpeg with libwebp not available')
  const dir = await mkdtemp(join(tmpdir(), 'storyboard-abort-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const video = await makeVideo(dir, 'sample.mp4', 'testsrc2=s=320x180:r=10:d=12', [
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
  ])
  const out = join(dir, 'out')
  const pre = new AbortController()
  pre.abort()
  await assert.rejects(renderStoryboard(video, { outputDir: out, signal: pre.signal }), (error: Error) =>
    error.name === 'AbortError' && /aborted/i.test(error.message))
  await assert.rejects(readdir(out), /ENOENT/)

  const controller = new AbortController()
  const pending = renderStoryboard(video, { outputDir: out, signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, (error: Error) => error.name === 'AbortError')
  await assert.rejects(readdir(out), /ENOENT/)
})
