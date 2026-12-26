import { maxAnimationFrames } from './timeline.js'
import { cooperate, dimensions, invalid, OPAQUE_ALPHA, RGB_CHANNELS } from './animation-guards.js'
import type { DeltaFrame, GifAnimation } from './animation.js'

export const RESTORE_PREVIOUS = 3

const HEADER_BYTES = 13
const HEADER = { signatureEnd: 6, width: 6, height: 8, packed: 10, background: 11 }
const TAG = { trailer: 0x3b, extension: 0x21, control: 0xf9, text: 0x01, image: 0x2c }
const CONTROL = { bytes: 6, size: 4, packed: 1, delay: 2, index: 4, terminator: 5,
  disposalShift: 2, disposalMask: 7, reserved: 0xe0, delayUnitMs: 10 }
const IMAGE = { top: 2, width: 4, height: 6, packed: 8, bytes: 9, reserved: 0x18,
  minLzwCodeSize: 2, maxLzwCodeSize: 8, standaloneY: 3 }
const HAS_PALETTE = 0x80
const PALETTE_SIZE_MASK = 7
const DEFAULT_DELAY_MS = 100
const DEFAULT_CONTROL = { disposal: 0, delay: DEFAULT_DELAY_MS, transparent: false, index: 0 }

function paletteBytes(packed: number): number {
  return (packed & HAS_PALETTE) !== 0 ? RGB_CHANNELS * (1 << ((packed & PALETTE_SIZE_MASK) + 1)) : 0
}

function readHeader(input: Buffer) {
  if (input.length < HEADER_BYTES || !['GIF87a', 'GIF89a'].includes(input.toString('ascii', 0, HEADER.signatureEnd))) invalid()
  const width = input.readUInt16LE(HEADER.width)
  const height = input.readUInt16LE(HEADER.height)
  dimensions(width, height)
  const paletteSize = paletteBytes(input[HEADER.packed])
  const next = HEADER_BYTES + paletteSize
  if (next > input.length) invalid()
  const palette = input.subarray(HEADER_BYTES, next)
  const index = input[HEADER.background] * RGB_CHANNELS
  const rgb = index + RGB_CHANNELS <= palette.length ? palette.subarray(index, index + RGB_CHANNELS) : [0, 0, 0]
  return { width, height, paletteSize, next, palette, background: Buffer.from([...rgb, OPAQUE_ALPHA]) }
}

function readControl(input: Buffer, at: number) {
  if (at < 0 || at + CONTROL.bytes > input.length || input.readUInt8(at) !== CONTROL.size || input[at + CONTROL.terminator] !== 0) invalid()
  const packed = input[at + CONTROL.packed]
  const disposal = (packed >> CONTROL.disposalShift) & CONTROL.disposalMask
  if (disposal > RESTORE_PREVIOUS || (packed & CONTROL.reserved) !== 0) invalid()
  const delay = input.readUInt16LE(at + CONTROL.delay) * CONTROL.delayUnitMs
  return { disposal, delay: delay === 0 ? DEFAULT_DELAY_MS : delay,
    transparent: (packed & 1) !== 0, index: input[at + CONTROL.index] }
}

type GifCursor = { at: number; steps: number; input: Buffer; signal: AbortSignal }

// WHY: Length-prefixed compressed data must end with a zero sub-block, even on unretained frames.
async function skipSubBlocks(cursor: GifCursor): Promise<void> {
  const { input, signal } = cursor
  for (;;) {
    await cooperate(++cursor.steps, signal)
    if (cursor.at >= input.length) invalid()
    const length = input[cursor.at++]
    if (length === 0) return
    if (length > input.length - cursor.at) invalid()
    cursor.at += length
  }
}

function readImage(cursor: GifCursor, { tag, animation: { width, height } }: { tag: number; animation: GifAnimation }) {
  const { input, at } = cursor
  if (tag !== TAG.image || at + IMAGE.bytes > input.length) invalid()
  const left = input.readUInt16LE(at)
  const top = input.readUInt16LE(at + IMAGE.top)
  const frameWidth = input.readUInt16LE(at + IMAGE.width)
  const frameHeight = input.readUInt16LE(at + IMAGE.height)
  const packed = input[at + IMAGE.packed]
  cursor.at += IMAGE.bytes
  dimensions(frameWidth, frameHeight)
  if (left + frameWidth > width || top + frameHeight > height || (packed & IMAGE.reserved) !== 0) invalid()
  return { rect: { left, top, width: frameWidth, height: frameHeight }, localPaletteSize: paletteBytes(packed) }
}

