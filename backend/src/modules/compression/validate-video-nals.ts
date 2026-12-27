import { createHash } from 'node:crypto'
import { unsafe } from './validate-io.js'
import { RESTRICTED_MOV_INPUT_ARGS, runProcess } from './validate-video-process.js'
import type { Asset } from './validate.js'

const NAL_START_CODE = Buffer.from([0, 0, 1])
const START_CODE_BYTES = 3
const NAL_HEADER_BYTES = 1
const NAL_HEADER_MASK = 0x1f
const NAL_NON_IDR = 1
const NAL_IDR = 5
const NAL_SEI = 6
const NAL_SPS = 7
const NAL_PPS = 8
const NAL_AUD = 9
const NAL_FILLER = 12
const ALLOWED_NAL_KINDS = new Set([
  NAL_NON_IDR, NAL_IDR, NAL_SEI, NAL_SPS, NAL_PPS, NAL_AUD, NAL_FILLER,
])
const MAX_NAL_COUNT = 2_000_000
const MAX_SEI_BYTES = 1_048_576
const MAX_X264_SEI_MESSAGES = 2
const EMULATION_PREVENTION_BYTE = 3
const RBSP_ESCAPE_BYTE = 0xff
const RBSP_TRAILING_BYTE = 0x80
const SEI_MESSAGE_TYPE_USER_DATA_UNREGISTERED = 5
const X264_SEI_UUID_BYTES = 16
const X264_SEI_UUID_HEX = 'dc45e9bde6d948b7962cd820d923eeef'
const X264_SEI_PREFIX = 'x264 - core '
const NAL_OUTPUT_MULTIPLIER = 2n
const NAL_OUTPUT_SLACK_BYTES = 1_048_576n

type NalOptions = { asset: Asset; expectedHash: string; signal: AbortSignal; hevc?: boolean }
const HEVC_SEI = 39
const HEVC_MASK = 63
const hevcRasl = 9, hevcBla = 16, hevcCra = 21, hevcVps = 32, hevcAud = 35, hevcFiller = 38
function allowedHevc(kind: number) {
  return kind <= hevcRasl || (kind >= hevcBla && kind <= hevcCra) ||
    (kind >= hevcVps && kind <= hevcAud) || kind === hevcFiller || kind === HEVC_SEI
}
type NalState = {
  hevc: boolean
  tail: Buffer
  current: Buffer[] | undefined
  size: number
  count: number
  hashes: string[]
}

function appendNalData(state: NalState, data: Buffer): void {
  if (state.current === undefined || data.length === 0) return
  state.size += data.length
  if (state.size > MAX_SEI_BYTES) unsafe()
  state.current.push(Buffer.from(data))
}

function trimSeiTrailingZeros(sei: Buffer): Buffer {
  let trimmed = sei
  while (trimmed.length > 0 && trimmed.readUInt8(trimmed.length - 1) === 0) {
    trimmed = trimmed.subarray(0, trimmed.length - 1)
  }
  return trimmed
}

function unescapeRbsp(sei: Buffer): Buffer {
  const bytes: number[] = []
  let zeroCount = 0
  for (let index = 1; index < sei.length; index++) {
    const value = sei.readUInt8(index)
    if (zeroCount >= 2 && value === EMULATION_PREVENTION_BYTE) {
      if (index + 1 >= sei.length || sei.readUInt8(index + 1) > EMULATION_PREVENTION_BYTE) unsafe()
      zeroCount = 0
      continue
    }
    bytes.push(value)
    zeroCount = value === 0 ? zeroCount + 1 : 0
  }
  return Buffer.from(bytes)
}

function readSeiMessage(rbsp: Buffer, start: number): { payload: Buffer; end: number } {
  let at = start
  let type = 0
  while (at < rbsp.length && rbsp.readUInt8(at) === RBSP_ESCAPE_BYTE) {
    type += RBSP_ESCAPE_BYTE
    at++
  }
  if (at >= rbsp.length) unsafe()
  type += rbsp.readUInt8(at++)
  let length = 0
  while (at < rbsp.length && rbsp.readUInt8(at) === RBSP_ESCAPE_BYTE) {
    length += RBSP_ESCAPE_BYTE
    at++
  }
  if (at >= rbsp.length) unsafe()
  length += rbsp.readUInt8(at++)
  if (type !== SEI_MESSAGE_TYPE_USER_DATA_UNREGISTERED || length < X264_SEI_UUID_BYTES ||
      at + length > rbsp.length) unsafe()
  return { payload: rbsp.subarray(at, at + length), end: at + length }
}

