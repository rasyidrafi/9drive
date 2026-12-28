export const LIMIT = { bytes: 16_777_216, frames: 240, pixels: 16_000_000, totalPixels: 160_000_000,
  dimension: 8192, duration: 120_000, blocks: 100_000, defaultDelay: 100 }

export type Bounds = { left: number; top: number; width: number; height: number }
export type PortableFrame = Bounds & { delay: number; disposal: number; blend: boolean; bytes: Uint8Array<ArrayBuffer>; type: string; background?: string }
export type PortableAnimation = { width: number; height: number; frames: PortableFrame[]; background?: string }

export function invalid(): never { throw new Error('Invalid animation') }
export function validateDimensions({ width, height }: Pick<Bounds, 'width' | 'height'>) {
  if (!width || !height || width > LIMIT.dimension || height > LIMIT.dimension || width * height > LIMIT.pixels) invalid()
}
export function validateFrame(animation: PortableAnimation, frame: Bounds) {
  validateDimensions(frame)
  if (frame.left + frame.width > animation.width || frame.top + frame.height > animation.height ||
      animation.frames.length >= LIMIT.frames || animation.width * animation.height * (animation.frames.length + 1) > LIMIT.totalPixels) invalid()
}
export function joinBytes(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(parts.reduce((length, part) => length + part.length, 0))
  let offset = 0
  for (const part of parts) { result.set(part, offset); offset += part.length }
  return result
}
const WORD_BASE = 65_536
export class Binary {
  readonly view: DataView
  readonly data: Uint8Array
  constructor(data: Uint8Array) { this.data = data; this.view = new DataView(data.buffer, data.byteOffset, data.byteLength) }
  byte(offset: number) { return this.view.getUint8(offset) }
  word(offset: number) { return this.view.getUint16(offset, true) }
  uint24(offset: number) { return this.word(offset) + this.byte(offset + 2) * WORD_BASE }
  uint32(offset: number) { return this.view.getUint32(offset, true) }
  text(offset: number, length: number) { return new TextDecoder('ascii').decode(this.slice(offset, offset + length)) }
  slice(start: number, end: number) {
    if (start < 0 || end < start || end > this.data.length) invalid()
    return this.data.subarray(start, end)
  }
}
export function blockBudget() {
  let count = 0
  return { step() { if (++count > LIMIT.blocks) invalid() } }
}
