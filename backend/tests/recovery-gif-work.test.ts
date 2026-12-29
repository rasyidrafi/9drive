import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { parseGif } from '../src/modules/compression/validate-image-gif.js'
import { validateGifLzw } from '../src/modules/recovery/gif-lzw.js'

const header = Buffer.from('47494638396101000100800000000000ffffff2c00000000010001000002', 'hex')
function imageWithBlocks(blocks: Buffer): Buffer {
  return Buffer.concat([header, blocks, Buffer.from([0, 0x3b])])
}

test('bounds total image sub-blocks before allocating decoded data', () => {
  const blocks = Buffer.alloc(65_537 * 2)
  for (let index = 0; index < blocks.length; index += 2) blocks[index] = 1
  const gif = imageWithBlocks(blocks)
  assert.equal(parseGif(gif), 1)
  assert.throws(() => validateGifLzw(gif), /DECODE_BUDGET_EXCEEDED/)
})

test('bounds repetitive clear codes across one GIF', () => {
  const count = 65_537
  const data = Buffer.alloc(Math.ceil(count * 3 / 8))
  for (let index = 0; index < count; index++) {
    const bit = index * 3
    const value = 4 << (bit % 8)
    data[bit >> 3] |= value & 255
    if ((bit >> 3) + 1 < data.length) data[(bit >> 3) + 1] |= value >> 8
  }
  const blocks: Buffer[] = []
  for (let offset = 0; offset < data.length; offset += 255) {
    const part = data.subarray(offset, offset + 255)
    blocks.push(Buffer.from([part.length]), part)
  }
  const gif = imageWithBlocks(Buffer.concat(blocks))
  assert.equal(parseGif(gif), 1)
  assert.throws(() => validateGifLzw(gif), /DECODE_BUDGET_EXCEEDED/)
})


test('dictionary reset keeps literals but rejects entries from a previous epoch', () => {
  function packed(codes: number[]): Buffer {
    const data = Buffer.alloc(Math.ceil(codes.length * 3 / 8))
    for (const [index, code] of codes.entries()) {
      const bit = index * 3
      const value = code << (bit % 8)
      data[bit >> 3] |= value & 255
      if ((bit >> 3) + 1 < data.length) data[(bit >> 3) + 1] |= value >> 8
    }
    return Buffer.concat([Buffer.from([data.length]), data])
  }
  const valid = imageWithBlocks(packed([4, 0, 4, 1, 5]))
  valid.writeUInt16LE(2, 6)
  valid.writeUInt16LE(2, 24)
  assert.equal(parseGif(valid), 1)
  assert.equal(validateGifLzw(valid), true)
  const stale = imageWithBlocks(packed([4, 0, 0, 4, 6, 5]))
  stale.writeUInt16LE(4, 6)
  stale.writeUInt16LE(4, 24)
  assert.equal(parseGif(stale), 1)
  assert.equal(validateGifLzw(stale), false)
})
