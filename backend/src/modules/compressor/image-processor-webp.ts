import { type Facts, hdrMetadata, unsupported } from './image-processor-stills.ts'

export const MAX_FRAMES = 120
export const MAX_WEBP_TIMING_VALUE = 65535

function* webpChunks(data: Buffer, start: number): Generator<{ tag: string; body: Buffer }> {
  const tagBytes = 4
  const chunkHeaderBytes = 8
  let at = start
  while (at < data.length) {
    const bodyAt = at + chunkHeaderBytes
    if (bodyAt > data.length) unsupported()
    const length = data.readUInt32LE(at + tagBytes)
    const end = bodyAt + length
    const next = end + (length & 1)
    if (next > data.length) unsupported()
    yield { tag: data.toString('ascii', at, at + tagBytes), body: data.subarray(bodyAt, end) }
    at = next
  }
}

type WebpCanvas = { width: number; height: number; flags: number }
const WEBP_ANIMATION_FLAG = 2
const WEBP_FIELD_BYTES = 3

function webpCanvas(body: Buffer): WebpCanvas {
  const canvasBytes = 10
  const reservedFlags = 0xc1
  const [flags, reserved1, reserved2, reserved3] = body
  if (
    body.length !== canvasBytes ||
    (flags & reservedFlags) !== 0 ||
    reserved1 !== 0 ||
    reserved2 !== 0 ||
    reserved3 !== 0
  )
    unsupported()
  const widthAt = 4
  return {
    flags,
    width: body.readUIntLE(widthAt, WEBP_FIELD_BYTES) + 1,
    height: body.readUIntLE(widthAt + WEBP_FIELD_BYTES, WEBP_FIELD_BYTES) + 1,
  }
}

const WEBP_FRAME_HEADER_BYTES = 16

function webpFrameDelay(body: Buffer, canvas: WebpCanvas): number {
  const reservedFlags = 0xfc
  if (
    body.length < WEBP_FRAME_HEADER_BYTES ||
    (body[WEBP_FRAME_HEADER_BYTES - 1] & reservedFlags) !== 0
  )
    unsupported()
  const widthAt = 2 * WEBP_FIELD_BYTES
  const heightAt = widthAt + WEBP_FIELD_BYTES
  const delayAt = heightAt + WEBP_FIELD_BYTES
  const left = body.readUIntLE(0, WEBP_FIELD_BYTES) * 2
  const top = body.readUIntLE(WEBP_FIELD_BYTES, WEBP_FIELD_BYTES) * 2
  const width = body.readUIntLE(widthAt, WEBP_FIELD_BYTES) + 1
  const height = body.readUIntLE(heightAt, WEBP_FIELD_BYTES) + 1
  const delay = body.readUIntLE(delayAt, WEBP_FIELD_BYTES)
  if (
    left + width > canvas.width ||
    top + height > canvas.height ||
    delay === 0 ||
    delay > MAX_WEBP_TIMING_VALUE
  )
    unsupported()
  return delay
}

function isWebpImageTag(tag: string): tag is 'VP8 ' | 'VP8L' {
  return tag === 'VP8 ' || tag === 'VP8L'
}

function webpFrameIsLossless(body: Buffer): boolean {
  let image: 'VP8 ' | 'VP8L' | undefined
  let alpha = false
  for (const { tag } of webpChunks(body, WEBP_FRAME_HEADER_BYTES)) {
    if (tag === 'ALPH') {
      if (alpha || image !== undefined) unsupported()
      alpha = true
    } else if (isWebpImageTag(tag)) {
      if (image !== undefined || (alpha && tag === 'VP8L')) unsupported()
      image = tag
    } else unsupported()
  }
  if (image === undefined) unsupported()
  return image === 'VP8L'
}

type WebpState = {
  canvas?: WebpCanvas
  animation?: { loop: number; background: number }
  still?: 'VP8 ' | 'VP8L'
  seen: Set<string>
}

