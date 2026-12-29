import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import sharp from 'sharp'
import type { Asset } from '../src/modules/compression/validate.js'
import { planImageRepair } from '../src/modules/recovery/image-plan.js'

function source(bytes: Buffer): Asset {
  return {
    size: BigInt(bytes.length), mimeType: 'image/webp',
    async open(start, end) { return Readable.from([Buffer.from(bytes.subarray(Number(start), Number(end + 1n)))]) },
  }
}

async function read(asset: Asset, start = 0n, end = asset.size - 1n): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of await asset.open(start, end)) chunks.push(chunk)
  return Buffer.concat(chunks)
}

test('repairs only the RIFF size and exposes repeatable private inclusive ranges', async () => {
  const original = await sharp({ create: { width: 3, height: 2, channels: 3, background: 'red' } }).webp().toBuffer()
  const broken = Buffer.from(original)
  broken.writeUInt32LE(0, 4)
  const controller = new AbortController()
  const result = await planImageRepair(source(broken), { format: 'webp', signal: controller.signal })
  assert.ok(result)
  assert.equal(result.adapter, 'webp-riff-size')
  assert.equal(result.asset.size, BigInt(original.length))
  assert.deepEqual(await read(result.asset), original)
  assert.deepEqual(await read(result.asset, 3n, 9n), original.subarray(3, 10))
  const exposed = await result.asset.open(0n, 7n)
  for await (const chunk of exposed) chunk.fill(0)
  broken.fill(0)
  assert.deepEqual(await read(result.asset), original)
  await assert.rejects(result.asset.open(-1n, 0n))
  await assert.rejects(result.asset.open(1n, 0n))
  await assert.rejects(result.asset.open(0n, result.asset.size))
  controller.abort()
  await assert.rejects(result.asset.open(0n, 0n))
})

test('does not invent missing chunks or markers, or repair other formats', async () => {
  const original = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } }).webp().toBuffer()
  const signal = new AbortController().signal
  assert.equal(await planImageRepair(source(original), { format: 'webp', signal }), null)
  for (const format of ['jpeg', 'png', 'gif']) {
    assert.equal(await planImageRepair(source(original), { format, signal }), null)
  }
  const truncated = Buffer.from(original.subarray(0, original.length - 1))
  truncated.writeUInt32LE(0, 4)
  assert.equal(await planImageRepair(source(truncated), { format: 'webp', signal }), null)
  const oversized = { ...source(original), size: 16n * 1024n * 1024n + 1n }
  assert.equal(await planImageRepair(oversized, { format: 'webp', signal }), null)
})

test('rejects short provider reads and cancellation', async () => {
  const bytes = Buffer.alloc(32)
  const short = { ...source(bytes), async open() { return Readable.from([Buffer.alloc(3)]) } }
  const controller = new AbortController()
  await assert.rejects(planImageRepair(short, { format: 'webp', signal: controller.signal }))
  controller.abort()
  await assert.rejects(planImageRepair(source(bytes), { format: 'webp', signal: controller.signal }))
})
