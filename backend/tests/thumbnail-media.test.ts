import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { promisify } from 'node:util'
import sharp from 'sharp'
import {
  decodeFirstFramePng, hasMoovBox, synthesizeFaststart,
} from '../src/modules/files/thumbnail-media.js'

const execFileP = promisify(execFile)

async function ffmpegAvailable(): Promise<boolean> {
  try {
    await execFileP('ffmpeg', ['-version'])
    return true
  } catch {
    return false
  }
}

let ffmpegOk = false
const hasFfmpeg = () => ffmpegOk

test.before(async () => { ffmpegOk = await ffmpegAvailable() })

async function makeVideo(dir: string, name: string, color: string, args: string[]) {
  const path = join(dir, name)
  await execFileP('ffmpeg', [
    '-y', '-v', 'error', '-f', 'lavfi',
    '-i', `color=c=${color}:s=320x240:d=2:r=10`,
    ...args, path,
  ])
  const { readFile } = await import('node:fs/promises')
  return readFile(path)
}

async function dims(png: Buffer) {
  const meta = await sharp(png).metadata()
  return [meta.width, meta.height]
}

test('synthesizeFaststart relocates a trailing moov and shifts chunk offsets', async (t) => {
  if (!hasFfmpeg()) return t.skip('ffmpeg not available')
  const dir = mkdtempSync(join(tmpdir(), 'thumbmp4-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // Non-faststart MP4: mdat first, moov at the end. The head window is
  // deliberately far smaller than the file so moov falls outside it.
  const headPath = join(dir, 'big.mp4')
  await execFileP('ffmpeg', [
    '-y', '-v', 'error', '-f', 'lavfi',
    '-i', 'testsrc2=s=640x480:d=10:r=30',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-tag:v', 'avc1', '-b:v', '8M', headPath,
  ])
  const { readFile: readBig } = await import('node:fs/promises')
  const original = await readBig(headPath)
  assert.ok(original.length > 512 * 1024, 'fixture must exceed the head window')
  const head = original.subarray(0, 512 * 1024)
  const tail = original.subarray(Math.max(0, original.length - 512 * 1024))
  assert.equal(hasMoovBox(Buffer.from(head)), false)
  const synth = synthesizeFaststart(Buffer.from(head), Buffer.from(tail), original.length)
  assert.ok(synth)
  const png = await decodeFirstFramePng(synth, new AbortController().signal)
  assert.equal(png.subarray(1, 4).toString('latin1'), 'PNG')
  assert.deepEqual(await dims(png), [640, 480])
})

test('synthesizeFaststart refuses malformed windows', () => {
  assert.equal(synthesizeFaststart(Buffer.alloc(3), Buffer.alloc(3), 100), null)
  const tiny = Buffer.from('00000000')
  assert.equal(synthesizeFaststart(tiny, tiny, 8), null)
})

for (const spec of [
  { name: 'mp4', file: 'v.mp4', args: ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-tag:v', 'avc1'] },
  { name: 'mov', file: 'v.mov', args: ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-tag:v', 'avc1'] },
  { name: 'webm', file: 'v.webm', args: ['-c:v', 'libvpx-vp9', '-b:v', '200k', '-pix_fmt', 'yuv420p'] },
] as const) {
  test(`decodeFirstFramePng extracts a real frame from a ${spec.name} buffer`, async (t) => {
    if (!hasFfmpeg()) return t.skip('ffmpeg not available')
    const dir = mkdtempSync(join(tmpdir(), 'thumbvid-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const video = await makeVideo(dir, spec.file, 'green', spec.args)
    const png = await decodeFirstFramePng(video, new AbortController().signal)
    assert.equal(png.subarray(1, 4).toString('latin1'), 'PNG')
    const [w, h] = await dims(png)
    assert.ok(w && h && w <= 1024 && h <= 1024)
  })
}

test('decodeFirstFramePng downscales without enlarging', async (t) => {
  if (!hasFfmpeg()) return t.skip('ffmpeg not available')
  const dir = mkdtempSync(join(tmpdir(), 'thumbscale-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'big.mp4')
  await execFileP('ffmpeg', [
    '-y', '-v', 'error', '-f', 'lavfi',
    '-i', 'testsrc2=s=2000x1000:d=1:r=10', '-frames:v', '1',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-tag:v', 'avc1', path,
  ])
  const { readFile } = await import('node:fs/promises')
  const png = await decodeFirstFramePng(await readFile(path), new AbortController().signal)
  assert.deepEqual(await dims(png), [1024, 512])
})

test('decodeFirstFramePng decodes an HEVC still (HEIC-shaped MP4)', async (t) => {
  if (!hasFfmpeg()) return t.skip('ffmpeg not available')
  const dir = mkdtempSync(join(tmpdir(), 'thumbheic-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'still.heic')
  await execFileP('ffmpeg', [
    '-y', '-v', 'error', '-f', 'lavfi',
    '-i', 'color=c=yellow:s=1920x960:d=1', '-frames:v', '1',
    '-c:v', 'libx265', '-pix_fmt', 'yuv420p', '-tag:v', 'hvc1', '-f', 'mp4', path,
  ])
  const { readFile } = await import('node:fs/promises')
  const source = await readFile(path)
  const signal = new AbortController().signal
  assert.deepEqual(await dims(await decodeFirstFramePng(source, signal)), [1024, 512])
  assert.deepEqual(await dims(await decodeFirstFramePng(source, signal, 1536)), [1536, 768])
  // Sharp alone must not be able to decode it: the ffmpeg path is required.
  await assert.rejects(sharp(source).resize(32, 32).webp().toBuffer())
})

test('decodeFirstFramePng rejects SVG and garbage without leaking child output', async (t) => {
  if (!hasFfmpeg()) return t.skip('ffmpeg not available')
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>')
  await assert.rejects(
    decodeFirstFramePng(svg, new AbortController().signal),
    (error: Error) => {
      assert.equal(error.message, 'media decode failed')
      return true
    },
  )
  await assert.rejects(
    decodeFirstFramePng(Buffer.alloc(0), new AbortController().signal),
    /media decode failed/,
  )
  await assert.rejects(
    decodeFirstFramePng(Buffer.from('not a video at all'), new AbortController().signal),
    /media decode failed/,
  )
})

test('decodeFirstFramePng honours an already-aborted signal', async (t) => {
  if (!hasFfmpeg()) return t.skip('ffmpeg not available')
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    decodeFirstFramePng(Buffer.from('whatever'), controller.signal),
    /media decode aborted/,
  )
})

test('hasMoovBox detects faststart layouts', async (t) => {
  if (!hasFfmpeg()) return t.skip('ffmpeg not available')
  const dir = mkdtempSync(join(tmpdir(), 'thumbfs-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'fs.mp4')
  await execFileP('ffmpeg', [
    '-y', '-v', 'error', '-f', 'lavfi',
    '-i', 'color=c=red:s=320x240:d=1:r=10', '-frames:v', '10',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-tag:v', 'avc1',
    '-movflags', '+faststart', path,
  ])
  const { readFile } = await import('node:fs/promises')
  assert.equal(hasMoovBox(await readFile(path)), true)
  writeFileSync(join(dir, 'x.bin'), Buffer.alloc(64))
  assert.equal(hasMoovBox(Buffer.alloc(64)), false)
})
