import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { CompressionWorkerClient, type CompressionJob } from '../src/modules/compressor/client.js'

const job: CompressionJob = { id: 'job-1', task: 'image.compress', mimeType: 'image/png', sizeBytes: '1000', leaseToken: 'lease-token-for-test-only' }

test('missing direct transfer capability never attempts a relay', async () => {
  const client = new CompressionWorkerClient('http://localhost:1', 'compression-credential-for-test-only')
  const signal = new AbortController().signal
  await assert.rejects(client.downloadInput({ job, destination: '/unused', signal }), { code: 'INPUT_UNAVAILABLE' })
  await assert.rejects(client.putOutput({ job, chunk: Buffer.from('data'), start: 0, total: 4, mimeType: 'image/webp', signal }), { code: 'OUTPUT_FAILED' })
})
