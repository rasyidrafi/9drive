import { type Facts, unsupported } from './image-processor-stills.ts'
import { MAX_FRAMES, MAX_WEBP_TIMING_VALUE } from './image-processor-webp.ts'

export { inspectWebp, MAX_FRAMES } from './image-processor-webp.ts'

const GIF_SCREEN_DESCRIPTOR_END = 13
const GIF_TRAILER = 0x3b
const GIF_EXTENSION_INTRODUCER = 0x21
const GIF_IMAGE_SEPARATOR = 0x2c

function gifColorTableBytes(flags: number): number {
  const hasTable = 0x80
  const sizeMask = 7
  const bytesPerColor = 3
  return (flags & hasTable) === 0 ? 0 : bytesPerColor * (1 << ((flags & sizeMask) + 1))
}

function gifControlDelay(block: Buffer): number {
  const controlPayloadBytes = 4
  const delayAt = 2
  const transparentColorIndexAt = 4
  const reservedOrUserInput = 0xe2
  const disposalMask = 0x1c
  const maxDefinedDisposal = 0x0c
  const millisecondsPerCentisecond = 10
  const flags = block[1]
  if (
    block[0] !== controlPayloadBytes ||
    block.at(transparentColorIndexAt) !== 0 ||
    (flags & reservedOrUserInput) !== 0 ||
    (flags & disposalMask) > maxDefinedDisposal
  )
    unsupported()
  return block.readUInt16LE(delayAt) * millisecondsPerCentisecond
}

function gifLoopCount(block: Buffer): number {
  const applicationIdentifierBytes = 11
  const signatureEnd = 1 + applicationIdentifierBytes
  const loopSubBlockBytes = 3
  const loopSubBlockAt = 12
  const loopCommandAt = 13
  const repeatsAt = 14
  const terminatorAt = 16
  if (
    block[0] !== applicationIdentifierBytes ||
    !['NETSCAPE2.0', 'ANIMEXTS1.0'].includes(block.toString('ascii', 1, signatureEnd)) ||
    block.at(loopSubBlockAt) !== loopSubBlockBytes ||
    block.at(loopCommandAt) !== 1 ||
    block.at(terminatorAt) !== 0
  )
    unsupported()
  const repeats = block.readUInt16LE(repeatsAt)
  const loop = repeats === 0 ? 0 : repeats + 1
  if (loop > MAX_WEBP_TIMING_VALUE) unsupported()
  return loop
}

type GifCanvas = { width: number; height: number; globalTable: number }

function checkGifFrameBounds(descriptor: Buffer, canvas: GifCanvas): void {
  const topAt = 2
  const widthAt = 4
  const heightAt = 6
  const left = descriptor.readUInt16LE(0)
  const top = descriptor.readUInt16LE(topAt)
  const width = descriptor.readUInt16LE(widthAt)
  const height = descriptor.readUInt16LE(heightAt)
  if (width === 0 || height === 0 || left + width > canvas.width || top + height > canvas.height)
    unsupported()
}

function gifFrameEnd(data: Buffer, { at, canvas }: { at: number; canvas: GifCanvas }): number {
  const descriptorBytes = 9
  const reservedFlags = 0x18
  const maxLzwCodeSize = 8
  const descriptorEnd = at + descriptorBytes
  if (descriptorEnd > data.length) unsupported()
  checkGifFrameBounds(data.subarray(at, descriptorEnd), canvas)
  const flags = data.readUInt8(descriptorEnd - 1)
  if ((flags & reservedFlags) !== 0) unsupported()
  const localTable = gifColorTableBytes(flags)
  if (canvas.globalTable === 0 && localTable === 0) unsupported()
  const codeSizeAt = descriptorEnd + localTable
  const codeSize = data.at(codeSizeAt)
  if (codeSize === undefined || codeSize < 2 || codeSize > maxLzwCodeSize) unsupported()
  return gifSubBlocksEnd(data, codeSizeAt + 1)
}

function gifSubBlocksEnd(data: Buffer, start: number): number {
  let at = start
  while (at < data.length) {
    const length = data.readUInt8(at++)
    if (length === 0) return at
    at += length
  }
  return unsupported()
}

function readGifCanvas(data: Buffer): GifCanvas {
  const widthAt = 6
  const heightAt = 8
  const flagsAt = 10
  if (data.length < GIF_SCREEN_DESCRIPTOR_END) unsupported()
  const width = data.readUInt16LE(widthAt)
  const height = data.readUInt16LE(heightAt)
  if (width === 0 || height === 0) unsupported()
  return { width, height, globalTable: gifColorTableBytes(data.readUInt8(flagsAt)) }
}

type GifTiming = { extensions: Map<'delay' | 'loop', number>; delays: number[] }

export function inspectGif(data: Buffer): Facts {
  const canvas = readGifCanvas(data)
  let at = GIF_SCREEN_DESCRIPTOR_END + canvas.globalTable
  const timing: GifTiming = { extensions: new Map(), delays: [] }
  while (at < data.length) {
    const tag = data.readUInt8(at++)
    if (tag === GIF_TRAILER) {
      if (at !== data.length) unsupported()
      return gifFacts(timing)
    }
    if (tag === GIF_EXTENSION_INTRODUCER) {
      at = readGifExtension(data, { at, timing })
    } else {
      if (tag !== GIF_IMAGE_SEPARATOR) unsupported()
      at = gifFrameEnd(data, { at, canvas })
      appendGifDelay(timing)
    }
  }
  return unsupported()
}

function appendGifDelay({ extensions, delays }: GifTiming): void {
  delays.push(extensions.get('delay') ?? 0)
  if (delays.length > MAX_FRAMES) unsupported()
  extensions.delete('delay')
}

function gifFacts({ delays, extensions }: GifTiming): Facts {
  // WHY: libvips writes a static WebP for a one-frame GIF, dropping its delay and loop.
  if (
    extensions.has('delay') ||
    delays.length < 2 ||
    delays.some((delay) => delay <= 0 || delay > MAX_WEBP_TIMING_VALUE)
  )
    unsupported()
  return {
    format: 'gif',
    lossless: true,
    frames: delays.length,
    delays,
    loop: extensions.get('loop') ?? 1,
  }
}

function readGifExtension(data: Buffer, { at, timing }: { at: number; timing: GifTiming }): number {
  const extension = parseGifExtension(data, at)
  if (timing.extensions.has(extension.kind)) unsupported()
  timing.extensions.set(extension.kind, extension.value)
  return extension.next
}

function parseGifExtension(
  data: Buffer,
  at: number,
): { kind: 'delay' | 'loop'; next: number; value: number } {
  const graphicsControl = 0xf9
  const application = 0xff
  const tag = data.at(at++)
  if (tag === graphicsControl) {
    const controlBytes = 6
    const next = at + controlBytes
    return { kind: 'delay', next, value: gifControlDelay(data.subarray(at, next)) }
  }
  if (tag === application) {
    const applicationBytes = 17
    const next = at + applicationBytes
    return { kind: 'loop', next, value: gifLoopCount(data.subarray(at, next)) }
  }
  // WHY: Other extensions may carry unrepresentable metadata or even draw text.
  return unsupported()
}
