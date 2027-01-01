import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'
import { validate, type Asset } from '../src/modules/compression/validate.js'

const exec = promisify(execFile)
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const signal = () => new AbortController().signal
function asset(bytes: Buffer, onOpen?: () => void): Asset {
  return { size: BigInt(bytes.length), mimeType: 'video/mp4', open: async (start, end) => {
    onOpen?.()
    return Readable.from((async function* () {
      for (let i = Number(start); i <= Number(end) && i < bytes.length; i += 4096) yield bytes.subarray(i, Math.min(i + 4096, Number(end) + 1))
    })())
  } }
}

const hasVideoTools = await (async () => {
  try { await exec('ffmpeg', ['-version']); await exec('ffprobe', ['-version']); return true }
  catch { return false }
})()

test.skipIf(!hasVideoTools)('MP4 validates complete video frames, copied audio packets and version consistency', async () => {
  let dir = ''
  try {

    dir = await mkdtemp(join(tmpdir(), 'compression-validation-test-'))
    const sourcePath = join(dir, 'original.mp4'), outputPath = join(dir, 'candidate.mp4')
    const differentPath = join(dir, 'different.mp4'), audioPath = join(dir, 'changed-audio.mp4')
    await exec('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=10:duration=2',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2', '-c:v', 'libx264', '-crf', '3', '-pix_fmt', 'yuv420p',
      '-bsf:v', 'filter_units=remove_types=6', '-c:a', 'aac', '-movflags', '+faststart', '-y', sourcePath])
    await exec('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', sourcePath, '-c:v', 'libx264', '-crf', '20', '-c:a', 'copy',
      '-movflags', '+faststart', '-y', outputPath])
    const original = await readFile(sourcePath), output = await readFile(outputPath)
    assert.ok(output.length * 100 <= original.length * 95)
    await validate({ source: asset(original), output: asset(output), expectedHash: sha(output), signal: signal() })
    await assert.rejects(validate({ source: asset(original), output: asset(output), expectedHash: '0'.repeat(64), signal: signal() }))

    // Visual similarity is not an acceptance gate (see docs/video-playback.md), but
    // frame timing and count still are: a shorter replaced video is rejected.
    await exec('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=160x120:r=10:d=1',
      '-i', sourcePath, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'libx264', '-c:a', 'copy', '-movflags', '+faststart', '-y', differentPath])
    const different = await readFile(differentPath)
    await assert.rejects(validate({ source: asset(original), output: asset(different), expectedHash: sha(different), signal: signal() }))

    // Even a decodable AAC re-encode is rejected: copied audio is required.
    await exec('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', outputPath, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '40k',
      '-movflags', '+faststart', '-y', audioPath])
    const changedAudio = await readFile(audioPath)
    await assert.rejects(validate({ source: asset(original), output: asset(changedAudio), expectedHash: sha(changedAudio), signal: signal() }))

    const appended = Buffer.concat([output, Buffer.from('junk')])
    await assert.rejects(validate({ source: asset(original), output: asset(appended), expectedHash: sha(appended), signal: signal() }))

    // Same declared size but a different version on a later full read.
    const changed = Buffer.from(output); changed[changed.length - 10] ^= 1
    let passes = 0
    const unstable: Asset = { size: BigInt(output.length), mimeType: 'video/mp4', open: async (start, end) => {
      const full = start === 0n && end === BigInt(output.length - 1)
      const bytes = full && ++passes > 1 ? changed : output
      return Readable.from([bytes.subarray(Number(start), Number(end) + 1)])
    } }
    await assert.rejects(validate({ source: asset(original), output: unstable, expectedHash: sha(output), signal: signal() }))
    assert.ok(passes >= 2)
  } finally { if (dir) await rm(dir, { recursive: true, force: true }) }
}, 120_000)
