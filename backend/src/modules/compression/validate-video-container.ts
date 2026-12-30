import { decodeClock } from './movie-clock.js'
import { assertCompleteMovie } from './movie-completeness.js'
import { maxMovieHeaderBytes, movieBrands as ISOM_BRANDS } from './video-policy.js'
import { Readable } from 'node:stream'
import { open, range, unsafe } from './validate-io.js'
import { inspectMoov, relocateForDecode, type MovieFacts } from './validate-mp4.js'
import type { Asset } from './validate.js'

const BIG_ZERO = 0n
const BIG_ONE = 1n
const BOX_BASE_HEADER_BYTES = 8n
const BOX_EXTENDED_HEADER_BYTES = 16n
const BOX_TYPE_OFFSET = 4
const BOX_TYPE_END = 8
const MAX_TOP_LEVEL_BOXES = 32
const FTYP_MIN_PAYLOAD_BYTES = 8n
const FTYP_MAX_BYTES = 1024n
const FTYP_BRAND_BYTES = 4n
const MAX_MOOV_BYTES = BigInt(maxMovieHeaderBytes)

type BoxHeader = { repair?: boolean; type: string; size: bigint; headerSize: bigint }
type ContainerState = {
  asset: Asset
  signal: AbortSignal
  original: boolean
  view: Asset
  position: bigint
  boxCount: number
  hasFtyp: boolean
  hasMoov: boolean
  hasMdat: boolean
  dataStart: bigint
  dataEnd: bigint
  payloadStart: bigint
  facts: MovieFacts | undefined
}
type ContainerOptions = { asset: Asset; signal: AbortSignal; original?: boolean }

function isRepairableHeader(type: string, size: bigint) { return type === 'moov' && size === BOX_BASE_HEADER_BYTES }

async function readBoxHeader(state: ContainerState, allowRepair = false): Promise<BoxHeader> {
  const { asset, signal, position } = state
  if (position + BOX_BASE_HEADER_BYTES > asset.size) unsafe()
  const header = await range(asset, {
    start: position,
    end: position + BOX_BASE_HEADER_BYTES - BIG_ONE,
    signal,
  })
  let size = BigInt(header.readUInt32BE(0))
  const type = header.toString('latin1', BOX_TYPE_OFFSET, BOX_TYPE_END)
  let headerSize = BOX_BASE_HEADER_BYTES
  if (size === BIG_ONE) {
    if (position + BOX_EXTENDED_HEADER_BYTES > asset.size) unsafe()
    const extended = await range(asset, {
      start: position + BOX_BASE_HEADER_BYTES,
      end: position + BOX_EXTENDED_HEADER_BYTES - BIG_ONE,
      signal,
    })
    size = extended.readBigUInt64BE()
    headerSize = BOX_EXTENDED_HEADER_BYTES
    if (size < BOX_EXTENDED_HEADER_BYTES) unsafe()
  } else if (size < BOX_BASE_HEADER_BYTES) unsafe()
  if (position + size > asset.size) {
    if (allowRepair && isRepairableHeader(type, headerSize)) {
      return { type, size: asset.size - position, headerSize, repair: true }
    }
    throw Object.assign(new Error('Invalid box extent'), { code: 'INVALID_CONTAINER' })
  }
  return { type, size, headerSize }
}

async function isAllowedFtypBrand(state: ContainerState, box: BoxHeader): Promise<boolean> {
  const brandStart = state.position + box.headerSize
  const brand = (
    await range(state.asset, {
      start: brandStart,
      end: brandStart + FTYP_BRAND_BYTES - BIG_ONE,
      signal: state.signal,
    })
  ).toString('ascii')
  if (ISOM_BRANDS.includes(brand)) return true
  return state.original && brand === 'qt  '
}

async function applyFtyp(state: ContainerState, box: BoxHeader): Promise<void> {
  if (
    state.hasFtyp ||
    state.position !== BIG_ZERO ||
    box.size < box.headerSize + FTYP_MIN_PAYLOAD_BYTES ||
    box.size > FTYP_MAX_BYTES
  )
    unsafe()
  if (!(await isAllowedFtypBrand(state, box))) unsafe()
  state.hasFtyp = true
}

