import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { runProcess } from '../src/modules/compression/validate-video-process.js'
import { normalizationFailureDetail } from '../src/modules/compressor/normalize.js'

test('pipe and source failures preserve resource pressure without exposing diagnostics', async () => {
  for (const [code, expected] of [['EAGAIN', 'WORKER_CAPACITY'], ['ENOMEM', 'WORKER_CAPACITY'],
    ['ENOSPC', 'INSUFFICIENT_DISK_SPACE'], ['EDQUOT', 'INSUFFICIENT_DISK_SPACE']]) {
    const error = Object.assign(new Error('private worker path'), { code })
    assert.equal(normalizationFailureDetail(error), expected)
    for (const open of [async () => { throw error }, async () => Readable.from((async function* () { throw error })())]) {
      await assert.rejects(runProcess({ program: 'ffprobe', args: ['-i', 'pipe:0'], outputLimit: 1024,
        assets: [{ open, size: 1n, mimeType: 'video/mp4' }], signal: AbortSignal.timeout(5000) }),
      { code: expected, message: 'Worker is at capacity' })
    }
  }
})
