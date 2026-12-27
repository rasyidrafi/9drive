import assert from 'node:assert/strict'
import { test } from 'node:test'
import { builtinSlotConfig } from '../src/modules/media/profile.js'

test('built-in media slots have bounded, configurable task limits', () => {
  assert.deepEqual(builtinSlotConfig({}), { 'image.thumbnail': 3, 'video.thumbnail': 1 })
  assert.deepEqual(builtinSlotConfig({ MEDIA_BUILTIN_IMAGE_SLOTS: '0', MEDIA_BUILTIN_VIDEO_SLOTS: '2' }),
    { 'image.thumbnail': 0, 'video.thumbnail': 2 })
  for (const value of ['', '-1', '1.5', '65', 'NaN']) {
    assert.throws(() => builtinSlotConfig({ MEDIA_BUILTIN_IMAGE_SLOTS: value }))
  }
  assert.throws(() => builtinSlotConfig({ MEDIA_BUILTIN_IMAGE_SLOTS: '0', MEDIA_BUILTIN_VIDEO_SLOTS: '0' }))
  assert.throws(() => builtinSlotConfig({ MEDIA_BUILTIN_IMAGE_SLOTS: '64', MEDIA_BUILTIN_VIDEO_SLOTS: '1' }))
})