function validateSeiMessage(payload: Buffer): void {
  if (payload.subarray(0, X264_SEI_UUID_BYTES).toString('hex') === '2ca2de09b51747dbbb55a4fe7fc2fc4e' &&
      payload.subarray(X264_SEI_UUID_BYTES).toString('latin1').startsWith('x265 (build ')) return
  if (payload.subarray(0, X264_SEI_UUID_BYTES).toString('hex') !== X264_SEI_UUID_HEX ||
      !payload.subarray(X264_SEI_UUID_BYTES).toString('latin1').startsWith(X264_SEI_PREFIX)) unsafe()
}

// WHY: Do not trust ffprobe's generic unregistered-SEI label; inspect actual NALs independently.
// WHY: Only known x264/x265 encoder-identification UUIDs are supported, while captions, HDR, other user data and auxiliary NAL types fail closed.
function parseSeiMessages(state: NalState, sei: Buffer): void {
  const rbsp = unescapeRbsp(sei)
  let at = 0
  while (at < rbsp.length && !(at === rbsp.length - 1 && rbsp.readUInt8(at) === RBSP_TRAILING_BYTE)) {
    const message = readSeiMessage(rbsp, at)
    validateSeiMessage(message.payload)
    state.hashes.push(createHash('sha256').update(message.payload).digest('hex'))
    if (state.hashes.length > MAX_X264_SEI_MESSAGES) unsafe()
    at = message.end
  }
  if (at !== rbsp.length - 1 || rbsp.readUInt8(at) !== RBSP_TRAILING_BYTE) unsafe()
}

function finishNalSei(state: NalState): void {
  if (state.current === undefined) return
  const sei = trimSeiTrailingZeros(Buffer.concat(state.current, state.size))
  if (sei.length <= (state.hevc ? 2 : 1)) unsafe()
  parseSeiMessages(state, state.hevc ? sei.subarray(1) : sei)
  state.current = undefined
  state.size = 0
}

function beginNalUnit(state: NalState, headerByte: number): void {
  state.count++
  const kind = state.hevc ? (headerByte >> 1) & HEVC_MASK : headerByte & NAL_HEADER_MASK
  if (state.count > MAX_NAL_COUNT || !(state.hevc ? allowedHevc(kind) : ALLOWED_NAL_KINDS.has(kind))) unsafe()
  if (kind === (state.hevc ? HEVC_SEI : NAL_SEI)) {
    state.current = [Buffer.from([headerByte])]
    state.size = 1
  }
}

function consumeNalOutput(state: NalState, part: Buffer): void {
  const bytes = Buffer.concat([state.tail, part])
  let from = 0
  let position = bytes.indexOf(NAL_START_CODE, from)
  while (position >= 0 && position + START_CODE_BYTES < bytes.length) {
    appendNalData(state, bytes.subarray(from, position))
    finishNalSei(state)
    beginNalUnit(state, bytes[position + START_CODE_BYTES])
    from = position + START_CODE_BYTES + NAL_HEADER_BYTES
    position = bytes.indexOf(NAL_START_CODE, from)
  }
  const keep = Math.max(from, bytes.length - START_CODE_BYTES)
  appendNalData(state, bytes.subarray(from, keep))
  state.tail = Buffer.from(bytes.subarray(keep))
}

export async function validateSeiNals(options: NalOptions): Promise<string[]> {
  const state: NalState = {
    hevc: options.hevc ?? false,
    tail: Buffer.alloc(0),
    current: undefined,
    size: 0,
    count: 0,
    hashes: [],
  }
  const result = await runProcess({
    program: 'ffmpeg',
    args: [
      '-hide_banner', '-nostdin', '-v', 'error', '-xerror', '-max_alloc', '67108864',
      ...RESTRICTED_MOV_INPUT_ARGS, '-i', 'pipe:0',
      '-map', '0:v:0', '-c:v', 'copy', '-bsf:v', options.hevc ? 'hevc_mp4toannexb' : 'h264_mp4toannexb', '-f', options.hevc ? 'hevc' : 'h264', 'pipe:1',
    ],
    assets: [options.asset],
    signal: options.signal,
    outputLimit: Number(options.asset.size * NAL_OUTPUT_MULTIPLIER + NAL_OUTPUT_SLACK_BYTES),
    consume: part => consumeNalOutput(state, part),
  })
  appendNalData(state, state.tail)
  finishNalSei(state)
  if (state.count === 0 || result.stderr.trim() !== '' || result.hashes[0] !== options.expectedHash) unsafe()
  return state.hashes
}
