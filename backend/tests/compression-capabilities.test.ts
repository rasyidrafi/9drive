import assert from 'node:assert/strict'
import { test } from 'node:test'
import { supportsCompression } from '../src/modules/compression/capabilities.js'
import { processCompressionJob, type CompressionWorkerClientLike } from '../src/modules/compressor/runner.js'

const capabilities = { mimeTypes: ['image/png'], maxInputBytes: { 'image.compress': '100' } }
const candidate = { task: 'image.compress', mimeType: 'image/png', originalBytes: 100n }

test('capability metadata restricts MIME and input size and output contract', () => {
  assert.equal(supportsCompression(null, candidate), true)
  assert.equal(supportsCompression(capabilities, candidate), true)
  assert.equal(supportsCompression({ outputFormats: ['video/mp4'] }, candidate), false)
  assert.equal(supportsCompression(capabilities, { ...candidate, mimeType: 'image/jpeg' }), false)
  assert.equal(supportsCompression(capabilities, { ...candidate, originalBytes: 101n }), false)
  assert.equal(supportsCompression({ maxInputBytes: { 'image.compress': 'bad' } }, candidate), false)
  assert.equal(supportsCompression({ mimeTypes: ['image/png', 1] }, candidate), false)
})

test('client rejects an incompatible claim before downloading', async () => {
  let failed = false
  let downloaded = false
  const client = {
    fail: async () => { failed = true },
    downloadInput: async () => { downloaded = true },
    renew: async () => {},
  } as unknown as CompressionWorkerClientLike
  await processCompressionJob(client, {
    job: { id: 'job', task: 'image.compress', mimeType: 'image/jpeg', sizeBytes: '50', leaseToken: 'lease' },
    signal: new AbortController().signal,
    options: { capabilities },
  })
  assert.equal(failed, true)
  assert.equal(downloaded, false)
})
