import { onTestFinished, test } from 'bun:test'
import { renderStillPreview } from '../../src/modules/ai/still-preview-render.js'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstat, mkdtemp, open, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { execute } from '../../src/modules/ai/preview-remote-engine.js'
import { MAX_FACE_BINARY_BYTES, MAX_FACE_FRAME_BYTES } from '../../src/modules/ai/frame-wire.js'
import { localFixtureScenarios, prepareScenarioFixture } from './adaptive-face-local-fixtures.js'

const signal = new AbortController().signal

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'preview-engine-'))
  onTestFinished(async () => { await rm(dir, { recursive: true, force: true }) })
  return dir
}

async function pngFixture(width = 64, height = 32) {
  return await sharp({
    create: { width, height, channels: 3, background: '#336699' },
  }).png().toBuffer()
}

test('renders a bounded WebP preview frame into flat private output files', async () => {
  const dir = await tempDir()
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

test('adaptive face requests are marked and still media remains single frame', async () => {
  const dir = await tempDir()
  const input = join(dir, 'input')
  const outputDir = join(dir, 'out')
  await writeFile(input, await pngFixture())

  const result = await execute({
    task: 'ai.preview',
    input,
    outputDir,
    params: {
      mediaTask: 'face.analysis',
      mimeType: 'image/png',
      edge: 1536,
      adaptiveFace: true,
    },
    signal,
  })
  assert.equal(result.adaptiveFace, true)
  assert.equal((result.frames as unknown[]).length, 1)

  await assert.rejects(execute({
    task: 'ai.preview',
    input,
    outputDir: join(dir, 'invalid-out'),
    params: {
      mediaTask: 'image.ocr',
      mimeType: 'image/png',
      adaptiveFace: true,
    },
    signal,
  }), /Unsupported adaptive face preview task/)

  const width = 64
  const pageHeight = 16
  const levels = [0, 60, 180]
  const raw = Buffer.concat(levels.map(value => Buffer.alloc(width * pageHeight * 3, value)))
  const animated = await sharp(raw, {
    raw: { width, height: pageHeight * levels.length, pageHeight, channels: 3 },
  }).webp({ delay: levels.map(() => 100), lossless: true }).toBuffer()
  const animatedInput = join(dir, 'animated-input')
  await writeFile(animatedInput, animated)
  const animatedResult = await execute({
    task: 'ai.preview',
    input: animatedInput,
    outputDir: join(dir, 'animated-out'),
    params: {
      mediaTask: 'face.analysis',
      mimeType: 'image/webp',
      edge: 1536,
      adaptiveFace: true,
    },
    signal,
  })
  assert.equal(animatedResult.adaptiveFace, true)
  assert.equal(animatedResult.reachableDisplays, 3)
  assert.equal((animatedResult.frames as unknown[]).length, 3)
})

test('renders deterministic animated preview frames in chronological order', async () => {
  const dir = await tempDir()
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

test('renders a video preview through bounded file ranges', async () => {
  const dir = await tempDir()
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
    params: { mediaTask: 'face.analysis', mimeType: 'video/mp4', edge: 1536, singleFrame: false, adaptiveFace: true },
    signal,
  })
  const frames = result.frames as Array<{ file: string; timestampMs: number }>
  assert.ok(frames.length > 0 && frames.length <= 8)
  for (const frame of frames) {
    const metadata = await sharp(join(outputDir, frame.file)).metadata()
    assert.equal(metadata.format, 'webp')
    assert.ok((metadata.width ?? 0) <= 1536 && (metadata.height ?? 0) <= 1536)
  }
})

test('rejects invalid tasks, parameters, paths, oversized stills and cancellation', async () => {
  const dir = await tempDir()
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

test('event face sampling maps the private token for GIF/WebP animations and bounded video ranges', async () => {
  const root = await tempDir()
  for (const id of ['gif-reappearance', 'webp-reappearance']) {
    const scenario = localFixtureScenarios.find(entry => entry.id === id)
    assert.ok(scenario)
    const fixture = await prepareScenarioFixture(scenario, root)
    const outputDir = join(root, `out-${id}`)
    const result = await execute({
      task: 'ai.preview',
      input: fixture.assetPath,
      outputDir,
      params: {
        mediaTask: 'face.analysis',
        mimeType: scenario.mimeType,
        edge: 1536,
        singleFrame: false,
        adaptiveFace: 'events-v1',
      },
      signal,
    })
    assert.equal(result.adaptiveFace, true)
    const frames = result.frames as Array<{ file: string; timestampMs: number }>
    assert.deepEqual(frames.map(frame => frame.timestampMs), [0, 100, 200])
    let total = 0
    for (const [index, frame] of frames.entries()) {
      assert.equal(frame.file, `frame-${index}.webp`)
      const bytes = await readFile(join(outputDir, frame.file))
      assert.ok(bytes.length > 0 && bytes.length <= MAX_FACE_FRAME_BYTES)
      total += bytes.length
      const metadata = await sharp(bytes).metadata()
      assert.equal(metadata.format, 'webp')
      assert.equal(metadata.pages ?? 1, 1)
    }
    assert.ok(total <= MAX_FACE_BINARY_BYTES)
  }

  const videoSource = execFileSync('ffmpeg', [
    '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=128x96:r=8:d=1',
    '-c:v', 'mpeg4', '-q:v', '10', '-g', '4', '-movflags', 'frag_keyframe+empty_moov',
    '-f', 'mp4', 'pipe:1',
  ])
  const ranges: Array<{ start: number; end: number }> = []
  const result = await execute({
    task: 'ai.preview',
    input: '',
    outputDir: join(root, 'video-events'),
    params: {
      mediaTask: 'face.analysis',
      mimeType: 'video/mp4',
      edge: 1536,
      singleFrame: false,
      adaptiveFace: 'events-v1',
      inputMode: 'range',
      sizeBytes: videoSource.length,
    },
    rangeInput: {
      size: videoSource.length,
      read: async ({ start, end, total, signal: rangeSignal }) => {
        rangeSignal.throwIfAborted()
        assert.equal(total, videoSource.length)
        ranges.push({ start, end })
        return videoSource.subarray(start, end + 1)
      },
    },
    signal,
  })
  assert.equal(result.adaptiveFace, true)
  const frames = result.frames as Array<{ file: string; timestampMs: number }>
  assert.ok(frames.length > 0 && frames.length <= 12)
  assert.ok(ranges.length > 0)
  for (const frame of frames) {
    const metadata = await sharp(join(root, 'video-events', frame.file)).metadata()
    assert.equal(metadata.format, 'webp')
    assert.ok((metadata.width ?? 0) <= 1536 && (metadata.height ?? 0) <= 1536)
  }
})

test('event face sampling rejects malformed tokens and unsupported combinations', async () => {
  const dir = await tempDir()
  const input = join(dir, 'input')
  await writeFile(input, await pngFixture())
  const base = {
    task: 'ai.preview',
    input,
    outputDir: join(dir, 'out'),
    params: {
      mediaTask: 'face.analysis',
      mimeType: 'image/png',
      edge: 1536,
      singleFrame: false,
      adaptiveFace: 'events-v1',
    },
    signal,
  }
  await assert.rejects(execute({ ...base, params: { ...base.params, adaptiveFace: 'events-v2' } }),
    /Invalid adaptive face preview mode/)
  await assert.rejects(execute({ ...base, params: { ...base.params, mediaTask: 'image.ocr' } }),
    /Unsupported adaptive face preview task/)
  await assert.rejects(execute({ ...base, params: { ...base.params, singleFrame: true } }),
    /Event face sampling requires multi-frame adaptive face analysis/)
  await assert.rejects(execute({ ...base, params: { ...base.params, edge: 384 } }),
    /Event face sampling requires the detailed preview edge/)
  await assert.rejects(execute({ ...base, params: { ...base.params, adaptiveFace: 'events-v1', mimeType: 'image/png' } }),
    /Event face sampling requires animation or video/)
})
