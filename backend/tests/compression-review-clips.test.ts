import { test, onTestFinished } from 'bun:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClip } from '../src/modules/compressor/review-clip.js'

for (const seconds of [2, 10]) test(`five-second H.264 review from ${seconds}s of input`, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'review-clip-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const input = join(dir, 'input.mp4')
  const output = join(dir, 'preview.mp4')
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=640x360:r=24:d=${seconds}`, '-f', 'lavfi', '-i', `sine=duration=${seconds}`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '2', '-c:a', 'aac', input])
  const bytes = await createClip(input, AbortSignal.timeout(30_000))
  assert.ok(bytes.length < 4_194_304)
  await writeFile(output, bytes)
  const info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name:format=duration', '-of', 'json', output], { encoding: 'utf8' }))
  assert.deepEqual(info.streams.map((s: {codec_name: string}) => s.codec_name), ['h264','aac'])
  assert.ok(Math.abs(Number(info.format.duration) - Math.min(5, seconds)) < 0.15, info.format.duration)
})
