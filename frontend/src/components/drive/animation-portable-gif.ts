import { Binary, blockBudget, invalid, joinBytes, LIMIT, type PortableAnimation, type Bounds, validateDimensions, validateFrame } from './animation-portable-binary'

const GIF = { header: 13, width: 6, height: 8, packed: 10, background: 11, colorFlag: 0x80, colorMask: 7, colorBytes: 3,
  extension: 0x21, graphic: 0xf9, text: 0x01, image: 0x2c, trailer: 0x3b, controlSize: 4, controlBytes: 6,
  descriptor: 9, frameWidth: 4, frameHeight: 6, framePacked: 8, delay: 4, disposalShift: 2, disposalMask: 7,
  transparent: 1, maxDisposal: 3, maxLzw: 8, delayScale: 10 }
const EMPTY_CONTROL = new Uint8Array([GIF.extension, GIF.graphic, GIF.controlSize, 0, 0, 0, 0, 0])
type GifState = { input: Binary; animation: PortableAnimation; budget: ReturnType<typeof blockBudget>; offset: number; table: Uint8Array; control: Uint8Array; background?: string }

function colorTableSize(packed: number) {
  return packed & GIF.colorFlag ? GIF.colorBytes * (1 << ((packed & GIF.colorMask) + 1)) : 0
}
function backgroundColor(input: Binary, size: number) {
  const index = input.byte(GIF.background) * GIF.colorBytes
  if (index + GIF.colorBytes > size) return undefined
  const start = GIF.header + index
  return `rgb(${input.byte(start)}, ${input.byte(start + 1)}, ${input.byte(start + 2)})`
}
function beginGif(data: Uint8Array): GifState {
  const input = new Binary(data)
  if (input.data.length < GIF.header || !['GIF87a', 'GIF89a'].includes(input.text(0, GIF.width))) invalid()
  const animation: PortableAnimation = { width: input.word(GIF.width), height: input.word(GIF.height), frames: [] }
  validateDimensions(animation)
  const size = colorTableSize(input.byte(GIF.packed))
  const table = input.slice(GIF.header, GIF.header + size)
  return { input, animation, budget: blockBudget(), offset: GIF.header + size, table,
    control: EMPTY_CONTROL, background: backgroundColor(input, size) }
}
function skipBlocks(state: GifState) {
  for (;;) {
    state.budget.step()
    const size = state.input.byte(state.offset++)
    if (!size) return
    state.input.slice(state.offset, state.offset + size)
    state.offset += size
  }
}
function readExtension(state: GifState) {
  const label = state.input.byte(state.offset++)
  if (label !== GIF.graphic) {
    skipBlocks(state)
    if (label === GIF.text) state.control = EMPTY_CONTROL
    return
  }
  const control = state.input.slice(state.offset - 2, state.offset + GIF.controlBytes)
  const view = new Binary(control)
  if (view.byte(2) !== GIF.controlSize || view.byte(control.length - 1) !== 0) invalid()
  state.control = control
  state.offset += GIF.controlBytes
}
function frameBounds(input: Binary, offset: number): Bounds {
  return { left: input.word(offset), top: input.word(offset + 2), width: input.word(offset + GIF.frameWidth), height: input.word(offset + GIF.frameHeight) }
}
function gifFrameBytes(state: GifState, { bounds, descriptor, local, imageStart }: { bounds: Bounds; descriptor: Uint8Array; local: Uint8Array; imageStart: number }) {
  const header = state.input.slice(0, GIF.header).slice()
  const headerView = new DataView(header.buffer)
  headerView.setUint16(GIF.width, bounds.width, true); headerView.setUint16(GIF.height, bounds.height, true)
  descriptor.fill(0, 1, GIF.frameWidth + 1)
  return joinBytes([header, state.table, state.control, descriptor, local, state.input.slice(imageStart, state.offset), new Uint8Array([GIF.trailer])])
}
function readImage(state: GifState) {
  const { input, animation } = state
  const bounds = frameBounds(input, state.offset)
  validateFrame(animation, bounds)
  const descriptor = input.slice(state.offset - 1, state.offset + GIF.descriptor).slice()
  const localSize = colorTableSize(input.byte(state.offset + GIF.framePacked))
  state.offset += GIF.descriptor
  const local = input.slice(state.offset, state.offset + localSize)
  state.offset += localSize
  if (!localSize && !state.table.length) invalid()
  const imageStart = state.offset++
  const lzw = input.byte(imageStart)
  if (lzw < 2 || lzw > GIF.maxLzw) invalid()
  skipBlocks(state)
  const control = new Binary(state.control)
  const disposal = (control.byte(GIF.controlSize - 1) >> GIF.disposalShift) & GIF.disposalMask
  if (disposal > GIF.maxDisposal) invalid()
  animation.frames.push({ ...bounds, delay: control.word(GIF.delay) * GIF.delayScale || LIMIT.defaultDelay, disposal, blend: true,
    background: control.byte(GIF.controlSize - 1) & GIF.transparent ? undefined : state.background,
    bytes: gifFrameBytes(state, { bounds, descriptor, local, imageStart }), type: 'image/gif' })
  state.control = EMPTY_CONTROL
}
export function parsePortableGif(data: Uint8Array): PortableAnimation {
  const state = beginGif(data)
  while (state.offset < data.length) {
    state.budget.step()
    const marker = state.input.byte(state.offset++)
    if (marker === GIF.trailer) {
      if (state.offset !== data.length) invalid()
      return state.animation
    }
    if (marker === GIF.extension) readExtension(state)
    else if (marker === GIF.image) readImage(state)
    else invalid()
  }
  return invalid()
}
