import { afterEach, mock, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import * as childProcess from 'node:child_process'
import { ChildProcess, type SpawnOptions } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { run } from '../src/modules/renditions/storyboard-process.js'

const decoderProcess: { spawn: (command: string, args: string[], options: SpawnOptions) => ChildProcess } = childProcess

function mockDecoder() {
  const calls: string[] = []
  const child = new ChildProcess()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  Object.defineProperties(child, { stdout: { value: stdout }, stderr: { value: stderr } })
  spyOn(child, 'kill').mockImplementation(signal => {
    calls.push(String(signal))
    if (calls.length === 1) child.emit('error', new Error('kill failed'))
    return true
  })
  return { calls, child, stdout, stderr }
}

test('a storyboard abort during spawn kills once and rejects only after close', async () => {
  const controller = new AbortController()
  const { child, calls } = mockDecoder()
  spyOn(decoderProcess, 'spawn').mockImplementation(() => {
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

test('a storyboard output overflow remains a failure if the child closes with status zero', async () => {
  const { child, calls, stdout, stderr } = mockDecoder()
  spyOn(decoderProcess, 'spawn').mockImplementation(() => child)
  const result = run('ffprobe', { signal: new AbortController().signal, args: [], maxStdout: 4, timeoutMs: 10_000 })
  stdout.emit('data', Buffer.alloc(4))
  assert.deepEqual(calls, [])
  stdout.emit('data', Buffer.alloc(1))
  stderr.emit('error', new Error('stream closed'))
  child.emit('close', 0)
  assert.equal(await result, undefined)
  assert.deepEqual(calls, ['SIGKILL'])
})

afterEach(() => { mock.restore() })