function readWebpChunk(state: WebpState, { tag, body }: { tag: string; body: Buffer }): void {
  if (state.seen.has(tag)) unsupported()
  if (tag === 'VP8X') state.canvas = webpCanvas(body)
  else if (tag === 'ANIM') state.animation = readWebpAnimation(body, state.canvas)
  else if (tag === 'XMP ') {
    if (hdrMetadata(body)) unsupported()
  } else if (tag !== 'ICCP' && tag !== 'EXIF') readWebpStillChunk(state, tag)
  state.seen.add(tag)
}

function readWebpAnimation(body: Buffer, canvas: WebpCanvas | undefined) {
  const animationBytes = 6
  const loopAt = 4
  if (!canvas || (canvas.flags & WEBP_ANIMATION_FLAG) === 0 || body.length !== animationBytes)
    unsupported()
  return { background: body.readUInt32LE(0), loop: body.readUInt16LE(loopAt) }
}

function readWebpStillChunk(state: WebpState, tag: string): void {
  if (state.still !== undefined || state.animation) unsupported()
  if (tag === 'ALPH') return
  if (!isWebpImageTag(tag)) unsupported()
  if (tag === 'VP8L' && state.seen.has('ALPH')) unsupported()
  state.still = tag
}

function webpFacts(state: WebpState, frames: { delay: number; lossless: boolean }[]): Facts {
  checkWebpImage(state, frames.length)
  const { animation, canvas, still, seen } = state
  const metadata = checkWebpMetadata(canvas, seen)
  return {
    format: 'webp',
    lossless: still !== 'VP8 ' && frames.every((frame) => frame.lossless),
    ...metadata,
    frames: animation ? frames.length : 1,
    delays: frames.map((frame) => frame.delay),
    loop: animation?.loop,
    background: animation?.background,
  }
}

function checkWebpImage(state: WebpState, frameCount: number): void {
  const { animation, canvas, still } = state
  const flags = canvas?.flags ?? 0
  if (
    animation
      ? still !== undefined || frameCount === 0
      : still === undefined || (flags & WEBP_ANIMATION_FLAG) !== 0
  )
    unsupported()
}

function checkWebpMetadata(canvas: WebpCanvas | undefined, seen: Set<string>) {
  const icc = seen.has('ICCP')
  const exif = seen.has('EXIF')
  const xmp = seen.has('XMP ')
  if (!canvas && (icc || exif || xmp || seen.has('ALPH'))) unsupported()
  checkWebpMetadataFlags(canvas?.flags ?? 0, { icc, exif, xmp })
  return { exif, icc, xmp }
}

function checkWebpMetadataFlags(
  flags: number,
  { icc, exif, xmp }: { icc: boolean; exif: boolean; xmp: boolean },
): void {
  const metadataFlags = { icc: 0x20, exif: 8, xmp: 4 }
  if (
    ((flags & metadataFlags.icc) !== 0) !== icc ||
    ((flags & metadataFlags.exif) !== 0) !== exif ||
    ((flags & metadataFlags.xmp) !== 0) !== xmp
  )
    unsupported()
}

export function inspectWebp(data: Buffer): Facts {
  const riffHeaderBytes = 8
  const webpHeaderBytes = 12
  const riffSizeAt = 4
  if (
    data.length < webpHeaderBytes ||
    data.toString('ascii', riffHeaderBytes, webpHeaderBytes) !== 'WEBP' ||
    data.readUInt32LE(riffSizeAt) + riffHeaderBytes !== data.length
  )
    unsupported()
  const state: WebpState = { seen: new Set() }
  const frames: { delay: number; lossless: boolean }[] = []
  for (const chunk of webpChunks(data, webpHeaderBytes)) {
    if (chunk.tag === 'ANMF') {
      if (!state.animation || !state.canvas || frames.length >= MAX_FRAMES) unsupported()
      frames.push({
        delay: webpFrameDelay(chunk.body, state.canvas),
        lossless: webpFrameIsLossless(chunk.body),
      })
    } else {
      readWebpChunk(state, chunk)
    }
  }
  return webpFacts(state, frames)
}