function applyMdat(state: ContainerState, box: BoxHeader): void {
  if (
    !state.hasFtyp ||
    (!state.original && !state.hasMoov) ||
    state.hasMdat ||
    box.size <= box.headerSize
  )
    unsafe()
  state.dataStart = state.position
  state.dataEnd = state.position + box.size
  state.payloadStart = state.position + box.headerSize
  state.hasMdat = true
}

function createRelocatedView(options: {
  state: ContainerState
  box: BoxHeader
  boxBytes: Buffer
}): Asset {
  const { state, box, boxBytes } = options
  const { asset, signal } = state
  const before = state.position
  const after = state.position + box.size
  const dataStart = state.dataStart
  const size = asset.size + BigInt(boxBytes.length) - box.size
  return {
    ...asset, size,
    open: (first, last) =>
      new Promise<Readable>((resolve) => {
        if (first !== BIG_ZERO || last !== size - BIG_ONE) unsafe()
        resolve(
          Readable.from(
            (async function* () {
              yield* await open(asset, { start: BIG_ZERO, end: dataStart - BIG_ONE, signal })
              yield boxBytes
              yield* await open(asset, { start: dataStart, end: before - BIG_ONE, signal })
              if (after < asset.size)
                yield* await open(asset, { start: after, end: asset.size - BIG_ONE, signal })
            })(),
          ),
        )
      }),
  }
}

async function applyMoov(state: ContainerState, box: BoxHeader): Promise<void> {
  if (
    !state.hasFtyp ||
    state.hasMoov ||
    (state.hasMdat && !state.original) ||
    box.size <= box.headerSize ||
    box.size - box.headerSize > MAX_MOOV_BYTES
  )
    unsafe()
  const boxBytes = await range(state.asset, {
    start: state.position,
    end: state.position + box.size - BIG_ONE,
    signal: state.signal,
  })
  const relocation = state.hasMdat
    ? { start: state.payloadStart, end: state.dataEnd, delta: box.size }
    : undefined
  state.facts = inspectMoov(boxBytes.subarray(Number(box.headerSize)), relocation)
  if (state.hasMdat) state.view = createRelocatedView({ state, box, boxBytes })
  state.hasMoov = true
}

async function applyBox(state: ContainerState, box: BoxHeader): Promise<void> {
  if (box.type === 'ftyp') {
    await applyFtyp(state, box)
    return
  }
  if (box.type === 'moov') {
    await applyMoov(state, box)
    return
  }
  if (box.type === 'mdat') {
    applyMdat(state, box)
    return
  }
  if (box.type !== 'free' && box.type !== 'skip' && box.type !== 'wide') unsafe()
}

// WHY: Require a fast-start output; relocate a bounded source moov header in a read-only view instead of buffering the video.
// WHY: Validate the complete outer box layout including trailing bytes before ffprobe parses the interior.
export async function inspectContainer(
  options: ContainerOptions,
): Promise<{ facts: MovieFacts; view: Asset }> {
  const state = newContainer(options)
  while (state.position < state.asset.size) {
    state.boxCount++
    if (state.boxCount > MAX_TOP_LEVEL_BOXES) unsafe()
    const box = await readBoxHeader(state)
    await applyBox(state, box)
    state.position += box.size
  }
  if (!state.hasFtyp || !state.hasMoov || !state.hasMdat || state.facts === undefined) unsafe()
  return { facts: state.facts, view: state.view }
}

function newContainer(options: ContainerOptions): ContainerState {
  return {
    asset: options.asset,
    signal: options.signal,
    original: options.original ?? false,
    view: options.asset,
    position: BIG_ZERO,
    boxCount: 0,
    hasFtyp: false,
    hasMoov: false,
    hasMdat: false,
    dataStart: BIG_ZERO,
    dataEnd: BIG_ZERO,
    payloadStart: BIG_ZERO,
    facts: undefined,
  }
}

