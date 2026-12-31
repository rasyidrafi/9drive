import { expect, test } from 'bun:test'
import { missingSourceAction } from '../../src/modules/ai/input-policy.js'

test('face analysis completes with empty frames when the source is gone', () => {
  expect(missingSourceAction('face.analysis')).toBe('empty-frames')
})

test('strict AI tasks fail terminally when the source is gone', () => {
  for (const task of ['image.embedding', 'image.classification', 'image.ocr', 'image.caption', 'image.object_detection']) {
    expect(missingSourceAction(task)).toBe('terminal-failure')
  }
})
