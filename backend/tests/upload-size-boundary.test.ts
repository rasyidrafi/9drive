import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { parseResumableInit, resumableSizeFailure } from '../src/modules/uploads/upload-request.js'

const limit = 10n * 1024n ** 3n
const sha256 = 'a'.repeat(64)

test('direct upload admission enforces the inclusive 10 GiB boundary', () => {
  for (const size of [limit - 1n, limit, limit + 1n]) {
    const input = parseResumableInit({ fileName: 'file', mimeType: 'application/octet-stream', sizeBytes: String(size), sha256 })
    const failure = resumableSizeFailure(BigInt(input.sizeBytes), limit)
    if (size <= limit) assert.equal(failure, null)
    else assert.equal(failure?.code, 'UPLOAD_TOO_LARGE')
  }
  assert.equal(resumableSizeFailure(0n, limit)?.code, 'UPLOAD_SIZE_REQUIRED')
})
