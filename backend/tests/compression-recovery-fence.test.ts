import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { recoveryAllowsReplacement } from '../src/modules/compression/recovery-fence.js'

test('replacement requires a matching, conclusively normal recovery result when a job exists', () => {
  const file = { contentSha256: 'a'.repeat(64), pendingSha256: null, sizeBytes: 10n }
  const normal = { status: 'READY', outcome: 'NORMAL', sourceSha256: file.contentSha256, sourceBytes: 10n }
  assert.equal(recoveryAllowsReplacement(file, undefined), true)
  assert.equal(recoveryAllowsReplacement(file, normal), true)
  assert.equal(recoveryAllowsReplacement(file, { ...normal, previewRestricted: 1n }), false)
  assert.equal(recoveryAllowsReplacement(file, { ...normal, status: 'NOT_MEDIA', outcome: 'NOT_MEDIA' }), true)
  for (const status of ['WAITING_SOURCE', 'QUEUED', 'LEASED', 'RETRY_WAIT', 'UNAVAILABLE', 'SUPERSEDED']) {
    assert.equal(recoveryAllowsReplacement(file, { ...normal, status }), false)
  }
  for (const outcome of ['REPAIRED', 'PARTIAL', 'UNAVAILABLE', null]) {
    assert.equal(recoveryAllowsReplacement(file, { ...normal, outcome }), false)
  }
  assert.equal(recoveryAllowsReplacement(file, { ...normal, sourceSha256: 'b'.repeat(64) }), false)
  assert.equal(recoveryAllowsReplacement(file, { ...normal, sourceBytes: 11n }), false)
  assert.equal(recoveryAllowsReplacement({ ...file, pendingSha256: 'b'.repeat(64) }, normal), false)
})
