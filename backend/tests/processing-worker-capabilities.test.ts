import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { canProcess, matchesRecoveryCapability } from '../src/modules/workers/processing-capabilities.js'

test('processing capabilities match task, formats, dimensions, size and encoder', () => {
  const capabilities = { tasks: [{
    task: 'video.rendition', inputFormats: ['mp4'], outputFormats: ['webm'],
    encoders: ['libvpx-vp9'], maxResolution: { width: 3840, height: 2160 }, maxInputBytes: '1000',
  }] }
  const job = { task: 'video.rendition', inputBytes: 1000n, params: {
    inputFormat: 'mp4', outputFormat: 'webm', encoder: 'libvpx-vp9', width: 3840, height: 2160,
  } }
  assert.equal(canProcess(capabilities, job), true)
  assert.equal(canProcess(capabilities, { ...job, inputBytes: 1001n }), false)
  assert.equal(canProcess(capabilities, { ...job, task: 'video.frame' }), false)
  assert.equal(canProcess(capabilities, { ...job, params: { ...job.params, width: 3841 } }), false)
  assert.equal(canProcess(capabilities, { ...job, params: { ...job.params, inputFormat: 'mkv' } }), false)
  assert.equal(canProcess(capabilities, { ...job, params: { ...job.params, mimeType: 'video/webm' } }), false)
  assert.equal(canProcess(capabilities, { ...job, params: { ...job.params, outputFormat: 'mp4' } }), false)
  assert.equal(canProcess(capabilities, { ...job, params: { ...job.params, encoder: 'unknown' } }), false)
  assert.equal(canProcess({}, job), false)
  assert.equal(canProcess(capabilities, { ...job, params: null }), false)
})

test('recovery capability requires version, exact profile and positive bounded sizes but cannot enable claims', () => {
  for (const task of ['image.recovery', 'video.recovery']) {
    const entry = { task, recoveryVersion: 1, maxInputBytes: 1000, maxOutputBytes: 1012, profiles: ['safe-v1'] }
    const job = { task, inputBytes: 1000n, params: { recoveryVersion: 1, maxOutputBytes: 1012, profile: 'safe-v1' } }
    assert.equal(matchesRecoveryCapability(entry, job), true)
    assert.equal(canProcess({ tasks: [entry] }, job), false)
    assert.equal(matchesRecoveryCapability({ ...entry, recoveryVersion: undefined }, job), false)
    assert.equal(matchesRecoveryCapability({ ...entry, maxInputBytes: undefined }, job), false)
    assert.equal(matchesRecoveryCapability({ ...entry, maxOutputBytes: 0 }, job), false)
    assert.equal(matchesRecoveryCapability({ ...entry, profiles: [] }, job), false)
    assert.equal(matchesRecoveryCapability(entry, { ...job, inputBytes: 1001n }), false)
    assert.equal(matchesRecoveryCapability(entry, { ...job, inputBytes: 0n }), false)
    assert.equal(matchesRecoveryCapability(entry, { ...job, params: { ...job.params, maxOutputBytes: 501 } }), false)
    assert.equal(matchesRecoveryCapability({ ...entry, maxOutputBytes: 1011 }, job), false)
    assert.equal(matchesRecoveryCapability(entry, { ...job, params: { ...job.params, profile: 'other' } }), false)
    assert.equal(matchesRecoveryCapability(entry, { ...job, params: { ...job.params, recoveryVersion: 2 } }), false)
  }
})
