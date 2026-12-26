import assert from 'node:assert/strict'
import { test } from 'node:test'
import { abortable } from '../src/modules/media-frames/abortable.js'

test('an already aborted signal skips work and preserves its reason', async () => {
  const reason = 'cancelled before starting'
  await assert.rejects(
    abortable(AbortSignal.abort(reason), async () => assert.fail('work started')),
    error => error === reason,
  )
})

test('abort rejects while work is pending even if the work ignores its signal', async () => {
  const controller = new AbortController()
  const { promise, resolve } = Promise.withResolvers<number>()
  const pending = abortable(controller.signal, () => promise)
  await Promise.resolve()
  const reason = { code: 'cancelled' }
  controller.abort(reason)
  await assert.rejects(pending, error => error === reason)
  resolve(1)
})
