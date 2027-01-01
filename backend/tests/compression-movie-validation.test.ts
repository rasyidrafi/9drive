import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, mkdtemp, writeFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { validate } from '../src/modules/compression/validate.js'
import { videoSettings } from '../src/modules/compressor/normalize-video.js'
import { bestEffort } from '../src/modules/compressor/normalize.js'
const exec = promisify(execFile)
async function asset(path: string, mimeType: string) {
  return { size: (await stat(path, { bigint: true })).size, mimeType,
    open: async (start: bigint, end: bigint) => createReadStream(path, { start: Number(start), end: Number(end) }) }
}
async function checkConversion(input: string, mime: string, target = 'video/webm', encoder = 'libaom-av1') {
  const output = `${input}.candidate`
  const signal = AbortSignal.timeout(60_000)
  const progress: number[] = []
  const convert = bestEffort('video', videoSettings({ VIDEO_ENCODER: encoder, VIDEO_THREADS: encoder === 'libx264' ? '3' : undefined }))
  const details: string[] = []
  const original = await readFile(input)
  assert.deepEqual(await convert(input, { output, signal, onSkip: detail => details.push(detail), onRemux: bytes => progress.push(bytes) }), { normalized: target }, details.join(','))
  assert.equal(progress[0], 0)
  assert.equal(progress.at(-1), original.length)
  assert.ok(progress.length > 2 && progress.every((n, i) => !i || n > progress[i - 1]))
  assert.ok((await readFile(input)).equals(original))
  const source = await asset(input, mime)
  const candidate = await asset(output, target)
  const bytes = await readFile(output)
  const digest = () => createHash('sha256').update(bytes).digest('hex')
  const verify = () => validate({ source, output: candidate, signal, normalized: true, expectedHash: digest() })
  await verify()
  bytes[0] ^= 1
  await writeFile(output, bytes)
  await assert.rejects(verify())
}

import { decodeView, inspectContainer } from '../src/modules/compression/validate-video-container.js'

test('only a complete source with a damaged final moov length can be remuxed, encoded and verified', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'movie-transfer-'))
  try {
    const path = join(dir, 'source.mp4')
    await exec('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=25',
      '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '2', '-c:v', 'libx264', '-crf', '8', '-c:a', 'aac', path])
    const original = await readFile(path)
    const moov = original.lastIndexOf('moov') - 4
    assert.ok(moov > 0 && moov + original.readUInt32BE(moov) === original.length)
    original.writeUInt32BE(2_370_000_000, moov)
    await writeFile(path, original)
    const signal = AbortSignal.timeout(30_000)
    const source = await asset(path, 'video/mp4')
    await assert.rejects(inspectContainer({ asset: source, signal, original: true }))
    await checkConversion(path, 'video/mp4', 'video/mp4', 'libx264')
    const wrongEdit = Buffer.from(original)
    const edit = wrongEdit.indexOf('elst', moov)
    assert.ok(edit > moov)
    wrongEdit.writeUInt32BE(1, edit + 16)
    await writeFile(path, wrongEdit)
    await assert.rejects(decodeView(source, signal), { code: 'INVALID_CONTAINER' })
    const wrongOffset = Buffer.from(original)
    const composition = wrongOffset.indexOf('ctts', moov)
    assert.ok(composition > moov)
    wrongOffset.writeUInt32BE(0, composition + 16)
    await writeFile(path, wrongOffset)
    await assert.rejects(decodeView(source, signal), { code: 'INVALID_CONTAINER' })
    await writeFile(path, original.subarray(0, -1))
    await assert.rejects(decodeView(await asset(path, 'video/mp4'), signal), { code: 'INVALID_CONTAINER' })
    const sample = original.indexOf('stsz', moov)
    assert.ok(sample > moov)
    original.writeUInt32BE(original.length, sample + 16)
    await writeFile(path, original)
    await assert.rejects(decodeView(source, signal), { code: 'INVALID_CONTAINER' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('encodes a source with audio to WebM and verifies the converted audio', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'movie-webm-'))
  try {
    const path = join(dir, 'source.mp4')
    await exec('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=25',
      '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '2', '-c:v', 'libx264', '-crf', '8', '-c:a', 'aac', path])
    const output = `${path}.candidate`
    const signal = AbortSignal.timeout(60_000)
    const convert = bestEffort('video', videoSettings({ VIDEO_ENCODER: 'libsvtav1' }))
    const details: string[] = []
    assert.deepEqual(await convert(path, { output, signal, onSkip: detail => details.push(detail) }), { normalized: 'video/webm' }, details.join(','))
    const source = await asset(path, 'video/mp4')
    const candidate = await asset(output, 'video/webm')
    const bytes = await readFile(output)
    const digest = createHash('sha256').update(bytes).digest('hex')
    const verify = () => validate({ source, output: candidate, signal, normalized: true, expectedHash: digest })
    await verify()
    bytes[0] ^= 1
    await writeFile(output, bytes)
    await assert.rejects(verify())
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 120_000)
