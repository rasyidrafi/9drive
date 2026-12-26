import { crc32, inflateSync } from 'node:zlib'
import { MAX_INPUT_PIXELS } from './still.js'
import type { DisplayTime } from './timeline.js'

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex')
const PNG_CHUNK_OVERHEAD = 12
const PNG_CHUNK_HEADER_BYTES = 8
const PNG_TYPE_OFFSET = 4
const PNG_CRC_BYTES = 4
const PNG_IHDR_BYTES = 13
export const PNG_IHDR_END = PNG_SIGNATURE.length + PNG_CHUNK_OVERHEAD + PNG_IHDR_BYTES
const MAX_APNG_CHUNKS = 10_000
const MAX_APNG_ADVERTISED_FRAMES = 10_000
const ACTL_BYTES = 8
const FCTL_BYTES = 26
const SEQUENCE_NUMBER_BYTES = 4
const DEFAULT_DELAY_DENOMINATOR = 100
const ZERO_DELAY_SECONDS = 0.1
const MAX_COLOUR_CHUNK_BYTES = 1_048_576
const MAX_INFLATED_ICC_BYTES = 4_194_304
const MAX_ICC_NAME_BYTES = 79
const EXIF_PREAMBLE = Buffer.from('457869660000', 'hex')
const TIFF_HEADER_BYTES = 8
const TIFF_IFD_OFFSET_FIELD = 4
const TIFF_ENTRY_COUNT_OFFSET = 4
const TIFF_ENTRY_VALUE_OFFSET = 8
const TIFF_ENTRY_BYTES = 12
const TIFF_MAGIC = 42
const MAX_TIFF_ENTRIES = 4096
const TIFF_ORIENTATION = 0x112
const TIFF_SHORT = 3
const MAX_EXIF_ORIENTATION = 8

type PngChunk = { type: string; start: number; payload: Buffer; end: number }
type Canvas = { width: number; height: number }
type ApngState = {
  advertised: number; expectedSequence: number; seenIdat: boolean; seenFdat: boolean
  currentData: number; firstUsesIdat: boolean; duration: number; frames: DisplayTime[]
}

function invalidApng(): never { throw new Error('invalid or unsupported image sequence') }

// WHY: PNG eXIf is an untrusted TIFF IFD; bounds-check offsets and read only orientation.
function tiffReaders(data: Buffer) {
  if (data.length < TIFF_HEADER_BYTES) invalidApng()
  const byteOrder = data.toString('ascii', 0, 2)
  if (byteOrder !== 'II' && byteOrder !== 'MM') invalidApng()
  return {
    u16: (at: number) => byteOrder === 'II' ? data.readUInt16LE(at) : data.readUInt16BE(at),
    u32: (at: number) => byteOrder === 'II' ? data.readUInt32LE(at) : data.readUInt32BE(at),
  }
}

function stripExifPreamble(payload: Buffer): Buffer {
  return payload.subarray(0, EXIF_PREAMBLE.length).equals(EXIF_PREAMBLE) ? payload.subarray(EXIF_PREAMBLE.length) : payload
}

function exifOrientation(data: Buffer): number {
  const { u16, u32 } = tiffReaders(data)
  if (u16(2) !== TIFF_MAGIC) invalidApng()
  const offset = u32(TIFF_IFD_OFFSET_FIELD)
  if (offset > data.length - 2) invalidApng()
  const count = u16(offset)
  if (count > MAX_TIFF_ENTRIES || offset + 2 + count * TIFF_ENTRY_BYTES > data.length) invalidApng()
  for (let index = 0; index < count; index++) {
    const at = offset + 2 + index * TIFF_ENTRY_BYTES
    if (u16(at) !== TIFF_ORIENTATION) continue
    if (u16(at + 2) !== TIFF_SHORT || u32(at + TIFF_ENTRY_COUNT_OFFSET) !== 1) invalidApng()
    const value = u16(at + TIFF_ENTRY_VALUE_OFFSET)
    return validateOrientation(value)
  }
  return 1
}

function validateOrientation(value: number): number {
  if (value < 1 || value > MAX_EXIF_ORIENTATION) invalidApng()
  return value
}

