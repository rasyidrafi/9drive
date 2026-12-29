import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { parseBatchMeta, parseContentRange, parseResumableInit, resumableSizeFailure, validateFormMeta } from '../src/modules/uploads/upload-request.js'

const limit = 10n * 1024n ** 3n
const sha256 = 'a'.repeat(64)

test('form and resumable admission enforce the inclusive 10 GiB file boundary', () => {
  for (const size of [limit - 1n, limit, limit + 1n]) {
    const meta = parseBatchMeta(JSON.stringify([{ fieldName: 'file', fileName: 'file', mimeType: 'application/octet-stream', sizeBytes: String(size), sha256 }]))[0]
    const input = parseResumableInit({ fileName: 'file', mimeType: 'application/octet-stream', sizeBytes: String(size), sha256 })
    const form = validateFormMeta(meta, limit)
    const resumable = resumableSizeFailure(BigInt(input.sizeBytes), limit)
    if (size <= limit) {
      assert.ok('meta' in form)
      assert.equal(resumable, null)
    } else {
      assert.ok('failure' in form)
      assert.equal(form.failure.code, 'UPLOAD_TOO_LARGE')
      assert.equal(resumable?.code, 'UPLOAD_TOO_LARGE')
    }
  }
})

test('resumable final range handles 10 GiB without 32-bit truncation', () => {
  const start = limit - 8n * 1024n ** 2n
  const range = parseContentRange(`bytes ${start}-${limit - 1n}/${limit}`, limit)
  assert.ok('startByte' in range)
  assert.equal(range.startByte, start)
  assert.equal(range.endByte + 1n, limit)
  assert.equal(range.totalBytes, limit)
})
