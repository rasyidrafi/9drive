import { fixtureReceipt } from './fixture-artifact.js'
import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validateVideoResult } from '../src/modules/renditions/remote-artifacts.js'

test('consumer accepts more than 64 HLS files and enforces total byte budget', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'video-artifact-budget-'))
  const previous = process.env.VIDEO_OUTPUT_TOTAL_BYTES
  try {
    const names = ['master.m3u8', '720p-playlist.m3u8', '720p-init.mp4',
      ...Array.from({ length: 70 }, (_, index) => `720p-segment-${String(index).padStart(4, '0')}.m4s`)]
    let total = 0
    for (const name of names) {
      const mime = name.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : name.endsWith('.mp4') ? 'video/mp4' : 'video/iso.segment'
      const receipt = fixtureReceipt(name, Buffer.from(name), mime)
      total += receipt.bytes
      await writeFile(join(directory, name), JSON.stringify(receipt))
    }
    const options = { directory, result: { state: 'ready', hls: 'master.m3u8' }, maxBytes: 1_000_000, signal: new AbortController().signal }
    process.env.VIDEO_OUTPUT_TOTAL_BYTES = String(total)
    assert.equal((await validateVideoResult(options)).names.length, names.length)
    process.env.VIDEO_OUTPUT_TOTAL_BYTES = String(total - 1)
    await assert.rejects(validateVideoResult(options), /budget/)
  } finally {
    if (previous === undefined) delete process.env.VIDEO_OUTPUT_TOTAL_BYTES
    else process.env.VIDEO_OUTPUT_TOTAL_BYTES = previous
    await rm(directory, { recursive: true, force: true })
  }
})