function validateApngEnvelope(chunks: PngChunk[], complete: boolean): void {
  if (!complete || chunks.length >= MAX_APNG_CHUNKS) invalidApng()
  const first = chunks.at(0)
  const last = chunks.at(-1)
  if (first?.type !== 'IHDR' || first.payload.length !== PNG_IHDR_BYTES || last?.type !== 'IEND' || last.payload.length !== 0) invalidApng()
}

function scanApngChunks(input: Buffer): PngChunk[] | null {
  if (!input.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) invalidApng()
  const chunks: PngChunk[] = []
  let at = PNG_SIGNATURE.length
  let animated = false
  while (at + PNG_CHUNK_OVERHEAD <= input.length && chunks.length < MAX_APNG_CHUNKS) {
    const length = input.readUInt32BE(at)
    const type = input.toString('ascii', at + PNG_TYPE_OFFSET, at + PNG_CHUNK_HEADER_BYTES)
    animated ||= type === 'acTL'
    const end = at + PNG_CHUNK_OVERHEAD + length
    if (end > input.length) {
      if (animated) invalidApng()
      return null
    }
    chunks.push({ type, start: at, payload: input.subarray(at + PNG_CHUNK_HEADER_BYTES, end - PNG_CRC_BYTES), end })
    at = end
    if (type === 'IEND') break
  }
  // WHY: Static PNG is validated and decoded by the still path.
  if (!animated) return null
  validateApngEnvelope(chunks, at === input.length)
  return chunks
}

function apngCanvas(header: Buffer): Canvas {
  const heightOffset = 4
  const width = header.readUInt32BE(0)
  const height = header.readUInt32BE(heightOffset)
  if (width === 0 || height === 0 || width * height > MAX_INPUT_PIXELS) invalidApng()
  return { width, height }
}

const FRAME_CONTROL_OFFSETS = { width: 4, height: 8, left: 12, top: 16, delayNum: 20, delayDen: 22, dispose: 24, blend: 25 }

function apngFrameCoversCanvas(payload: Buffer, { width, height }: Canvas): boolean {
  const offsets = FRAME_CONTROL_OFFSETS
  const frameWidth = payload.readUInt32BE(offsets.width)
  const frameHeight = payload.readUInt32BE(offsets.height)
  const left = payload.readUInt32BE(offsets.left)
  const top = payload.readUInt32BE(offsets.top)
  if (frameWidth === 0 || frameHeight === 0 || left + frameWidth > width || top + frameHeight > height) invalidApng()
  return frameWidth === width && frameHeight === height && left === 0 && top === 0
}

function apngFrameDelay(payload: Buffer): number {
  const offsets = FRAME_CONTROL_OFFSETS
  if (payload[offsets.dispose] > 2 || payload[offsets.blend] > 1) invalidApng()
  const numerator = payload.readUInt16BE(offsets.delayNum)
  const denominator = payload.readUInt16BE(offsets.delayDen)
  // WHY: A zero delay is decoder-dependent; use 100 ms consistently.
  return numerator === 0 ? ZERO_DELAY_SECONDS : numerator / (denominator === 0 ? DEFAULT_DELAY_DENOMINATOR : denominator)
}

function startApngFrame(state: ApngState, { payload, canvas }: { payload: Buffer; canvas: Canvas }): void {
  if (state.advertised === 0 || payload.length !== FCTL_BYTES) invalidApng()
  if (state.frames.length > 0 && state.currentData === 0) invalidApng()
  if (payload.readUInt32BE(0) !== state.expectedSequence++) invalidApng()
  const fullCanvas = apngFrameCoversCanvas(payload, canvas)
  const duration = apngFrameDelay(payload)
  if (state.frames.length === 0 && !state.seenIdat) {
    state.firstUsesIdat = true
    if (!fullCanvas) invalidApng()
  }
  state.frames.push({ start: state.duration, duration })
  state.duration += duration
  state.currentData = 0
}

function addDefaultImageData(state: ApngState, payload: Buffer): void {
  const frameCount = state.frames.length
  if (state.advertised === 0 || state.seenFdat || frameCount > 1 || (frameCount === 1 && !state.firstUsesIdat)) invalidApng()
  state.seenIdat = true
  if (frameCount > 0) state.currentData += payload.length
}

