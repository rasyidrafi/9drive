import { renderStillPreview } from '../../src/modules/ai/still-preview-render.js'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstat, mkdtemp, open, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import sharp from 'sharp'
import { execute } from '../../src/modules/ai/preview-remote-engine.js'

const signal = new AbortController().signal

async function tempDir(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'preview-engine-'))
  t.after(async () => { await rm(dir, { recursive: true, force: true }) })
  return dir
}

async function pngFixture(width = 64, height = 32) {
  return await sharp({
    create: { width, height, channels: 3, background: '#336699' },
  }).png().toBuffer()
}

test('renders a bounded WebP preview frame into flat private output files', async (t) => {
  const dir = await tempDir(t)
  const source = await pngFixture()
  const input = join(dir, 'input')
  const outputDir = join(dir, 'out', 'nested')
  await writeFile(input, source)

  const result = await execute({
    task: 'ai.preview',
    input,
    outputDir,
    params: { mediaTask: 'image.ocr', mimeType: 'image/png', edge: 1536, singleFrame: false },
    signal,
  })
  const frames = result.frames as Array<{ file: string; timestampMs: number }>
  assert.equal(frames.length, 1)
  assert.equal(frames[0].file, 'frame-0.webp')
  assert.equal(frames[0].timestampMs, 0)
  const target = join(outputDir, frames[0].file)
  const info = await lstat(target)
  assert.equal(info.mode & 0o077, 0)
  const bytes = await readFile(target)
  const metadata = await sharp(bytes).metadata()
  assert.equal(metadata.format, 'webp')
  assert.equal(metadata.width, 64)
  assert.equal(metadata.height, 32)
  assert.ok(bytes.length > 0 && bytes.length <= 2 * 1024 * 1024)
})

test('renders deterministic animated preview frames in chronological order', async (t) => {
  const dir = await tempDir(t)
  const width = 64
  const pageHeight = 16
  const levels = [0, 60, 180]
  const raw = Buffer.concat(levels.map(value => Buffer.alloc(width * pageHeight * 3, value)))
  const source = await sharp(raw, {
    raw: { width, height: pageHeight * levels.length, pageHeight, channels: 3 },
  }).webp({ delay: levels.map(() => 100), lossless: true }).toBuffer()
  const input = join(dir, 'input')
  const outputDir = join(dir, 'out')
  await writeFile(input, source)

  const result = await execute({
    task: 'ai.preview',
    input,
    outputDir,
    params: { mediaTask: 'image.ocr', mimeType: 'image/webp', edge: 1536 },
    signal,
  })
  const frames = result.frames as Array<{ file: string; timestampMs: number }>
  const reference = await renderStillPreview({ input: source, mimeType: 'image/webp', task: 'image.ocr', edge: 1536, singleFrame: false, signal })
  assert.ok(frames.length > 1)
  assert.deepEqual(frames.map(frame => frame.timestampMs), reference.map(frame => frame.timestampMs))
  for (const frame of frames) {
    const metadata = await sharp(join(outputDir, frame.file)).metadata()
    assert.equal(metadata.format, 'webp')
    assert.equal(metadata.pages ?? 1, 1)
  }
})

test('renders a video preview through bounded file ranges', async (t) => {
  const dir = await tempDir(t)
  const source = execFileSync('ffmpeg', [
    '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=128x96:r=8:d=1',
    '-c:v', 'mpeg4', '-q:v', '10', '-g', '4', '-movflags', 'frag_keyframe+empty_moov',
    '-f', 'mp4', 'pipe:1',
  ])
  const input = join(dir, 'input')
  const outputDir = join(dir, 'out')
  await writeFile(input, source)

  const result = await execute({
    task: 'ai.preview',
    input,
    outputDir,
    params: { mediaTask: 'face.analysis', mimeType: 'video/mp4', edge: 1536, singleFrame: false },
    signal,
  })
  const frames = result.frames as Array<{ file: string; timestampMs: number }>
  assert.ok(frames.length > 0 && frames.length <= 4)
  for (const frame of frames) {
    const metadata = await sharp(join(outputDir, frame.file)).metadata()
    assert.equal(metadata.format, 'webp')
    assert.ok((metadata.width ?? 0) <= 1536 && (metadata.height ?? 0) <= 1536)
  }
})

test('rejects invalid tasks, parameters, paths, oversized stills and cancellation', async (t) => {
  const dir = await tempDir(t)
  const source = await pngFixture()
  const input = join(dir, 'input')
  await writeFile(input, source)
  const outputDir = join(dir, 'out')
  const base = {
    task: 'ai.preview',
    input,
    outputDir,
    params: { mediaTask: 'image.ocr', mimeType: 'image/png', edge: 1536 },
    signal,
  }
  await assert.rejects(execute({ ...base, task: 'image.ocr' }), /Unsupported preview task/)
  await assert.rejects(execute({ ...base, params: { ...base.params, edge: 512 } }), /Invalid preview edge/)
  await assert.rejects(execute({ ...base, params: { ...base.params, mimeType: 'application/pdf' } }), /Unsupported preview MIME type/)
  await assert.rejects(execute({ ...base, params: { ...base.params, mediaTask: 'unknown.task' } }), /Invalid preview media task/)
  await assert.rejects(execute({ ...base, params: { ...base.params, singleFrame: 'yes' } }), /Invalid preview frame mode/)
  await assert.rejects(execute({ ...base, input: 'relative-input' }), /Invalid input path/)
  await assert.rejects(execute({ ...base, outputDir: 'relative-output' }), /Invalid output path/)
  await assert.rejects(execute({ ...base, params: { mediaTask: 'image.ocr', mimeType: 'video/mp4' } }), /Unsupported video preview task/)
  await assert.rejects(execute({ ...base, signal: AbortSignal.abort() }))

  const large = join(dir, 'large')
  const handle = await open(large, 'w')
  await handle.close()
  await truncate(large, 16_777_217)
  await assert.rejects(execute({ ...base, input: large }), /Preview input too large/)
})
