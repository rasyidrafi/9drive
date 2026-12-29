import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { skipDetails } from '../src/modules/compression/skip.js'
import { MovieLimit } from '../src/modules/compression/movie-source.js'
import { normalizationFailureDetail } from '../src/modules/compressor/normalize.js'

test('normalization reports only safe stable worker details', () => {
  const schema = z.enum(skipDetails)
  for (const code of ['INVALID_CONTAINER', 'RECOVERY_FAILED', 'DECODE_FAILED', 'RESOURCE_LIMIT_EXCEEDED', 'INSUFFICIENT_DISK_SPACE']) {
    assert.equal(normalizationFailureDetail(Object.assign(new Error('private diagnostic'), { code })), code)
    assert.equal(schema.safeParse(code).success, true)
  }
  for (const error of [null, 'DECODE_FAILED', new Error('private diagnostic'), { code: 'private diagnostic' }, { code: 123 }]) {
    assert.equal(normalizationFailureDetail(error), 'NORMALIZATION_FAILED')
  }
  assert.equal(normalizationFailureDetail(new MovieLimit()), 'VIDEO_DURATION')
  assert.equal(schema.safeParse('private diagnostic').success, false)
  assert.equal(schema.safeParse('NORMALIZATION_FAILED').success, true)
})
