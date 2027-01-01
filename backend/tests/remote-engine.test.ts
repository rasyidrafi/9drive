import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { execute } from '../src/modules/renditions/remote-engine.js'

const exec = promisify(execFile)
const signal = () => new AbortController().signal
let available = false

await (async () => {
  try {
    await exec('ffprobe', ['-version'])
    const { stdout } = await exec('ffmpeg', ['-hide_banner', '-encoders'])
    available = stdout.includes('libx264') && stdout.includes('libwebp')
  } catch {
    available = false
  }
})()

async function temporary(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), 'remote-engine-test-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function video(directory: string, size = '320x180'): Promise<string> {
  const input = path.join(directory, 'source.mp4')
  await exec('ffmpeg', ['-hide_banner', '-nostdin', '-v', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=10:duration=1`,
    '-c:v', 'mpeg4', '-threads:v', '1', input], { timeout: 90_000 })
  return input
}

test('remote engine rejects unknown tasks and relative paths', async () => {
  await temporary(async directory => {
    await assert.rejects(execute({
      task: 'unknown.task', input: path.join(directory, 'input'), outputDir: path.join(directory, 'out'),
      params: {}, signal: signal(),
    }), /unsupported remote task/)
    await assert.rejects(execute({
      task: 'image.rendition', input: 'relative', outputDir: path.join(directory, 'out'),
      params: {}, signal: signal(),
    }), /invalid input path/)
  })
})

test('remote engine does not load database or authentication modules', () => {
  const loaded = Object.keys(require.cache).filter(file =>
    /\/src\/(config\/prisma|modules\/(auth|google|s3))\//.test(file))
  assert.deepEqual(loaded, [])
})

test('remote video validates job tiers before rendering', async () => {
  await temporary(async directory => {
    for (const tiers of ['480', '720,garbage', null, [720]]) {
      await assert.rejects(execute({
        task: 'video.rendition', input: path.join(directory, 'missing'), outputDir: path.join(directory, 'out'),
        params: { tiers }, signal: signal(),
      }), /invalid RENDITION_TIERS/)
    }
  })
})

test.skipIf(!available)('remote video uses job tiers rather than executor tier settings', async () => {
  await temporary(async directory => {
    const input = path.join(directory, 'source.mp4'), outputDir = path.join(directory, 'out')
    await exec('ffmpeg', ['-hide_banner', '-nostdin', '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=900x1600:rate=5:duration=1',
      '-c:v', 'mpeg4', '-threads:v', '1', input], { timeout: 90_000 })
    const previous = process.env.RENDITION_TIERS
    process.env.RENDITION_TIERS = '1080'
    try {
      const result = await execute({ task: 'video.rendition', input, outputDir, params: { tiers: '720', storyboard: true, compressed: true }, signal: signal() })
      assert.equal(result.hls, 'master.m3u8')
      assert.ok(Array.isArray(result.variants))
      assert.equal(result.variants.length, 1)
      assert.equal(result.variants[0].height, 720)
      assert.deepEqual(result.variants[0].durations, [1])
      assert.deepEqual(result.grid, { durationMs: 1000, intervalMs: 5000, tileCount: 1, columns: 1, width: 160, height: 90 })
      const master = await readFile(path.join(outputDir, 'master.m3u8'), 'utf8')
      assert.match(master, /720p-playlist\.m3u8/)
      assert.doesNotMatch(master, /1080p-playlist\.m3u8/)
    } finally {
      if (previous === undefined) delete process.env.RENDITION_TIERS
      else process.env.RENDITION_TIERS = previous
    }
  })
}, 120_000)

test('remote engine renders an image preview into flat files', async () => {
  await temporary(async directory => {
    const input = path.join(directory, 'source.jpg')
    await sharp({ create: { width: 2000, height: 1200, channels: 3, background: '#336699' } })
      .jpeg().toFile(input)
    const outputDir = path.join(directory, 'out')
    const result = await execute({
      task: 'image.rendition', input, outputDir, params: {}, signal: signal(),
    })
    assert.equal(result.state, 'ready')
    assert.equal(result.image, 'preview.webp')
    assert.equal((await sharp(await readFile(path.join(outputDir, 'preview.webp'))).metadata()).format, 'webp')
  })
})

test.skipIf(!available)('remote engine extracts a manual frame into flat thumbnail and poster files', async () => {
  await temporary(async directory => {
    const input = await video(directory)
    const outputDir = path.join(directory, 'out')
    const result = await execute({
      task: 'video.frame', input, outputDir,
      params: { mimeType: 'video/mp4', timestampMs: 500 }, signal: signal(),
    })
    assert.deepEqual(result, { thumbnail: 'thumbnail.webp', poster: 'poster.webp' })
    assert.equal((await sharp(await readFile(path.join(outputDir, 'thumbnail.webp'))).metadata()).format, 'webp')
    assert.equal((await sharp(await readFile(path.join(outputDir, 'poster.webp'))).metadata()).format, 'webp')
  })
}, 120_000)

test.skipIf(!available)('remote engine flattens HLS so every artifact is a safe top-level file', async () => {
  await temporary(async directory => {
    const input = await video(directory, '1280x960')
    const outputDir = path.join(directory, 'out')
    const result = await execute({
      task: 'video.rendition', input, outputDir, params: { compressed: true }, signal: signal(),
    })
    assert.equal(result.state, 'ready')
    assert.equal(result.hls, 'master.m3u8')
    assert.equal(result.poster, 'poster.webp')
    const names = await readdir(outputDir)
    assert.equal(names.includes('hls'), false)
    assert.ok(names.includes('master.m3u8'))
    assert.ok(names.some(name => /^\d+p-playlist\.m3u8$/.test(name)))
    assert.ok(names.some(name => /^\d+p-init\.mp4$/.test(name)))
    assert.ok(names.some(name => /^\d+p-segment-\d+\.m4s$/.test(name)))
    const master = await readFile(path.join(outputDir, 'master.m3u8'), 'utf8')
    const variant = /^\d+p-playlist\.m3u8$/m.exec(master)?.[0]
    assert.ok(variant)
    const playlist = await readFile(path.join(outputDir, variant), 'utf8')
    assert.match(playlist, /#EXT-X-MAP:URI="\d+p-init\.mp4"/)
    assert.match(playlist, /\d+p-segment-\d+\.m4s/)
    assert.ok((await stat(path.join(outputDir, 'poster.webp'))).size > 0)
  })
}, 120_000)