// WHY: Fragmented movies already put moov first. Other demuxers get the original bytes unchanged.
export async function decodeView(asset: Asset, options: AbortSignal | { signal: AbortSignal; onRemux?: (bytes: number) => void }): Promise<Asset> {
  const { signal, onRemux } = 'signal' in options ? options : { signal: options, onRemux: undefined }
  if (asset.size < BOX_BASE_HEADER_BYTES) return asset
  const prefix = await range(asset, { start: BIG_ZERO, end: BOX_BASE_HEADER_BYTES - BIG_ONE, signal })
  if (!['ftyp', 'wide', 'free', 'mdat'].includes(prefix.toString('latin1', BOX_TYPE_OFFSET))) return asset
  const state = newContainer({ asset, signal, original: true })
  return await sourceView(state, onRemux)
}

async function sourceView(state: ContainerState, onRemux?: (bytes: number) => void): Promise<Asset> {
  const { asset } = state
  let simpleLayout = true
  while (state.position < asset.size && ++state.boxCount <= MAX_TOP_LEVEL_BOXES) {
    const box = await readBoxHeader(state, simpleLayout && state.hasMdat)
    if (box.repair) return await recoverMovie(state, { box, onRemux })
    if (box.type === 'moov') return state.hasMdat ? await relocateSource(state, box) : asset
    simpleLayout &&= containerPrefix(state, box)
    if (box.type === 'mdat' && !state.hasMdat) {
      state.dataEnd = state.position + box.size
      state.hasMdat = true
      state.dataStart = state.position
      state.payloadStart = state.position + box.headerSize
    }
    state.position += box.size
  }
  return asset
}

function containerPrefix(state: ContainerState, box: BoxHeader) {
  if (state.position === BIG_ZERO) return box.type === 'ftyp'
  if (box.type === 'mdat') return !state.hasMdat
  return box.type === 'free' || box.type === 'skip' || box.type === 'wide'
}

// WHY: Infer the last box length from EOF only after a simple mdat. Prove every
// WHY: sample before remuxing the decode stream; never change the source or candidate.
async function recoverMovie(state: ContainerState, { box, onRemux }: { box: BoxHeader; onRemux?: (bytes: number) => void }): Promise<Asset> {
  try {
    if (box.size <= box.headerSize || box.size > MAX_MOOV_BYTES) unsafe()
    const view = await relocateSource(state, box)
    onRemux?.(0)
    return onRemux ? reportFirstPass(view, bytes => onRemux(Math.min(bytes, Number(state.asset.size)))) : view
  } catch (cause) {
    state.signal.throwIfAborted()
    throw Object.assign(new Error('Incomplete movie', { cause }), { code: 'INVALID_CONTAINER' })
  }
}

async function relocateSource(state: ContainerState, box: BoxHeader): Promise<Asset> {
  const { asset, position, signal } = state
  let boxBytes = await range(asset, { start: position, end: position + box.size - BIG_ONE, signal })
  let payload = boxBytes.subarray(Number(box.headerSize))
  if (box.repair) {
    const adjusted = decodeClock(payload)
    if (adjusted !== payload) {
      boxBytes = Buffer.concat([boxBytes.subarray(0, Number(box.headerSize)), adjusted])
      payload = boxBytes.subarray(Number(box.headerSize))
    }
    assertCompleteMovie(payload, { start: state.payloadStart, end: state.dataEnd })
    boxBytes.writeUInt32BE(boxBytes.length)
  }
  relocateForDecode(payload, { start: state.payloadStart, end: position, delta: BigInt(boxBytes.length) })
  return createRelocatedView({ state, box, boxBytes })
}

// WHY: The probe consumes the entire remuxed stream. Encoding reopens the same view.
function reportFirstPass(view: Asset, report: (bytes: number) => void): Asset {
  let first = true
  return { ...view, async open(start, end) {
    if (!first) return await view.open(start, end)
    first = false
    const stream = await view.open(start, end)
    return Readable.from((async function* () {
      let total = 0
      for await (const chunk of stream) {
        if (!Buffer.isBuffer(chunk)) unsafe()
        total += chunk.byteLength
        report(total)
        yield chunk
      }
    })())
  } }
}
