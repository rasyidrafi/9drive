import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { run } from '../src/modules/renditions/storyboard-process.js'

function mockDecoder() {
  const calls: string[] = []
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill(signal: string) {
      calls.push(signal)
      if (calls.length === 1) child.emit('error', new Error('kill failed'))
    },
  })
  return { calls, child }
}

test('a storyboard abort during spawn kills once and rejects only after close', async t => {
  const controller = new AbortController()
  const { child, calls } = mockDecoder()
  t.mock.method(childProcess, 'spawn', () => {
    controller.abort()
    return child
  })
  const result = run('ffmpeg', { signal: controller.signal, args: [], maxStdout: 16, timeoutMs: 10_000 })
  const rejected = assert.rejects(result, { name: 'AbortError' })
  assert.deepEqual(calls, ['SIGKILL'])
  const state = await Promise.race([result.then(() => 'resolved', () => 'rejected'), new Promise(resolve => setImmediate(() => resolve('waiting')))])
  assert.equal(state, 'waiting')
  child.emit('close', null)
  await rejected
})

test('a storyboard output overflow remains a failure if the child closes with status zero', async t => {
  const { child, calls } = mockDecoder()
  t.mock.method(childProcess, 'spawn', () => child)
  const result = run('ffprobe', { signal: new AbortController().signal, args: [], maxStdout: 4, timeoutMs: 10_000 })
  child.stdout.emit('data', Buffer.alloc(4))
  assert.deepEqual(calls, [])
  child.stdout.emit('data', Buffer.alloc(1))
  child.stderr.emit('error', new Error('stream closed'))
  child.emit('close', 0)
  assert.equal(await result, undefined)
  assert.deepEqual(calls, ['SIGKILL'])
})
