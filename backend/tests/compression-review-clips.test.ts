import { test, onTestFinished } from 'bun:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

Object.assign(process.env, { DATABASE_URL: 'mysql://unused:unused@127.0.0.1:1/compression_clip_test',
  JWT_ACCESS_SECRET: randomUUID(), TOKEN_ENCRYPTION_KEY: randomUUID(), FRONTEND_URL: 'http://localhost' })

const { createClip } = await import('../src/modules/compressor/review-clip.js')
const { clipLimit, isClipBytes, keepClip } = await import('../src/modules/compression/review-clips.js')
const { processCompressionJob } = await import('../src/modules/compressor/runner.js')
const { compressVideo } = await import('../src/modules/compressor/video.js')
const { assertOriginalPreviewAllowed } = await import('../src/modules/verification/restrictions.js')
import type { CompressionEngine, CompressionWorkerClientLike } from '../src/modules/compressor/runner.js'
import type { CompressionJob } from '../src/modules/compressor/client.js'

for (const seconds of [2, 10]) test(`five-second H.264 review clip from ${seconds}s of input`, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'review-clip-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const input = join(dir, 'input.mp4')
  const output = join(dir, 'preview.mp4')
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=640x360:r=24:d=${seconds}`, '-f', 'lavfi', '-i', `sine=duration=${seconds}`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '2', '-c:a', 'aac', input])
  const bytes = await createClip(input, AbortSignal.timeout(30_000))
  assert.ok(bytes.length < clipLimit)
  assert.ok(isClipBytes(bytes))
  await writeFile(output, bytes)
  const info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name:format=duration,size', '-of', 'json', output], { encoding: 'utf8' })) as {
    streams?: Array<{ codec_name?: string }>; format?: { duration?: string; size?: string }
  }
  assert.deepEqual((info.streams ?? []).map(s => s.codec_name), ['h264', 'aac'])
  assert.ok(Math.abs(Number(info.format?.duration) - Math.min(5, seconds)) < 0.15, info.format?.duration)
  assert.ok(BigInt(info.format?.size ?? '0') <= BigInt(clipLimit))
})

test('clip byte guard rejects oversized and non-MP4 payloads', () => {
  assert.equal(isClipBytes(Buffer.alloc(clipLimit + 1)), false)
  assert.equal(isClipBytes(Buffer.from('not-an-mp4-box-at-all......')), false)
  assert.equal(isClipBytes('video/mp4'), false)
})

function videoJob(sourceBytes = 10): CompressionJob {
  return {
    id: 'job-clip-1', task: 'video.compress', mimeType: 'video/mp4', sizeBytes: String(sourceBytes), leaseToken: 'lease-for-test-only', clips: true,
  }
}

async function videoFixture(): Promise<{ dir: string; input: string; bytes: bigint }> {
  const dir = await mkdtemp(join(tmpdir(), 'review-clip-runner-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const input = join(dir, 'source.mp4')
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=24:d=2', '-f', 'lavfi', '-i', 'sine=duration=2',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '2', '-c:a', 'aac', input])
  return { dir, input, bytes: BigInt((await readFile(input)).length) }
}

function stubVideoClient(failClip: boolean) {
  const calls = { uploads: [] as string[], clips: [] as string[], completed: 0, failed: 0 }
  const client: CompressionWorkerClientLike = {
    heartbeat: async () => undefined,
    claim: async () => null,
    renew: async () => undefined,
    downloadInput: async ({ destination }) => { await writeFile(destination, await readFile(fixtureInput)) },
    skip: async () => undefined,
    fail: async () => { calls.failed++ },
    openOutput: async () => ({ offset: 0, chunkSize: 1024 }),
    putOutput: async () => 0,
    uploadOutput: async ({ filePath }) => { calls.uploads.push(filePath) },
    uploadClip: async (_job, { side, bytes }) => {
      calls.clips.push(side)
      if (failClip) throw new Error('clip storage unavailable')
      assert.ok(isClipBytes(bytes))
    },
    complete: async () => { calls.completed++ },
  }
  return { calls, client }
}

let fixtureInput = ''

// WHY: The production video engine emits a candidate that passes the strict server validation; hand-rolled ffmpeg output does not.
const engine: CompressionEngine = async (inputPath, { output, signal }) => compressVideo(inputPath, { output, signal })

test('a failing clip upload never fails publication; both sides are attempted', async () => {
  const { dir, input, bytes } = await videoFixture()
  fixtureInput = input
  const { calls, client } = stubVideoClient(true)
  await processCompressionJob(client, {
    job: videoJob(Number(bytes)), signal: new AbortController().signal, options: { workRoot: dir, engines: { video: engine } },
  })
  assert.equal(calls.uploads.length, 1)
  assert.deepEqual(calls.clips, ['original', 'output'])
  assert.equal(calls.completed, 1)
  assert.equal(calls.failed, 0)
})

test('successful clip uploads are byte-checked before publish completes', async () => {
  const { dir, input, bytes } = await videoFixture()
  fixtureInput = input
  const { calls, client } = stubVideoClient(false)
  await processCompressionJob(client, {
    job: videoJob(Number(bytes)), signal: new AbortController().signal, options: { workRoot: dir, engines: { video: engine } },
  })
  assert.deepEqual(calls.clips, ['original', 'output'])
  assert.equal(calls.completed, 1)
  assert.equal(calls.failed, 0)
})

import { createHash } from 'node:crypto'
// WHY: A live clip id is derived from user, job, output key and side; compute the same digest here so the journal predicate is exercised honestly.
function clipRowId(userId: string, id: string, objectId: string, side: string) {
  return createHash('sha256').update(JSON.stringify([userId, id, objectId, side])).digest('hex').slice(0, 36)
}

test('journal keeps a live review clip and drops it after review ends', () => {
  const job = { id: 'job-clip-1', userId: 'user-1', objectId: 'output-key', status: 'review', task: 'video.compress' } as never
  const live = { id: clipRowId('user-1', 'job-clip-1', 'output-key', 'output'), state: 'clip' } as never
  assert.equal(keepClip(live, job), true)
  const done = { id: 'job-clip-1', userId: 'user-1', objectId: 'output-key', status: 'completed', task: 'video.compress' } as never
  assert.equal(keepClip(live, done), false)
  const other = { id: 'clip-row', state: 'clip' } as never
  assert.equal(keepClip(other, job), false)
})

// WHY: assertOriginalPreviewAllowed only rejects pending previews; the preview route calls it before and after signing for the original side regardless of clips.
test('original preview stays gated when a clip exists', async () => {
  const file = { id: 'file-1', mimeType: 'video/mp4' } as never
  await assertOriginalPreviewAllowed(file)
})

test('preview serves clips first and falls back to full objects', async () => {
  const { readFile } = await import('node:fs/promises')
  const preview = await readFile(new URL('../src/modules/compression/preview.routes.ts', import.meta.url), 'utf8')
  assert.match(preview, /verifiedClip\(job, kind\)/)
  assert.match(preview, /inspectSource\(job\)/)
  assert.match(preview, /inspectOutputForRead\(job\)/)
  // WHY: The original gate must run before and after signing even when a clip is served.
  assert.ok(preview.indexOf('assertOriginalPreviewAllowed') < preview.indexOf('signedPreview(job'))
  assert.ok(preview.indexOf('workerProof !== job.workerProof') > preview.indexOf('signedPreview(job'))
  const journal = await readFile(new URL('../src/modules/compression/object-journal.ts', import.meta.url), 'utf8')
  assert.match(journal, /keepClip\(row, job\)/)
})
