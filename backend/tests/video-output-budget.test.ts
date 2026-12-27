import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MAX_VIDEO_OUTPUT_FILES, preflightVideoOutput, videoOutputLimits } from '../src/modules/renditions/video-output-budget.js'

test('video budget covers four hours and two four-second tiers', () => {
  const limits = videoOutputLimits()
  assert.ok(MAX_VIDEO_OUTPUT_FILES >= 7207)
  assert.doesNotThrow(() => preflightVideoOutput({
    duration: 14_400, tiers: [720, 1080], remuxBytes: 0, storyboard: true, limits,
  }))
  assert.throws(() => preflightVideoOutput({
    duration: 14_400, tiers: [720, 1080], remuxBytes: 0, storyboard: true,
    limits: { ...limits, files: 7200 },
  }), /budget/)
})

test('preflight estimates tier-dependent bytes and checks remux file and total bounds', () => {
  const limits = { files: 100, fileBytes: 1000, totalBytes: 3_000_000 }
  const base = { duration: 4, tiers: [720], remuxBytes: 1000, storyboard: false, limits }
  assert.doesNotThrow(() => preflightVideoOutput(base))
  assert.throws(() => preflightVideoOutput({ ...base, remuxBytes: 1001 }), /budget/)
  assert.throws(() => preflightVideoOutput({ ...base, tiers: [720, 1080] }), /budget/)
})

test('preflight uses the encoding ladder for 480p and interpolated fallback tiers', () => {
  for (const [height, bitrate] of [[480, 1_200_000], [478, 796_667]] as const) {
    const bytes = Math.ceil(4 * (bitrate + 128_000) / 8)
    const options = { duration: 4, tiers: [height], remuxBytes: 0, storyboard: false,
      limits: { files: 100, fileBytes: 1000, totalBytes: bytes } }
    assert.doesNotThrow(() => preflightVideoOutput(options))
    assert.throws(() => preflightVideoOutput({ ...options, limits: { ...options.limits, totalBytes: bytes - 1 } }), /budget/)
  }
})

test('video byte settings are bounded positive integers', () => {
  const previous = process.env.VIDEO_OUTPUT_FILE_BYTES
  try {
    process.env.VIDEO_OUTPUT_FILE_BYTES = '17'
    assert.equal(videoOutputLimits().fileBytes, 17)
    for (const value of ['0', '1.5', '17179869185']) {
      process.env.VIDEO_OUTPUT_FILE_BYTES = value
      assert.throws(() => videoOutputLimits(), /invalid VIDEO_OUTPUT_FILE_BYTES/)
    }
  } finally {
    if (previous === undefined) delete process.env.VIDEO_OUTPUT_FILE_BYTES
    else process.env.VIDEO_OUTPUT_FILE_BYTES = previous
  }
})
