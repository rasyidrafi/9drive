import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { recoverCompressionInput } from '../src/modules/compressor/recover-input.js'

test('verified PNG repair leaves the staged original untouched and rejects non-media', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'compression-recovery-test-'))
  try {
    const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#ff000080' } }).png().toBuffer()
    const damaged = png.subarray(0, -12)
    const input = join(dir, 'input')
    const output = join(dir, 'recovered')
    const signal = new AbortController().signal
    await writeFile(input, damaged)
    assert.equal(await recoverCompressionInput(input, { output, task: 'image.compress', signal, onPartial: () => assert.fail('unexpected partial') }), true)
    assert.deepEqual(await readFile(input), damaged)
    assert.deepEqual(await readFile(output), png)
    await rm(output)
    await writeFile(input, '%PDF-not-media')
    assert.equal(await recoverCompressionInput(input, { output, task: 'image.compress', signal, onPartial: () => assert.fail('unexpected partial') }), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('truncated GIF retains only verified complete frames and reports missing tail', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'compression-partial-'))
  try {
    const input = join(dir, 'source')
    const output = join(dir, 'recovered')
    const prefix = Buffer.from('47494638396101000100800000000000ffffff21f904050a0000002c000000000100010000020244010021f90409140000002c00000000010001000002024c0100', 'hex')
    const bytes = Buffer.concat([prefix, Buffer.from('21f9040d1e0000002c0000000001000100000202', 'hex')])
    await writeFile(input, bytes)
    let frames = 0
    assert.equal(await recoverCompressionInput(input, { output, task: 'image.compress', signal: AbortSignal.timeout(10000),
      onPartial: count => { frames = count } }), true)
    assert.equal(frames, 2)
    assert.deepEqual(await readFile(input), bytes)
    assert.deepEqual(await readFile(output), Buffer.concat([prefix, Buffer.from([0x3b])]))
  } finally { await rm(dir, { recursive: true, force: true }) }
})