function readImageData(cursor: GifCursor, { localPaletteSize, paletteSize, gce }: {
  localPaletteSize: number; paletteSize: number; gce: typeof DEFAULT_CONTROL
}): void {
  const { input } = cursor
  const activePaletteSize = localPaletteSize === 0 ? paletteSize : localPaletteSize
  if (activePaletteSize === 0 || localPaletteSize > input.length - cursor.at) invalid()
  if (gce.transparent && gce.index * RGB_CHANNELS >= activePaletteSize) invalid()
  cursor.at += localPaletteSize
  if (cursor.at >= input.length || input[cursor.at] < IMAGE.minLzwCodeSize || input[cursor.at] > IMAGE.maxLzwCodeSize) invalid()
  cursor.at++
}

function extensionLabel(cursor: GifCursor): number {
  if (cursor.at >= cursor.input.length) invalid()
  const label = cursor.input[cursor.at++]
  // WHY: Plain text can change the canvas, so it cannot be skipped as metadata.
  if (label === TAG.text) invalid()
  return label
}

export async function parseGif(input: Buffer, signal: AbortSignal): Promise<GifAnimation> {
  const header = readHeader(input)
  const cursor = { at: header.next, steps: 0, input, signal }
  const animation: GifAnimation = { kind: 'gif', width: header.width, height: header.height, frames: [],
    count: 0, duration: 0, transparent: false, gifHeader: input.subarray(0, HEADER_BYTES),
    gifPalette: header.palette, background: header.background }
  let gce = DEFAULT_CONTROL
  while (cursor.at < input.length) {
    await cooperate(++cursor.steps, signal)
    const tag = input[cursor.at++]
    if (tag === TAG.trailer) return finishGif(animation)
    if (tag === TAG.extension) {
      if (extensionLabel(cursor) === TAG.control) {
        gce = readControl(input, cursor.at)
        cursor.at += CONTROL.bytes
      } else await skipSubBlocks(cursor)
      continue
    }
    const imageStart = cursor.at - 1
    const { rect, localPaletteSize } = readImage(cursor, { tag, animation })
    readImageData(cursor, { localPaletteSize, paletteSize: header.paletteSize, gce })
    await skipSubBlocks(cursor)
    recordImage(animation, { rect, gce, cursor, imageStart })
    gce = DEFAULT_CONTROL
  }
  return invalid()
}

function recordImage(animation: GifAnimation, { rect, gce, cursor, imageStart }: {
  rect: Pick<DeltaFrame, 'left' | 'top' | 'width' | 'height'>; gce: typeof DEFAULT_CONTROL; cursor: GifCursor; imageStart: number
}): void {
  if (animation.frames.length < maxAnimationFrames) animation.frames.push({
    ...rect, start: animation.duration, duration: gce.delay, disposal: gce.disposal, blend: true,
    transparent: gce.transparent, transparentIndex: gce.index, image: cursor.input.subarray(imageStart, cursor.at),
  })
  animation.transparent ||= gce.transparent
  animation.duration += gce.delay
  animation.count++
}

function finishGif(animation: GifAnimation): GifAnimation {
  if (animation.count === 0 || !Number.isSafeInteger(animation.duration)) invalid()
  return animation
}

export function gifFrameInput(animation: GifAnimation, frame: DeltaFrame): Buffer {
  const { gifHeader, gifPalette } = animation
  const header = Buffer.from(gifHeader)
  header.writeUInt16LE(frame.width, HEADER.width)
  header.writeUInt16LE(frame.height, HEADER.height)
  const gce = Buffer.from([TAG.extension, TAG.control, CONTROL.size, frame.transparent ? 1 : 0, 0, 0, frame.transparentIndex, 0])
  const descriptorBytes = 1 + IMAGE.bytes
  const descriptor = Buffer.from(frame.image.subarray(0, descriptorBytes))
  descriptor.writeUInt16LE(0, 1)
  descriptor.writeUInt16LE(0, IMAGE.standaloneY)
  return Buffer.concat([header, gifPalette, gce, descriptor, frame.image.subarray(descriptorBytes), Buffer.from([TAG.trailer])])
}
