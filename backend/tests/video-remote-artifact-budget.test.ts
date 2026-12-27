import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { validateVideoResult } from '../src/modules/renditions/remote-artifacts.js'

test('consumer accepts more than 64 HLS files and enforces total byte budget', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'video-artifact-budget-'))
  const previous = process.env.VIDEO_OUTPUT_TOTAL_BYTES
  try {
    const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\n720p.m3u8\n'
    const names = Array.from({ length: 70 }, (_, index) => `segment-${index}.m4s`)
    const playlist = `#EXTM3U\n${names.join('\n')}\n#EXT-X-ENDLIST\n`
    await writeFile(join(directory, 'master.m3u8'), master)
    await writeFile(join(directory, '720p.m3u8'), playlist)
    for (const name of names) await writeFile(join(directory, name), 'x')
    const options = { directory, result: { state: 'ready', hls: 'master.m3u8' }, maxBytes: 1_000_000, signal: new AbortController().signal }
    const total = Buffer.byteLength(master) + Buffer.byteLength(playlist) + names.length
    process.env.VIDEO_OUTPUT_TOTAL_BYTES = String(total)
    assert.equal((await validateVideoResult(options)).names.length, 72)
    process.env.VIDEO_OUTPUT_TOTAL_BYTES = String(total - 1)
    await assert.rejects(validateVideoResult(options), /budget/)
  } finally {
    if (previous === undefined) delete process.env.VIDEO_OUTPUT_TOTAL_BYTES
    else process.env.VIDEO_OUTPUT_TOTAL_BYTES = previous
    await rm(directory, { recursive: true, force: true })
  }
})
