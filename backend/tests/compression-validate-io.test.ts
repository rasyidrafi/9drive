import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { PassThrough, Readable } from 'node:stream'
import { test } from 'node:test'
import { open, range, transfer } from '../src/modules/compression/validate-io.js'
import type { Asset } from '../src/modules/compression/validate.js'

const FULL_RANGE_BYTES = 4n
const FIRST_BYTE = 0n
const LAST_BYTE = 3n
const MIME = 'video/mp4'
const UNSAFE = /Unsafe or unsupported compression output/

function fixture(open: Asset['open']): Asset {
  return { size: FULL_RANGE_BYTES, mimeType: MIME, open }
}

function capture() {
  const received: Buffer[] = []
  const dest = new PassThrough()
  dest.on('data', (chunk: Buffer) => received.push(chunk))
  return { received, dest }
}

test('full transfer fences the inclusive range and hashes streamed bytes', async () => {
  const bytes = Buffer.from('test')
  const asset = fixture(async (start, end) => {
    assert.deepEqual([start, end], [FIRST_BYTE, LAST_BYTE])
    return Readable.from([bytes])
  })
  const { received, dest } = capture()
  const hash = await transfer(asset, { dest, signal: new AbortController().signal })
  assert.deepEqual(Buffer.concat(received), bytes)
  assert.equal(hash, createHash('sha256').update(bytes).digest('hex'))
})

test('oversize provider chunk is not forwarded and short transfer is rejected', async () => {
  const oversized = Readable.from([Buffer.from('extra')])
  const sink = capture()
  const { signal } = new AbortController()
  await assert.rejects(transfer(fixture(async () => oversized), { dest: sink.dest, signal }), UNSAFE)
  assert.deepEqual(sink.received, [])
  assert.equal(oversized.destroyed, true)
  assert.equal(sink.dest.destroyed, true)
  const short = fixture(async () => Readable.from([Buffer.from('few')]))
  await assert.rejects(transfer(short, { dest: capture().dest, signal }), UNSAFE)
  await assert.rejects(range(short, { start: FIRST_BYTE, end: LAST_BYTE, signal }), UNSAFE)
})

test('provider stream arriving after cancellation is destroyed', async () => {
  const { promise, resolve } = Promise.withResolvers<Readable>()
  const controller = new AbortController()
  const opening = open(fixture(async () => await promise), { start: FIRST_BYTE, end: LAST_BYTE, signal: controller.signal })
  controller.abort()
  await assert.rejects(opening, /Validation cancelled/)
  const late = new Readable({ read() {} })
  const closed = new Promise<void>(resolve => late.once('close', resolve))
  resolve(late)
  await closed
  assert.equal(late.destroyed, true)
})
