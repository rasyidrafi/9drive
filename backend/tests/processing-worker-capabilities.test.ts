import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { canProcess } from '../src/modules/workers/processing-capabilities.js'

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

test('generic processing capabilities never authorize a dedicated transfer claim', () => {
  for (const task of ['image.transfer', 'video.transfer']) {
    assert.equal(canProcess({ tasks: [{ task }] }, { task, inputBytes: 1000n, params: {} }), false)
  }
})
