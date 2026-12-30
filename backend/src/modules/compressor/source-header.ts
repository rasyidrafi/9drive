import { Readable } from 'node:stream'
import type { Asset } from '../compression/validate.js'
import { range, unsafe } from '../compression/validate-io.js'

const first = 0n
const one = 1n
const headerSize = 12
const riffOffset = 4
const chunkHeader = 8
const maxChunks = 4096
const maxLength = 0xffffffff
const bitmapHeader = 54
const bitmapOffset = 2
const pixelOffset = 10
const dibOffset = 14
const widthOffset = 18
const heightOffset = 22
const planesOffset = 26
const depthOffset = 28
const compressionOffset = 30
const rowBits = 32
const wordBytes = 4

// WHY: Only reconstruct the outer length. Never invent a chunk, a pixel row or an AVI index.
async function checkChunks(asset: Asset, { signal, video }: { signal: AbortSignal; video: boolean }) {
  let position = headerSize
  const state = { payload: false, indexed: false, video }
  for (let count = 0; count < maxChunks && position < Number(asset.size); count++) {
    const start = BigInt(position)
    const bytes = await range(asset, { start, end: start + BigInt(headerSize) - one, signal })
    const tag = bytes.toString('latin1', 0, riffOffset)
    const size = bytes.readUInt32LE(riffOffset)
    if (tag === 'RIFF' || !size) unsafe()
    recordChunk(state, bytes)
    position += chunkHeader + size + size % 2
  }
  if (position !== Number(asset.size) || !state.payload || (video && !state.indexed)) unsafe()
}

function recordChunk(state: { video: boolean; payload: boolean; indexed: boolean }, bytes: Buffer) {
  const tag = bytes.toString('latin1', 0, riffOffset)
  if (state.video) {
    state.payload ||= tag === 'LIST' && bytes.toString('latin1', chunkHeader) === 'movi'
    state.indexed ||= state.payload && tag === 'idx1'
  } else state.payload ||= ['VP8 ', 'VP8L', 'ANMF'].includes(tag)
}

function completeBitmap(bytes: Buffer, size: number) {
  if (bytes.readUInt32LE(dibOffset) !== bitmapHeader - dibOffset || bytes.readUInt16LE(planesOffset) !== 1 || bytes.readUInt32LE(compressionOffset)) return false
  const depth = bytes.readUInt16LE(depthOffset)
  const width = bytes.readInt32LE(widthOffset)
  const height = Math.abs(bytes.readInt32LE(heightOffset))
  const start = bytes.readUInt32LE(pixelOffset)
  const stride = Math.ceil(width * depth / rowBits) * wordBytes
  return width > 0 && height > 0 && start >= bitmapHeader && start + stride * height === size
}

function overlay(asset: Asset, { bytes, signal }: { bytes: Buffer; signal: AbortSignal }): Asset {
  const boundary = BigInt(bytes.length)
  async function* read(start: bigint, end: bigint) {
    signal.throwIfAborted()
    if (start < boundary) yield bytes.subarray(Number(start), Number(end + one))
    if (end >= boundary) yield* await asset.open(start < boundary ? boundary : start, end)
  }
  return { size: asset.size, mimeType: asset.mimeType, open: (start, end) => Promise.resolve(Readable.from(read(start, end))) }
}

export async function sourceHeader(asset: Asset, signal: AbortSignal) {
  if (asset.size < BigInt(bitmapHeader) || asset.size > BigInt(maxLength)) return asset
  const bytes = await range(asset, { start: first, end: BigInt(bitmapHeader) - one, signal })
  const size = Number(asset.size)
  if (bytes.toString('latin1', 0, bitmapOffset) === 'BM') {
    if (bytes.readUInt32LE(bitmapOffset) === size || !completeBitmap(bytes, size)) return asset
    bytes.writeUInt32LE(size, bitmapOffset)
  } else {
    const type = bytes.toString('latin1', chunkHeader, headerSize)
    if (bytes.toString('latin1', 0, riffOffset) !== 'RIFF' || !['AVI ', 'WEBP'].includes(type)) return asset
    if (bytes.readUInt32LE(riffOffset) === size - chunkHeader) return asset
    await checkChunks(asset, { signal, video: type === 'AVI ' })
    bytes.writeUInt32LE(size - chunkHeader, riffOffset)
  }
  return overlay(asset, { bytes, signal })
}
