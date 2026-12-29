import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { mediaSlotConfig } from '../src/modules/media/profile.js'

test('external media slots have bounded, configurable task limits', () => {
  assert.deepEqual(mediaSlotConfig({}), { 'image.thumbnail': 3, 'video.thumbnail': 1 })
  assert.deepEqual(mediaSlotConfig({ MEDIA_WORKER_IMAGE_SLOTS: '0', MEDIA_WORKER_VIDEO_SLOTS: '2' }),
    { 'image.thumbnail': 0, 'video.thumbnail': 2 })
  for (const value of ['', '-1', '1.5', '65', 'NaN']) {
    assert.throws(() => mediaSlotConfig({ MEDIA_WORKER_IMAGE_SLOTS: value }))
  }
  assert.throws(() => mediaSlotConfig({ MEDIA_WORKER_IMAGE_SLOTS: '0', MEDIA_WORKER_VIDEO_SLOTS: '0' }))
  assert.throws(() => mediaSlotConfig({ MEDIA_WORKER_IMAGE_SLOTS: '64', MEDIA_WORKER_VIDEO_SLOTS: '1' }))
})