function addFrameData(state: ApngState, payload: Buffer): void {
  const frameCount = state.frames.length
  if (!state.seenIdat || frameCount === 0 || (state.firstUsesIdat && frameCount === 1) || payload.length < SEQUENCE_NUMBER_BYTES) invalidApng()
  if (payload.readUInt32BE(0) !== state.expectedSequence++) invalidApng()
  state.seenFdat = true
  state.currentData += payload.length - SEQUENCE_NUMBER_BYTES
}

function validateIccProfile(payload: Buffer): void {
  const nameEnd = payload.indexOf(0)
  if (nameEnd < 1 || nameEnd > Math.min(MAX_ICC_NAME_BYTES, payload.length - 2) || payload[nameEnd + 1] !== 0) invalidApng()
  try { inflateSync(payload.subarray(nameEnd + 2), { maxOutputLength: MAX_INFLATED_ICC_BYTES }) } catch { invalidApng() }
}

type ApngMetadata = { orientation?: number; colours: Map<string, Buffer> }

function recordApngMetadata(metadata: ApngMetadata, { input, chunk, seenIdat }: { input: Buffer; chunk: PngChunk; seenIdat: boolean }): void {
  const { type, payload, start, end } = chunk
  if (type === 'eXIf') {
    if (metadata.orientation !== undefined) invalidApng()
    metadata.orientation = exifOrientation(stripExifPreamble(payload))
    return
  }
  if (!['iCCP', 'sRGB', 'gAMA', 'cHRM'].includes(type)) return
  if (seenIdat || metadata.colours.has(type) || payload.length > MAX_COLOUR_CHUNK_BYTES) invalidApng()
  if (type === 'iCCP') validateIccProfile(payload)
  metadata.colours.set(type, input.subarray(start, end))
}

function handleApngChunk(state: ApngState, { chunk, canvas }: { chunk: PngChunk; canvas: Canvas }): boolean {
  const { type, payload } = chunk
  switch (type) {
    case 'acTL':
      if (state.advertised !== 0 || state.seenIdat || payload.length !== ACTL_BYTES) invalidApng()
      state.advertised = payload.readUInt32BE(0)
      if (state.advertised < 1 || state.advertised > MAX_APNG_ADVERTISED_FRAMES) invalidApng()
      return true
    case 'fcTL':
      startApngFrame(state, { payload, canvas })
      return true
    case 'IDAT':
      addDefaultImageData(state, payload)
      return true
    case 'fdAT':
      addFrameData(state, payload)
      return true
    default:
      return false
  }
}

export type ApngPlan = Canvas & { orientation: number; frames: DisplayTime[]; duration: number; pngColours: Buffer[] }

function validateApngFrames({ seenIdat, currentData, advertised, frames, duration }: ApngState): void {
  if (!seenIdat || currentData === 0 || advertised !== frames.length || !Number.isFinite(duration) || duration <= 0) invalidApng()
}

export function parseApng(input: Buffer): ApngPlan | null {
  const chunks = scanApngChunks(input)
  if (!chunks) return null
  const canvas = apngCanvas(chunks[0].payload)
  const state: ApngState = {
    advertised: 0, expectedSequence: 0, seenIdat: false, seenFdat: false, currentData: 0,
    firstUsesIdat: false, duration: 0, frames: [],
  }
  const metadata: ApngMetadata = { colours: new Map() }
  for (const chunk of chunks) {
    const crcOffset = chunk.end - PNG_CRC_BYTES
    if (crc32(input.subarray(chunk.start + PNG_TYPE_OFFSET, crcOffset)) !== input.readUInt32BE(crcOffset)) invalidApng()
    if (!handleApngChunk(state, { chunk, canvas })) recordApngMetadata(metadata, { input, chunk, seenIdat: state.seenIdat })
  }
  validateApngFrames(state)
  return { ...canvas, orientation: metadata.orientation ?? 1, frames: state.frames, duration: state.duration, pngColours: [...metadata.colours.values()] }
}
