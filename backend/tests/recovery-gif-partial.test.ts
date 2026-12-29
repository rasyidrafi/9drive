import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { Asset } from '../src/modules/compression/validate.js'
import { renderPresentation } from '../src/modules/recovery/presentation.js'
import { renderRecoveryGif } from '../src/modules/recovery/gif-presentation.js'

function asset(bytes: Buffer): Asset {
  return { size: BigInt(bytes.length), mimeType: 'image/gif', async open(start, end) {
    return Readable.from([bytes.subarray(Number(start), Number(end + 1n))])
  } }
}

const header = Buffer.from('47494638396101000100800000000000ffffff', 'hex')
const first = Buffer.from('21f904050a0000002c0000000001000100000202440100', 'hex')
const second = Buffer.from('21f90409140000002c00000000010001000002024c0100', 'hex')
const loop = Buffer.from('21ff0b4e45545343415045322e300301000000', 'hex')
const third = Buffer.from('21f9040d1e0000002c0000000001000100000202440100', 'hex')
const trailer = Buffer.from([0x3b])
const prefix = Buffer.concat([header, first, second])
const truncated = Buffer.concat([prefix, third.subarray(0, -3)])

test('verifies and reports an unlooped timed transparent prefix without inventing frames', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recovery-gif-partial-'))
  const output = join(dir, 'partial.gif')
  const signal = new AbortController().signal
  try {
    assert.deepEqual(await renderRecoveryGif(asset(truncated), { output, signal }), {
      mime: 'image/gif', repaired: true,
      coverage: { frames: 2, totalFrames: null, missingTail: true },
    })
    assert.deepEqual(await readFile(output), Buffer.concat([prefix, trailer]))
    const selected = join(dir, 'selected.gif')
    assert.deepEqual(await renderPresentation({ ...asset(truncated), mimeType: 'application/octet-stream' }, { output: selected, signal }), {
      kind: 'PARTIAL', mime: 'image/gif', coverage: { frames: 2, totalFrames: null, missingTail: true },
    })
    assert.deepEqual(await readFile(selected), Buffer.concat([prefix, trailer]))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('refuses loops, too few frames, ambiguous boundaries, and corrupt retained frames', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recovery-gif-partial-'))
  const output = join(dir, 'partial.gif')
  const signal = new AbortController().signal
  try {
    const bad = Buffer.from(first)
    bad.fill(0, bad.length - 3, bad.length - 1)
    const inputs = [
      Buffer.concat([header, loop, first, second, third.subarray(0, -3)]),
      Buffer.concat([header, first, third.subarray(0, -3)]),
      Buffer.concat([prefix, third.subarray(0, 10)]),
      Buffer.concat([prefix, Buffer.from([0x21, 0xfe, 2, 65])]),
      Buffer.concat([header, bad, second, third.subarray(0, -3)]),
      Buffer.concat([prefix, third, Buffer.from([0x99])]),
    ]
    for (const input of inputs) assert.equal(await renderRecoveryGif(asset(input), { output, signal }), null)
    await assert.rejects(readFile(output))
  } finally { await rm(dir, { recursive: true, force: true }) }
})


test('marks frame-boundary EOF partial and rejects a single frame or pending control', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recovery-gif-boundary-'))
  const output = join(dir, 'partial.gif')
  const signal = new AbortController().signal
  try {
    assert.deepEqual(await renderRecoveryGif(asset(prefix), { output, signal }), {
      mime: 'image/gif', repaired: true,
      coverage: { frames: 2, totalFrames: null, missingTail: true },
    })
    assert.deepEqual(await readFile(output), Buffer.concat([prefix, trailer]))
    await rm(output)
    assert.equal(await renderRecoveryGif(asset(Buffer.concat([header, first])), { output, signal }), null)
    assert.equal(await renderRecoveryGif(asset(Buffer.concat([prefix, third.subarray(0, 8)])), { output, signal }), null)
    await assert.rejects(readFile(output))
  } finally { await rm(dir, { recursive: true, force: true }) }
})
