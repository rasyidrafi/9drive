import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CompressionJob } from '../src/modules/compressor/client.js'
import { processCompressionJob, type CompressionWorkerClientLike } from '../src/modules/compressor/runner.js'

// This exercises the actual worker in isolation, not the direct-upload or publication API.
for (const [mimeType, source] of [
  ['image/png', Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')],
  ['video/mp4', Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex')],
] as const) {
  test(`irreparable ${mimeType} never uploads or attests an output`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'direct-compression-e2e-'))
    const original = Buffer.from(source)
    const job: CompressionJob = { id: 'fixture', task: mimeType.startsWith('image/') ? 'image.compress' : 'video.compress', mimeType, sizeBytes: String(source.length), leaseToken: 'fixture' }
    const calls = { skipped: 0, failed: 0, uploaded: 0, completed: 0 }
    const client: CompressionWorkerClientLike = {
      heartbeat: async () => {}, claim: async () => null, renew: async () => {},
      downloadInput: async ({ destination }) => { await writeFile(destination, source) },
      skip: async () => { calls.skipped++ }, fail: async () => { calls.failed++ },
      openOutput: async () => { throw new Error('unexpected output') },
      putOutput: async () => { throw new Error('unexpected output') },
      uploadOutput: async () => { calls.uploaded++ }, complete: async () => { calls.completed++ },
    }
    try {
      await processCompressionJob(client, { job, signal: new AbortController().signal, options: { workRoot: root } })
      assert.equal(calls.uploaded, 0)
      assert.equal(calls.completed, 0)
      assert.equal(calls.skipped + calls.failed, 1)
      assert.deepEqual(source, original)
      assert.deepEqual(await readdir(root), [])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
}
