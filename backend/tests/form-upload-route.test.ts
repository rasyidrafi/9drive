import { test } from 'bun:test'
import assert from 'node:assert/strict'

test('resumable init requires lowercase SHA-256 and defaults the duplicate override to false', async () => {
  const { parseResumableInit } = await import('../src/modules/uploads/upload-request.js')
  const body = { fileName: 'test.txt', mimeType: 'text/plain', sizeBytes: '3' }
  const sha256 = 'a'.repeat(64)
  assert.throws(() => parseResumableInit(body))
  assert.equal(parseResumableInit({ ...body, sha256 }).allowDuplicate, false)
  assert.equal(parseResumableInit({ ...body, sha256, allowDuplicate: true }).allowDuplicate, true)
  for (const invalid of [sha256.toUpperCase(), sha256.slice(1), `${sha256}\n`, null])
    assert.throws(() => parseResumableInit({ ...body, sha256: invalid }))
  assert.throws(() => parseResumableInit({ ...body, sha256, allowDuplicate: 'true' }))
})

test('direct init rejects attempts to carry bytes or select a provider URL', async () => {
  const { parseResumableInit } = await import('../src/modules/uploads/upload-request.js')
  const body = { fileName: 'document', mimeType: 'text/plain', sizeBytes: '3', sha256: 'a'.repeat(64) }
  for (const field of ['body', 'data', 'base64', 'url', 'googleSessionUri']) {
    assert.throws(() => parseResumableInit({ ...body, [field]: 'abc' }))
  }
})
