// DESIGN: Pure, bounded, synchronous descriptor + event policy shared by
// DESIGN: animation (in-memory canvases) and video (native observation packets).
// DESIGN: Nothing here decodes, renders or talks to a provider.

export const FACE_DESCRIPTOR_VERSION = 1
export const FACE_GRID_COLUMNS = 12
export const FACE_GRID_ROWS = 8
export const FACE_TILE_COUNT = FACE_GRID_COLUMNS * FACE_GRID_ROWS
const FACE_LUMA_WIDTH = 96
const FACE_LUMA_HEIGHT = 54
export const FACE_LUMA_MAX_EDGE = FACE_LUMA_WIDTH
export const FACE_LUMA_MAX_PIXELS = FACE_LUMA_WIDTH * FACE_LUMA_HEIGHT
export const FACE_LUMA_HISTOGRAM_BINS = 32
export const FACE_CHROMA_HISTOGRAM_BINS = 16
export const FACE_MAX_EVENTS = 64
export const FACE_MAX_SEGMENTS = 8
export const FACE_MAX_RETAINED = 12
export const FACE_THRESHOLD_HYSTERESIS = 0.65
export const FACE_MIN_USABLE_COVERAGE = 0.01
const FACE_RUN_STATE_LIMIT = 16
const FACE_DEFAULT_MAX_ADJACENCY_GAP_MS = 1000
const FACE_QUALITY_UPGRADE_MARGIN = 0.02
const FACE_EVENT_ROUNDING = 1_000_000
const FACE_OBSERVATION_PIXEL_LIMIT = 64_000_000
const FACE_TILE_ALPHA_VISIBLE = 1
const FACE_LOCAL_DECISIVE_STRENGTH = 64
const FACE_LOCAL_CLUSTER_SCALE = 6
// WHY: A moving small object or edge jitter affects only a narrow ROI; keep it from
// WHY: churning content states unless it settles into a persistent local foreground.
const FACE_NARROW_LOCAL_TILE_FRACTION = 0.125
const FACE_NARROW_BASE_RETURN_MAD = 1
const FACE_LOCAL_MERGE_MAX_GROWTH = 4
const FACE_CHROMA_BINS_PER_AXIS = 4
const FACE_CHROMA_BIN_WIDTH = 64
const FACE_MAX_BOX_SAMPLES = 4
const FACE_LUMA_RED = 0.2126
const FACE_LUMA_GREEN = 0.7152
const FACE_LUMA_BLUE = 0.0722
const FACE_CB_RED = -0.168736
const FACE_CB_GREEN = -0.331264
const FACE_CB_BLUE = 0.5
const FACE_CR_RED = 0.5
const FACE_CR_GREEN = -0.418688
const FACE_CR_BLUE = -0.081312
const FACE_NEUTRAL_CHROMA = 128
const FACE_BYTE_MAX = 255
const FACE_RGBA_CHANNELS = 4
const FACE_ALPHA_OFFSET = 3
const FACE_LUMA_LEVELS = 256
const FACE_LUMA_BIN_SHIFT = 3
const FACE_TEXTURE_SCALE = 32
const FACE_QUALITY_EXPOSURE_WEIGHT = 0.35
const FACE_QUALITY_TEXTURE_WEIGHT = 0.45
const FACE_QUALITY_COVERAGE_WEIGHT = 0.2
const FACE_HISTOGRAM_LUMA_WEIGHT = 0.6
const FACE_HISTOGRAM_CHROMA_WEIGHT = 0.4
const FACE_PRESENCE_TOLERANCE = 0.05
const FACE_STRENGTH_LUMA_SCALE = 48
const FACE_STRENGTH_CUT_SCALE = 60
const FACE_LOCAL_IMPORTANCE_BASE = 0.35
const FACE_LOCAL_IMPORTANCE_GAIN = 0.5
const FACE_REAPPEARANCE_IMPORTANCE_BASE = 0.45
const FACE_REAPPEARANCE_IMPORTANCE_GAIN = 0.5
const FACE_OPENING_IMPORTANCE = 0.7
const FACE_LIGHT_IMPORTANCE_BASE = 0.45
const FACE_LIGHT_IMPORTANCE_GAIN = 0.15
const FACE_CUMULATIVE_IMPORTANCE_BASE = 0.55
const FACE_CUMULATIVE_IMPORTANCE_GAIN = 0.2
const FACE_QUALITY_UPGRADE_IMPORTANCE_BASE = 0.25
const FACE_QUALITY_UPGRADE_IMPORTANCE_GAIN = 0.2
const FACE_RETENTION_ABA_BONUS = 0.25
const FACE_RETENTION_CUT_BONUS = 0.2
const FACE_RETENTION_QUALITY_WEIGHT = 0.05
const FACE_SEGMENT_SPLIT_THRESHOLD = 13
const FACE_SEGMENT_CANDIDATE_START = 7
const FACE_SEGMENT_CANDIDATE_END = 11
const FACE_DISTANCE_HISTOGRAM_WEIGHT = 0.75
const FACE_DISTANCE_TILE_SCALE = 64
const FACE_SIMILARITY_TILE_PREFILTER = 24
const FACE_UNCERTAIN_IMPORTANCE = 0.5
const FACE_LOCAL_ENTRY_KIND: FaceEventKind = 'local-entry'
const FACE_LOCAL_EXIT_KIND: FaceEventKind = 'local-exit'
const FACE_LOCAL_CHANGE_KIND: FaceEventKind = 'local-change'
const FACE_QUALITY_UPGRADE_KIND: FaceEventKind = 'quality-upgrade'
const FACE_SCENE_CUT_KIND: FaceEventKind = 'scene-cut'
const FACE_REAPPEARANCE_KIND: FaceEventKind = 'reappearance'
const FACE_LOCAL_KINDS: ReadonlySet<FaceEventKind> = new Set([
  FACE_LOCAL_ENTRY_KIND,
  FACE_LOCAL_EXIT_KIND,
  FACE_LOCAL_CHANGE_KIND,
])
function isLocalEventKind(kind: FaceEventKind): boolean {
  return FACE_LOCAL_KINDS.has(kind)
}

export type FaceEventThresholds = Readonly<{
  sceneCutCompensatedMad: number
  sceneCutChangedTileFraction: number
  sceneCutHistogramDistance: number
  localTileDifference: number
  localStrongTileDifference: number
  localTileTexture: number
  localMinimumAdjacentTiles: number
  localPersistenceObservations: number
  cumulativeGlobalMad: number
  cumulativeLocalClusterDifference: number
  cumulativeLocalPersistenceObservations: number
  sustainedLightShift: number
  sustainedLightDurationMs: number
  sustainedLightMaxCompensatedMad: number
  hysteresisRatio: number
}>

// DESIGN: Initial calibration hypotheses from PLAN.md section 2B (0-255 luma).
export const FACE_EVENT_THRESHOLDS: FaceEventThresholds = Object.freeze({
  sceneCutCompensatedMad: 30,
  sceneCutChangedTileFraction: 0.55,
  sceneCutHistogramDistance: 0.2,
  localTileDifference: 18,
  localStrongTileDifference: 32,
  localTileTexture: 4,
  localMinimumAdjacentTiles: 2,
  localPersistenceObservations: 2,
  cumulativeGlobalMad: 12,
  cumulativeLocalClusterDifference: 20,
  cumulativeLocalPersistenceObservations: 2,
  sustainedLightShift: 24,
  sustainedLightDurationMs: 200,
  sustainedLightMaxCompensatedMad: 8,
  hysteresisRatio: FACE_THRESHOLD_HYSTERESIS,
})

export type FaceDescriptor = Readonly<{
  version: typeof FACE_DESCRIPTOR_VERSION
  sourceWidth: number
  sourceHeight: number
  aspectRatio: number
  lumaWidth: number
  lumaHeight: number
  // WHY: Alpha-weighted visible luma, 0-255. Fully transparent samples are 0.
  luma: Uint8Array
  // WHY: Alpha at the luma grid, 0-255.
  alpha: Uint8Array
  // WHY: Coarse Cb/Cr per 12x8 tile, interleaved, 0-255 (128 neutral).
  chroma: Uint8Array
  tileLuma: Uint8Array
  tileAlpha: Uint8Array
  tileTexture: Uint8Array
  lumaHistogram: Uint32Array
  chromaHistogram: Uint32Array
  alphaCoverage: number
  meanLuma: number
  medianLuma: number
  // WHY: Mean adjacent luma gradient, 0-255.
  texture: number
  // WHY: Deterministic 0-1 capture quality (exposure, texture, visible coverage).
  quality: number
  visible: boolean
}>

export type FaceDescriptorSource =
  | { rgba: Uint8Array; width: number; height: number }
  | { data: Uint8Array; width: number; height: number }

export type FaceDescriptorDifference = Readonly<{
  meanAbsoluteDifference: number
  compensatedMeanAbsoluteDifference: number
  changedTileFraction: number
  tileDifferences: Uint8Array
  maxTileDifference: number
  alphaDifference: number
  chromaDifference: number
  histogramDistance: number
  lumaHistogramDistance: number
  chromaHistogramDistance: number
  meanLumaShift: number
  medianLumaShift: number
}>

export type FaceLocalDirection = 'entry' | 'exit' | 'change'

export type FaceLocalChangeAnalysis = Readonly<{
  mode: 'entry' | 'release'
  tileDifferenceThreshold: number
  strongTileDifferenceThreshold: number
  changedTiles: readonly number[]
  strongTiles: readonly number[]
  changedTileCount: number
  strongTileCount: number
  largestCluster: number
  largestClusterTiles: readonly number[]
  maxTileDifference: number
  maxTexture: number
  direction: FaceLocalDirection
  evidence: boolean
  decisive: boolean
  strength: number
}>

export type FaceEventKind =
  | 'opening'
  | 'quality-upgrade'
  | 'scene-cut'
  | 'local-entry'
  | 'local-exit'
  | 'local-change'
  | 'cumulative-change'
  | 'sustained-light'
  | 'reappearance'
  | 'uncertain-change'

export type FaceGapReason = 'explicit' | 'region-change' | 'reordered' | 'time-gap'

export type FaceEventRecord = Readonly<{
  id: number
  kind: FaceEventKind
  segmentId: number
  stateId: number
  previousStateId: number | null
  matchedStateId: number | null
  interveningStateId: number | null
  matchedEventId: number | null
  interveningEventId: number | null
  startTimestampMs: number
  endTimestampMs: number
  startOrdinal: number
  endOrdinal: number
  observationCount: number
  runId: number
  regionId: string | number | null
  aba: boolean
  uncertain: boolean
  cut: boolean
  decisive: boolean
  evolving: boolean
  gapBefore: boolean
  strength: number
  importance: number
  quality: number
  descriptor: FaceDescriptor
}>

export type FaceCurrentState = Readonly<{
  stateId: number
  descriptor: FaceDescriptor
  quality: number
  firstTimestampMs: number
  firstOrdinal: number
  lastTimestampMs: number
  lastOrdinal: number
  eventId: number | null
  eventKind: FaceEventKind
  distinctContent: boolean
  runId: number
}>

export type FaceSegmentSummary = Readonly<{
  id: number
  startTimestampMs: number
  endTimestampMs: number
  startOrdinal: number
  endOrdinal: number
  eventCount: number
  usefulEventCount: number
  bestEventId: number | null
  importance: number
  cutCount: number
  abaCount: number
}>

export type FaceEventMetadata = Readonly<{
  observationCount: number
  eventCount: number
  eventCapacity: number
  droppedEventCount: number
  usefulEventCount: number
  segmentCount: number
  segmentCapacity: number
  gapCount: number
  abaEventCount: number
  cutEventCount: number
  currentStateId: number | null
  singleSegment: boolean
}>

export type FaceRetainedReference = Readonly<{
  occurrenceId: number
  descriptor: FaceDescriptor
  quality: number
  timestampMs: number
  ordinal: number
}>

export type FaceRetainedReferenceResolver = (
  occurrenceId: number,
) => FaceRetainedReference | null | undefined

export type FaceObservation = Readonly<{
  descriptor: FaceDescriptor
  timestampMs: number
  ordinal: number
  regionId?: string | number | null
  gap?: boolean
  durationMs?: number
  resolveRetainedReference?: FaceRetainedReferenceResolver
}>

export type FaceObservationAction = 'skip' | 'promote' | 'merge' | 'pending'

export type FaceEventProposal = Readonly<{
  id: string
  descriptor: FaceDescriptor
  timestampMs: number
  ordinal: number
  importance: number
  quality: number
  segmentId: number
  eventId: number | null
  eventKind: FaceEventKind | null
  stateId: number | null
  previousStateId: number | null
  aba: boolean
  matchedEventId: number | null
  matchedStateId: number | null
  matchedTimestampMs: number | null
  matchedOrdinal: number | null
  interveningEventId: number | null
  interveningStateId: number | null
  replacesEventId: number | null
}>

export type FaceObservationDecision = Readonly<{
  action: FaceObservationAction
  promote: boolean
  reason: string
  eventId: number | null
  event: FaceEventRecord | null
  proposal: FaceEventProposal | null
  segmentId: number
  importance: number
  aba: boolean
  gap: boolean
  gapReason: FaceGapReason | null
  pending: 'local' | 'light' | 'cumulative-local' | null
  timestampMs: number
  ordinal: number
}>

export type FaceEventDetectorOptions = Readonly<{
  maxEvents?: number
  maxSegments?: number
  thresholds?: Partial<FaceEventThresholds>
  maxAdjacencyGapMs?: number
  singleSegment?: boolean
}>

const FACE_EVENT_KIND_BOUNDARY_PRIORITY: Readonly<Record<FaceEventKind, number>> = Object.freeze({
  'opening': 0,
  'quality-upgrade': 0,
  'scene-cut': 4,
  'local-entry': 3,
  'local-exit': 3,
  'local-change': 3,
  'reappearance': 3,
  'cumulative-change': 2,
  'sustained-light': 1,
  'uncertain-change': 1,
})

const FACE_CONTENT_DISTINCT_KINDS = new Set<FaceEventKind>([
  'opening',
  FACE_SCENE_CUT_KIND,
  FACE_LOCAL_ENTRY_KIND,
  FACE_LOCAL_EXIT_KIND,
  FACE_LOCAL_CHANGE_KIND,
  'cumulative-change',
  FACE_REAPPEARANCE_KIND,
])

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
}

function clampByte(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(FACE_BYTE_MAX, Math.round(value)))
}

function roundMetric(value: number): number {
  return Math.round(value * FACE_EVENT_ROUNDING) / FACE_EVENT_ROUNDING
}

export function releaseFaceEventThreshold(
  entry: number,
  ratio: number = FACE_THRESHOLD_HYSTERESIS,
): number {
  return entry * ratio
}

function isValidCapacity(value: number, maximum: number): boolean {
  return Number.isSafeInteger(value) && value >= 1 && value <= maximum
}

function resolveDetectorOptions(options: FaceEventDetectorOptions): {
  maxEvents: number
  maxSegments: number
  maxAdjacencyGapMs: number
  thresholds: FaceEventThresholds
  singleSegment: boolean
} {
  const maxEvents = options.maxEvents ?? FACE_MAX_EVENTS
  const requestedMaxSegments = options.maxSegments ?? FACE_MAX_SEGMENTS
  const maxAdjacencyGapMs = options.maxAdjacencyGapMs ?? FACE_DEFAULT_MAX_ADJACENCY_GAP_MS
  const singleSegment = options.singleSegment === true
  if (!isValidCapacity(maxEvents, FACE_MAX_EVENTS)) {
    throw new RangeError(`Face event capacity must be between 1 and ${FACE_MAX_EVENTS}`)
  }
  if (!isValidCapacity(requestedMaxSegments, FACE_MAX_SEGMENTS)) {
    throw new RangeError(`Face segment capacity must be between 1 and ${FACE_MAX_SEGMENTS}`)
  }
  if (Number.isNaN(maxAdjacencyGapMs) || maxAdjacencyGapMs <= 0) {
    throw new RangeError('Face adjacency gap must be positive')
  }
  return {
    maxEvents,
    maxSegments: singleSegment ? 1 : requestedMaxSegments,
    maxAdjacencyGapMs,
    thresholds: resolveThresholds(options.thresholds),
    singleSegment,
  }
}

function resolveThresholds(overrides?: Partial<FaceEventThresholds>): FaceEventThresholds {
  if (!overrides) return FACE_EVENT_THRESHOLDS
  const merged = { ...FACE_EVENT_THRESHOLDS, ...overrides }
  for (const [key, value] of Object.entries(merged)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new RangeError(`Invalid face event threshold: ${key}`)
    }
  }
  if (merged.hysteresisRatio <= 0 || merged.hysteresisRatio > 1) {
    throw new RangeError('Face event hysteresis ratio must be in (0, 1]')
  }
  return Object.freeze(merged)
}

function readFaceSource(source: FaceDescriptorSource): {
  pixels: Uint8Array
  width: number
  height: number
} {
  const pixels = 'rgba' in source ? source.rgba : source.data
  if (!(pixels instanceof Uint8Array)) {
    throw new TypeError('Face descriptor requires RGBA pixels')
  }
  const { width, height } = source
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError('Face descriptor requires positive integer dimensions')
  }
  if (width * height > FACE_OBSERVATION_PIXEL_LIMIT) {
    throw new RangeError('Face descriptor input exceeds the pixel limit')
  }
  if (pixels.length !== width * height * FACE_RGBA_CHANNELS) {
    throw new RangeError('Face descriptor RGBA length does not match dimensions')
  }
  return { pixels, width, height }
}

function faceLumaDimensions({ width, height }: { width: number; height: number }): {
  width: number
  height: number
} {
  const scale = Math.min(
    1,
    Math.sqrt(FACE_LUMA_MAX_PIXELS / (width * height)),
    FACE_LUMA_MAX_EDGE / Math.max(width, height),
  )
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  }
}

type FaceGrid = {
  luma: Uint8Array
  alpha: Uint8Array
  cb: Uint8Array
  cr: Uint8Array
  width: number
  height: number
}

type FaceSampleState = {
  pixels: Uint8Array
  offset: number
  samples: number
  alpha: number
  luma: number
  cb: number
  cr: number
}

type FaceCellSampling = {
  pixels: Uint8Array
  sourceWidth: number
  top: number
  bottom: number
  left: number
  right: number
  stepX: number
  stepY: number
  result: FaceSampleState
}

type FaceGridCellWriter = {
  luma: Uint8Array
  alpha: Uint8Array
  cb: Uint8Array
  cr: Uint8Array
  index: number
  sample: FaceSampleState
}

function createFaceGrid(dimensions: { width: number; height: number }): FaceGrid {
  const size = dimensions.width * dimensions.height
  return {
    luma: new Uint8Array(size),
    alpha: new Uint8Array(size),
    cb: new Uint8Array(size),
    cr: new Uint8Array(size),
    width: dimensions.width,
    height: dimensions.height,
  }
}

function createFaceSampleState(): FaceSampleState {
  return { pixels: new Uint8Array(0), offset: 0, samples: 0, alpha: 0, luma: 0, cb: 0, cr: 0 }
}

function createFaceCellSampling(
  source: { pixels: Uint8Array; width: number },
  result: FaceSampleState,
): FaceCellSampling {
  return {
    pixels: source.pixels,
    sourceWidth: source.width,
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    stepX: 1,
    stepY: 1,
    result,
  }
}

function createFaceGridWriter(grid: FaceGrid, sample: FaceSampleState): FaceGridCellWriter {
  return {
    luma: grid.luma,
    alpha: grid.alpha,
    cb: grid.cb,
    cr: grid.cr,
    index: 0,
    sample,
  }
}

function resetFaceSample(state: FaceSampleState): void {
  state.samples = 0
  state.alpha = 0
  state.luma = 0
  state.cb = 0
  state.cr = 0
}

function accumulateFaceSample(state: FaceSampleState): void {
  const { pixels, offset } = state
  const sampleAlpha = pixels[offset + FACE_ALPHA_OFFSET]
  state.samples += 1
  if (sampleAlpha === 0) return
  const red = pixels[offset]
  const green = pixels[offset + 1]
  const blue = pixels[offset + 2]
  state.alpha += sampleAlpha
  state.luma +=
    (FACE_LUMA_RED * red + FACE_LUMA_GREEN * green + FACE_LUMA_BLUE * blue) * sampleAlpha
  state.cb +=
    (FACE_NEUTRAL_CHROMA + FACE_CB_RED * red + FACE_CB_GREEN * green + FACE_CB_BLUE * blue) *
    sampleAlpha
  state.cr +=
    (FACE_NEUTRAL_CHROMA + FACE_CR_RED * red + FACE_CR_GREEN * green + FACE_CR_BLUE * blue) *
    sampleAlpha
}

function sampleFaceCell(options: FaceCellSampling): void {
  const { pixels, sourceWidth, top, bottom, left, right, stepX, stepY, result } = options
  result.pixels = pixels
  resetFaceSample(result)
  for (let row = top; row < bottom; row += stepY) {
    const rowOffset = row * sourceWidth
    for (let column = left; column < right; column += stepX) {
      result.offset = (rowOffset + column) * FACE_RGBA_CHANNELS
      accumulateFaceSample(result)
    }
  }
}

function writeFaceGridCell(writer: FaceGridCellWriter): void {
  const { sample } = writer
  if (sample.alpha === 0) {
    writer.luma[writer.index] = 0
    writer.alpha[writer.index] = 0
    writer.cb[writer.index] = FACE_NEUTRAL_CHROMA
    writer.cr[writer.index] = FACE_NEUTRAL_CHROMA
    return
  }
  writer.luma[writer.index] = clampByte(sample.luma / sample.alpha)
  writer.alpha[writer.index] = clampByte(sample.alpha / Math.max(1, sample.samples))
  writer.cb[writer.index] = clampByte(sample.cb / sample.alpha)
  writer.cr[writer.index] = clampByte(sample.cr / sample.alpha)
}

function extractFaceGrid(
  source: { pixels: Uint8Array; width: number; height: number },
  dimensions: { width: number; height: number },
): FaceGrid {
  const grid = createFaceGrid(dimensions)
  const sample = createFaceSampleState()
  const cell = createFaceCellSampling(source, sample)
  const writer = createFaceGridWriter(grid, sample)
  for (let row = 0; row < dimensions.height; row++) {
    const top = Math.floor((row * source.height) / dimensions.height)
    const bottom = Math.max(top + 1, Math.floor(((row + 1) * source.height) / dimensions.height))
    cell.top = top
    cell.bottom = bottom
    cell.stepY = Math.max(1, Math.ceil((bottom - top) / FACE_MAX_BOX_SAMPLES))
    for (let column = 0; column < dimensions.width; column++) {
      const left = Math.floor((column * source.width) / dimensions.width)
      const right = Math.max(left + 1, Math.floor(((column + 1) * source.width) / dimensions.width))
      cell.left = left
      cell.right = right
      cell.stepX = Math.max(1, Math.ceil((right - left) / FACE_MAX_BOX_SAMPLES))
      sampleFaceCell(cell)
      writer.index = row * dimensions.width + column
      writeFaceGridCell(writer)
    }
  }
  return grid
}

type FaceTiles = {
  tileLuma: Uint8Array
  tileAlpha: Uint8Array
  tileTexture: Uint8Array
  chroma: Uint8Array
}

type TileTextureContext = {
  grid: FaceGrid
  tile: number
  first: number
  second: number
  sum: number
  weight: number
}

function accumulateTexturePair(context: TileTextureContext): void {
  const alpha = Math.min(
    context.grid.alpha[context.first],
    context.grid.alpha[context.second],
  )
  const weight = alpha / FACE_BYTE_MAX
  if (weight <= 0) return
  const difference = Math.abs(context.grid.luma[context.first] - context.grid.luma[context.second])
  context.sum += difference * weight
  context.weight += weight
}

function measureTileTexture(context: TileTextureContext): number {
  const { grid, tile } = context
  const tileColumn = tile % FACE_GRID_COLUMNS
  const tileRow = Math.floor(tile / FACE_GRID_COLUMNS)
  const left = Math.ceil((tileColumn * grid.width) / FACE_GRID_COLUMNS)
  const right = Math.ceil(((tileColumn + 1) * grid.width) / FACE_GRID_COLUMNS)
  const top = Math.ceil((tileRow * grid.height) / FACE_GRID_ROWS)
  const bottom = Math.ceil(((tileRow + 1) * grid.height) / FACE_GRID_ROWS)
  for (let row = top; row < bottom; row++) {
    for (let column = left; column < right; column++) {
      const index = row * grid.width + column
      if (column + 1 < right) {
        context.first = index
        context.second = index + 1
        accumulateTexturePair(context)
      }
      if (row + 1 < bottom) {
        context.first = index
        context.second = index + grid.width
        accumulateTexturePair(context)
      }
    }
  }
  return context.weight > 0 ? Math.round(context.sum / context.weight) : 0
}

// WHY: Only internal tile gradients measure texture; a hard object boundary
// WHY: between tiles is shape, not texture.
function measureTileTextures(grid: FaceGrid): Uint8Array {
  const texture = new Uint8Array(FACE_TILE_COUNT)
  const context: TileTextureContext = { grid, tile: 0, first: 0, second: 0, sum: 0, weight: 0 }
  for (let tile = 0; tile < FACE_TILE_COUNT; tile++) {
    context.tile = tile
    context.sum = 0
    context.weight = 0
    texture[tile] = measureTileTexture(context)
  }
  return texture
}

type TileAccumulators = {
  counts: Uint32Array
  alphaSums: Float64Array
  lumaSums: Float64Array
  cbSums: Float64Array
  crSums: Float64Array
}

function createTileAccumulators(): TileAccumulators {
  return {
    counts: new Uint32Array(FACE_TILE_COUNT),
    alphaSums: new Float64Array(FACE_TILE_COUNT),
    lumaSums: new Float64Array(FACE_TILE_COUNT),
    cbSums: new Float64Array(FACE_TILE_COUNT),
    crSums: new Float64Array(FACE_TILE_COUNT),
  }
}

function accumulateTileStatistics(grid: FaceGrid): TileAccumulators {
  const accumulators = createTileAccumulators()
  const { counts, alphaSums, lumaSums, cbSums, crSums } = accumulators
  const tileColumns = new Uint8Array(grid.width)
  for (let column = 0; column < grid.width; column++) {
    tileColumns[column] = Math.min(
      FACE_GRID_COLUMNS - 1,
      Math.floor((column * FACE_GRID_COLUMNS) / grid.width),
    )
  }
  for (let row = 0; row < grid.height; row++) {
    const tileRowBase =
      Math.min(FACE_GRID_ROWS - 1, Math.floor((row * FACE_GRID_ROWS) / grid.height)) *
      FACE_GRID_COLUMNS
    const rowOffset = row * grid.width
    for (let column = 0; column < grid.width; column++) {
      const index = rowOffset + column
      const tile = tileRowBase + (tileColumns[column] ?? 0)
      const alphaValue = grid.alpha[index] ?? 0
      counts[tile] += 1
      alphaSums[tile] += alphaValue
      if (alphaValue === 0) continue
      lumaSums[tile] += (grid.luma[index] ?? 0) * alphaValue
      cbSums[tile] += (grid.cb[index] ?? 0) * alphaValue
      crSums[tile] += (grid.cr[index] ?? 0) * alphaValue
    }
  }
  return accumulators
}

function aggregateFaceTiles(grid: FaceGrid): FaceTiles {
  const accumulators = accumulateTileStatistics(grid)
  const tileLuma = new Uint8Array(FACE_TILE_COUNT)
  const tileAlpha = new Uint8Array(FACE_TILE_COUNT)
  const chroma = new Uint8Array(FACE_TILE_COUNT * 2)
  for (let tile = 0; tile < FACE_TILE_COUNT; tile++) {
    const alphaSum = accumulators.alphaSums[tile] ?? 0
    const count = Math.max(1, accumulators.counts[tile] ?? 1)
    tileAlpha[tile] = Math.round(alphaSum / count)
    if (alphaSum === 0) {
      tileLuma[tile] = 0
      chroma[tile * 2] = FACE_NEUTRAL_CHROMA
      chroma[tile * 2 + 1] = FACE_NEUTRAL_CHROMA
      continue
    }
    tileLuma[tile] = clampByte((accumulators.lumaSums[tile] ?? 0) / alphaSum)
    chroma[tile * 2] = clampByte((accumulators.cbSums[tile] ?? 0) / alphaSum)
    chroma[tile * 2 + 1] = clampByte((accumulators.crSums[tile] ?? 0) / alphaSum)
  }
  return { tileLuma, tileAlpha, tileTexture: measureTileTextures(grid), chroma }
}

type FaceHistograms = {
  lumaHistogram: Uint32Array
  chromaHistogram: Uint32Array
  totalAlpha: number
  meanLuma: number
  medianLuma: number
}

type HistogramState = {
  grid: FaceGrid
  luma256: Uint32Array
  lumaHistogram: Uint32Array
  chromaHistogram: Uint32Array
  totalAlpha: number
  totalLuma: number
  index: number
}

function createHistogramState(grid: FaceGrid): HistogramState {
  return {
    grid,
    luma256: new Uint32Array(FACE_LUMA_LEVELS),
    lumaHistogram: new Uint32Array(FACE_LUMA_HISTOGRAM_BINS),
    chromaHistogram: new Uint32Array(FACE_CHROMA_HISTOGRAM_BINS),
    totalAlpha: 0,
    totalLuma: 0,
    index: 0,
  }
}

function recordHistogramSample(state: HistogramState): void {
  const grid = state.grid
  const alphaValue = grid.alpha[state.index]
  if (alphaValue === 0) return
  const lumaValue = grid.luma[state.index]
  state.totalAlpha += alphaValue
  state.totalLuma += lumaValue * alphaValue
  state.luma256[lumaValue] += alphaValue
  const lumaBin = Math.min(FACE_LUMA_HISTOGRAM_BINS - 1, lumaValue >> FACE_LUMA_BIN_SHIFT)
  state.lumaHistogram[lumaBin] += alphaValue
  const cbValue = grid.cb[state.index]
  const crValue = grid.cr[state.index]
  const cbBin = Math.max(
    0,
    Math.min(FACE_CHROMA_BINS_PER_AXIS - 1, Math.floor(cbValue / FACE_CHROMA_BIN_WIDTH)),
  )
  const crBin = Math.max(
    0,
    Math.min(FACE_CHROMA_BINS_PER_AXIS - 1, Math.floor(crValue / FACE_CHROMA_BIN_WIDTH)),
  )
  const chromaBin = crBin * FACE_CHROMA_BINS_PER_AXIS + cbBin
  state.chromaHistogram[chromaBin] += alphaValue
}

function buildFaceHistograms(grid: FaceGrid): FaceHistograms {
  const state = createHistogramState(grid)
  for (let index = 0; index < grid.luma.length; index++) {
    state.index = index
    recordHistogramSample(state)
  }
  if (state.totalAlpha === 0) {
    return {
      lumaHistogram: state.lumaHistogram,
      chromaHistogram: state.chromaHistogram,
      totalAlpha: 0,
      meanLuma: 0,
      medianLuma: 0,
    }
  }
  return {
    lumaHistogram: state.lumaHistogram,
    chromaHistogram: state.chromaHistogram,
    totalAlpha: state.totalAlpha,
    meanLuma: roundMetric(state.totalLuma / state.totalAlpha),
    medianLuma: findMedianLuma({ luma256: state.luma256, totalAlpha: state.totalAlpha }),
  }
}

function findMedianLuma({
  luma256,
  totalAlpha,
}: {
  luma256: Uint32Array
  totalAlpha: number
}): number {
  let cumulative = 0
  for (let bin = 0; bin < luma256.length; bin++) {
    cumulative += luma256[bin] ?? 0
    if (cumulative * 2 >= totalAlpha) return bin
  }
  return 0
}

function averageTileTexture(tileTexture: Uint8Array, tileAlpha: Uint8Array): number {
  let sum = 0
  let weight = 0
  for (let tile = 0; tile < FACE_TILE_COUNT; tile++) {
    const alpha = tileAlpha[tile] ?? 0
    if (alpha === 0) continue
    sum += (tileTexture[tile] ?? 0) * alpha
    weight += alpha
  }
  return weight > 0 ? roundMetric(sum / weight) : 0
}

function descriptorQuality({
  meanLuma,
  texture,
  alphaCoverage,
}: {
  meanLuma: number
  texture: number
  alphaCoverage: number
}): number {
  const exposure = 1 - Math.min(1, Math.abs(meanLuma - FACE_NEUTRAL_CHROMA) / FACE_NEUTRAL_CHROMA)
  const detail = clampUnit(texture / FACE_TEXTURE_SCALE)
  return roundMetric(
    clampUnit(
      FACE_QUALITY_EXPOSURE_WEIGHT * exposure +
        FACE_QUALITY_TEXTURE_WEIGHT * detail +
        FACE_QUALITY_COVERAGE_WEIGHT * alphaCoverage,
    ),
  )
}

export function describeFaceFrame(source: FaceDescriptorSource): FaceDescriptor {
  const read = readFaceSource(source)
  const dimensions = faceLumaDimensions(read)
  const grid = extractFaceGrid(read, dimensions)
  const tiles = aggregateFaceTiles(grid)
  const histogram = buildFaceHistograms(grid)
  const texture = averageTileTexture(tiles.tileTexture, tiles.tileAlpha)
  const alphaCoverage = roundMetric(histogram.totalAlpha / (grid.width * grid.height * FACE_BYTE_MAX))
  const visible = histogram.totalAlpha > 0
  return Object.freeze({
    version: FACE_DESCRIPTOR_VERSION,
    sourceWidth: read.width,
    sourceHeight: read.height,
    aspectRatio: roundMetric(read.width / read.height),
    lumaWidth: grid.width,
    lumaHeight: grid.height,
    luma: grid.luma,
    alpha: grid.alpha,
    chroma: tiles.chroma,
    tileLuma: tiles.tileLuma,
    tileAlpha: tiles.tileAlpha,
    tileTexture: tiles.tileTexture,
    lumaHistogram: histogram.lumaHistogram,
    chromaHistogram: histogram.chromaHistogram,
    alphaCoverage,
    meanLuma: histogram.meanLuma,
    medianLuma: histogram.medianLuma,
    texture,
    quality: descriptorQuality({ meanLuma: histogram.meanLuma, texture, alphaCoverage }),
    visible,
  })
}

export const describeFrame = describeFaceFrame
export const extractFaceDescriptor = describeFaceFrame

function histogramTotal(values: Uint32Array): number {
  let total = 0
  for (let index = 0; index < values.length; index++) total += values[index] ?? 0
  return total
}

function histogramDistance(left: Uint32Array, right: Uint32Array): number {
  const leftTotal = histogramTotal(left)
  const rightTotal = histogramTotal(right)
  if (leftTotal === 0 && rightTotal === 0) return 0
  if (leftTotal === 0 || rightTotal === 0) return 1
  let distance = 0
  for (let index = 0; index < left.length; index++) {
    distance += Math.abs((left[index] ?? 0) / leftTotal - (right[index] ?? 0) / rightTotal)
  }
  return roundMetric(Math.min(1, distance / 2))
}

function gridDifferenceSummary({
  left,
  right,
  compensation,
}: {
  left: FaceDescriptor
  right: FaceDescriptor
  compensation: number
}): { weight: number; signed: number; raw: number; compensated: number } {
  let weightSum = 0, signedSum = 0, rawSum = 0, compensatedSum = 0
  const leftLuma = left.luma, leftAlpha = left.alpha, rightLuma = right.luma, rightAlpha = right.alpha
  for (let row = 0; row < left.lumaHeight; row++) {
    const rightRow = Math.min(
        right.lumaHeight - 1,
        Math.floor((row * right.lumaHeight) / left.lumaHeight),
      ),
      leftRowOffset = row * left.lumaWidth,
      rightRowOffset = rightRow * right.lumaWidth
    for (let column = 0; column < left.lumaWidth; column++) {
      const rightColumn = Math.min(
          right.lumaWidth - 1,
          Math.floor((column * right.lumaWidth) / left.lumaWidth),
        ),
        leftIndex = leftRowOffset + column,
        rightIndex = rightRowOffset + rightColumn
      const alphaLeft = leftAlpha[leftIndex],
        alphaRight = rightAlpha[rightIndex],
        unionAlpha = Math.max(alphaLeft, alphaRight)
      if (unionAlpha === 0) continue
      const lumaDifference = rightLuma[rightIndex] - leftLuma[leftIndex],
        alphaDifference = Math.abs(alphaRight - alphaLeft),
        weight = unionAlpha / FACE_BYTE_MAX
      weightSum += weight
      signedSum += lumaDifference * weight
      rawSum += Math.max(Math.abs(lumaDifference), alphaDifference) * weight
      compensatedSum += Math.max(Math.abs(lumaDifference - compensation), alphaDifference) * weight
    }
  }
  return { weight: weightSum, signed: signedSum, raw: rawSum, compensated: compensatedSum }
}

function gridMeanAbsoluteDifference({
  left,
  right,
  earlyExitAbove,
}: {
  left: FaceDescriptor
  right: FaceDescriptor
  earlyExitAbove?: number
}): number {
  let weightSum = 0, rawSum = 0
  const maxWeight = left.lumaWidth * left.lumaHeight,
    earlyExitRaw = earlyExitAbove === undefined ? 0 : earlyExitAbove * maxWeight
  const leftLuma = left.luma, leftAlpha = left.alpha, rightLuma = right.luma, rightAlpha = right.alpha
  for (let row = 0; row < left.lumaHeight; row++) {
    const rightRow = Math.min(
        right.lumaHeight - 1,
        Math.floor((row * right.lumaHeight) / left.lumaHeight),
      ),
      leftRowOffset = row * left.lumaWidth,
      rightRowOffset = rightRow * right.lumaWidth
    for (let column = 0; column < left.lumaWidth; column++) {
      const rightColumn = Math.min(
          right.lumaWidth - 1,
          Math.floor((column * right.lumaWidth) / left.lumaWidth),
        ),
        leftIndex = leftRowOffset + column,
        rightIndex = rightRowOffset + rightColumn
      const alphaLeft = leftAlpha[leftIndex],
        alphaRight = rightAlpha[rightIndex],
        unionAlpha = Math.max(alphaLeft, alphaRight)
      if (unionAlpha === 0) continue
      const lumaDifference = rightLuma[rightIndex] - leftLuma[leftIndex],
        alphaDifference = Math.abs(alphaRight - alphaLeft),
        weight = unionAlpha / FACE_BYTE_MAX
      weightSum += weight
      rawSum += Math.max(Math.abs(lumaDifference), alphaDifference) * weight
    }
    if (earlyExitAbove !== undefined && rawSum > earlyExitRaw) {
      return earlyExitAbove + 1
    }
  }
  return weightSum > 0 ? roundMetric(rawSum / weightSum) : 0
}

function measureTileDifferences({
  left,
  right,
}: {
  left: FaceDescriptor
  right: FaceDescriptor
}): {
  tileDifferences: Uint8Array
  changedTiles: number
  maxTileDifference: number
  alphaDifferenceSum: number
  chromaDifferenceSum: number
} {
  const tileDifferences = new Uint8Array(FACE_TILE_COUNT)
  let changedTiles = 0
  let maxTileDifference = 0
  let alphaDifferenceSum = 0
  let chromaDifferenceSum = 0
  for (let tile = 0; tile < FACE_TILE_COUNT; tile++) {
    const lumaDifference = Math.abs(left.tileLuma[tile] - right.tileLuma[tile])
    const alphaDifference = Math.abs(left.tileAlpha[tile] - right.tileAlpha[tile])
    const difference = Math.max(lumaDifference, alphaDifference)
    const chromaDifference =
      Math.abs(left.chroma[tile * 2] - right.chroma[tile * 2]) +
      Math.abs(left.chroma[tile * 2 + 1] - right.chroma[tile * 2 + 1])
    tileDifferences[tile] = difference
    if (difference >= FACE_EVENT_THRESHOLDS.localTileDifference) changedTiles++
    maxTileDifference = Math.max(maxTileDifference, difference)
    alphaDifferenceSum += alphaDifference
    chromaDifferenceSum += chromaDifference
  }
  return {
    tileDifferences,
    changedTiles,
    maxTileDifference,
    alphaDifferenceSum,
    chromaDifferenceSum,
  }
}

export function compareFaceDescriptors(
  left: FaceDescriptor,
  right: FaceDescriptor,
): FaceDescriptorDifference {
  const firstPass = gridDifferenceSummary({ left, right, compensation: 0 })
  const meanSigned = firstPass.weight > 0 ? firstPass.signed / firstPass.weight : 0
  const secondPass = gridDifferenceSummary({ left, right, compensation: meanSigned })
  const tiles = measureTileDifferences({ left, right })
  const lumaHistogramDistance = histogramDistance(left.lumaHistogram, right.lumaHistogram)
  const chromaHistogramDistance = histogramDistance(left.chromaHistogram, right.chromaHistogram)
  const combinedHistogramDistance = roundMetric(
    Math.min(
      1,
      FACE_HISTOGRAM_LUMA_WEIGHT * lumaHistogramDistance +
        FACE_HISTOGRAM_CHROMA_WEIGHT * chromaHistogramDistance,
    ),
  )
  return Object.freeze({
    meanAbsoluteDifference: firstPass.weight > 0 ? roundMetric(firstPass.raw / firstPass.weight) : 0,
    compensatedMeanAbsoluteDifference:
      secondPass.weight > 0 ? roundMetric(secondPass.compensated / secondPass.weight) : 0,
    changedTileFraction: roundMetric(tiles.changedTiles / FACE_TILE_COUNT),
    tileDifferences: tiles.tileDifferences,
    maxTileDifference: tiles.maxTileDifference,
    alphaDifference: roundMetric(tiles.alphaDifferenceSum / FACE_TILE_COUNT),
    chromaDifference: roundMetric(tiles.chromaDifferenceSum / (FACE_TILE_COUNT * 2)),
    histogramDistance: combinedHistogramDistance,
    lumaHistogramDistance,
    chromaHistogramDistance,
    meanLumaShift: roundMetric(right.meanLuma - left.meanLuma),
    medianLumaShift: right.medianLuma - left.medianLuma,
  })
}

export const compareDescriptors = compareFaceDescriptors

function tileNeighbours(tile: number): number[] {
  const column = tile % FACE_GRID_COLUMNS
  const row = Math.floor(tile / FACE_GRID_COLUMNS)
  const neighbours: number[] = []
  if (column > 0) neighbours.push(tile - 1)
  if (column + 1 < FACE_GRID_COLUMNS) neighbours.push(tile + 1)
  if (row > 0) neighbours.push(tile - FACE_GRID_COLUMNS)
  if (row + 1 < FACE_GRID_ROWS) neighbours.push(tile + FACE_GRID_COLUMNS)
  return neighbours
}

function collectTileCluster({
  start,
  mask,
  visited,
}: {
  start: number
  mask: readonly boolean[]
  visited: Uint8Array
}): number[] {
  const cluster: number[] = []
  const stack = [start]
  visited[start] = 1
  while (stack.length > 0) {
    const tile = stack.pop()
    if (tile === undefined) continue
    cluster.push(tile)
    for (const neighbour of tileNeighbours(tile)) {
      if (!mask[neighbour] || visited[neighbour]) continue
      visited[neighbour] = 1
      stack.push(neighbour)
    }
  }
  return cluster
}

function largestTileCluster(mask: readonly boolean[]): number[] {
  const visited = new Uint8Array(FACE_TILE_COUNT)
  let best: number[] = []
  for (let start = 0; start < FACE_TILE_COUNT; start++) {
    if (!mask[start] || visited[start]) continue
    const cluster = collectTileCluster({ start, mask, visited })
    if (cluster.length > best.length) best = cluster
  }
  return best.sort((left, right) => left - right)
}

function tilePresence(descriptor: FaceDescriptor, tiles: readonly number[]): number {
  let presence = 0
  for (const tile of tiles) {
    const alpha = (descriptor.tileAlpha[tile] ?? 0) / FACE_BYTE_MAX
    const texture = Math.min(1, (descriptor.tileTexture[tile] ?? 0) / FACE_TEXTURE_SCALE)
    presence += alpha * (1 + texture)
  }
  return presence
}

function localDirection({
  previous,
  current,
  tiles,
}: {
  previous: FaceDescriptor
  current: FaceDescriptor
  tiles: readonly number[]
}): FaceLocalDirection {
  const before = tilePresence(previous, tiles)
  const after = tilePresence(current, tiles)
  if (after - before > FACE_PRESENCE_TOLERANCE) return 'entry'
  if (before - after > FACE_PRESENCE_TOLERANCE) return 'exit'
  return 'change'
}

function measureLocalTile({
  previous,
  current,
  tile,
}: {
  previous: FaceDescriptor
  current: FaceDescriptor
  tile: number
}): { difference: number; visible: boolean; texture: number } {
  const difference = Math.max(
    Math.abs(previous.tileLuma[tile] - current.tileLuma[tile]),
    Math.abs(previous.tileAlpha[tile] - current.tileAlpha[tile]),
  )
  return {
    difference,
    visible:
      Math.max(previous.tileAlpha[tile], current.tileAlpha[tile]) >= FACE_TILE_ALPHA_VISIBLE,
    texture: Math.max(previous.tileTexture[tile], current.tileTexture[tile]),
  }
}

function collectLocalTiles({
  previous,
  current,
  thresholds,
  mode,
}: {
  previous: FaceDescriptor
  current: FaceDescriptor
  thresholds: FaceEventThresholds
  mode: 'entry' | 'release'
}): {
  changedTiles: number[]
  strongTiles: number[]
  mask: boolean[]
  maxTileDifference: number
  maxTexture: number
  tileDifferenceThreshold: number
  strongTileDifferenceThreshold: number
} {
  const ratio = mode === 'release' ? thresholds.hysteresisRatio : 1
  const tileDifferenceThreshold = thresholds.localTileDifference * ratio
  const strongTileDifferenceThreshold = thresholds.localStrongTileDifference * ratio
  const textureThreshold = thresholds.localTileTexture * ratio
  const changedTiles: number[] = []
  const strongTiles: number[] = []
  const mask: boolean[] = Array.from({ length: FACE_TILE_COUNT }, () => false)
  let maxTileDifference = 0
  let maxTexture = 0
  for (let tile = 0; tile < FACE_TILE_COUNT; tile++) {
    const measured = measureLocalTile({ previous, current, tile })
    maxTileDifference = Math.max(maxTileDifference, measured.difference)
    maxTexture = Math.max(maxTexture, measured.texture)
    // WHY: Texture is required only for a single decisive tile; adjacent tiles
    // WHY: can be corroborated by persistence even when both are flat.
    if (!measured.visible || measured.difference < tileDifferenceThreshold) continue
    changedTiles.push(tile)
    mask[tile] = true
    if (
      measured.difference >= strongTileDifferenceThreshold &&
      measured.texture >= textureThreshold
    ) {
      strongTiles.push(tile)
    }
  }
  return {
    changedTiles,
    strongTiles,
    mask,
    maxTileDifference,
    maxTexture,
    tileDifferenceThreshold,
    strongTileDifferenceThreshold,
  }
}

export function analyzeLocalFaceChange({
  previous,
  current,
  thresholds = FACE_EVENT_THRESHOLDS,
  mode = 'entry',
}: {
  previous: FaceDescriptor
  current: FaceDescriptor
  thresholds?: FaceEventThresholds
  mode?: 'entry' | 'release'
}): FaceLocalChangeAnalysis {
  const tiles = collectLocalTiles({ previous, current, thresholds, mode })
  const cluster = largestTileCluster(tiles.mask)
  const evidence =
    tiles.changedTiles.length > 0 &&
    (tiles.strongTiles.length > 0 || cluster.length >= thresholds.localMinimumAdjacentTiles)
  return Object.freeze({
    mode,
    tileDifferenceThreshold: roundMetric(tiles.tileDifferenceThreshold),
    strongTileDifferenceThreshold: roundMetric(tiles.strongTileDifferenceThreshold),
    changedTiles: Object.freeze(tiles.changedTiles),
    strongTiles: Object.freeze(tiles.strongTiles),
    changedTileCount: tiles.changedTiles.length,
    strongTileCount: tiles.strongTiles.length,
    largestCluster: cluster.length,
    largestClusterTiles: Object.freeze(cluster),
    maxTileDifference: tiles.maxTileDifference,
    maxTexture: tiles.maxTexture,
    direction: localDirection({
      previous,
      current,
      tiles: tiles.changedTiles,
    }),
    evidence,
    decisive: tiles.strongTiles.length > 0,
    strength: roundMetric(
      clampUnit(
        Math.max(
          tiles.maxTileDifference / FACE_LOCAL_DECISIVE_STRENGTH,
          cluster.length / FACE_LOCAL_CLUSTER_SCALE,
        ),
      ),
    ),
  })
}

type LocalPending = {
  tiles: Set<number>
  observations: number
  firstTimestampMs: number
  firstOrdinal: number
  direction: FaceLocalDirection
  maxDifference: number
  descriptor?: FaceDescriptor
}

type LightPending = {
  sign: number
  firstTimestampMs: number
  firstOrdinal: number
  visibleUntilMs: number
  peakShift: number
}

type CumulativeLocalPending = {
  tiles: Set<number>
  observations: number
}

type ActiveReference = {
  eventId: number
  descriptor: FaceDescriptor
  quality: number
  timestampMs: number
  ordinal: number
}

type MutableSegment = {
  id: number
  startEventId: number | null
  startTimestampMs: number
  endTimestampMs: number
  startOrdinal: number
  endOrdinal: number
  eventCount: number
  usefulEventCount: number
  bestEventId: number | null
  bestImportance: number
  bestQuality: number
  importance: number
  cutCount: number
  abaCount: number
}

type EventTrigger = {
  input: FaceObservation
  kind: FaceEventKind
  strength: number
  importance: number
  decisive: boolean
  evolving: boolean
  aba?: boolean
  matchedEventId?: number | null
  matchedStateId?: number | null
  interveningEventId?: number | null
  interveningStateId?: number | null
  reuseStateId?: number | null
  gapBefore?: boolean
  gapReason?: FaceGapReason | null
  replacesEventId?: number | null
}
type FaceBoundaryEntry = {
  eventId: number
  timestampMs: number
  endTimestampMs: number
  ordinal: number
  endOrdinal: number
  kind: FaceEventKind
  importance: number
  strength: number
  quality: number
  cut: boolean
  aba: boolean
}


function emptySegment(id: number): MutableSegment {
  return {
    id,
    startEventId: null,
    startTimestampMs: 0,
    endTimestampMs: 0,
    startOrdinal: 0,
    endOrdinal: 0,
    eventCount: 0,
    usefulEventCount: 0,
    bestEventId: null,
    bestImportance: 0,
    bestQuality: 0,
    importance: 0,
    cutCount: 0,
    abaCount: 0,
  }
}

function segmentSnapshot(segment: MutableSegment): FaceSegmentSummary {
  return Object.freeze({
    id: segment.id,
    startTimestampMs: segment.startTimestampMs,
    endTimestampMs: segment.endTimestampMs,
    startOrdinal: segment.startOrdinal,
    endOrdinal: segment.endOrdinal,
    eventCount: segment.eventCount,
    usefulEventCount: segment.usefulEventCount,
    bestEventId: segment.bestEventId,
    importance: roundMetric(segment.importance),
    cutCount: segment.cutCount,
    abaCount: segment.abaCount,
  })
}

function compareHistoryVictims(left: FaceEventRecord, right: FaceEventRecord): number {
  return eventRetentionScore(left) - eventRetentionScore(right) || left.id - right.id
}

function isDecisiveMergeBlockingKind(kind: FaceEventKind): boolean {
  return kind === FACE_SCENE_CUT_KIND || kind === FACE_REAPPEARANCE_KIND
}

function localPriority(kind: FaceEventKind): number {
  return FACE_EVENT_KIND_BOUNDARY_PRIORITY[kind]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isValidRegionId(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number'
  )
}

function validateObservationExtras(value: Record<string, unknown>): void {
  if (value.durationMs !== undefined && !isNonNegativeFinite(value.durationMs)) {
    throw new RangeError('Face observation durationMs must be a non-negative finite number')
  }
  if (
    value.resolveRetainedReference !== undefined &&
    typeof value.resolveRetainedReference !== 'function'
  ) {
    throw new TypeError('Face observation resolveRetainedReference must be a function')
  }
}

function validateObservation(value: unknown): asserts value is FaceObservation {
  if (!isRecord(value)) throw new TypeError('Face observation is required')
  const { descriptor, timestampMs, ordinal, regionId } = value
  if (!isRecord(descriptor) || descriptor.version !== FACE_DESCRIPTOR_VERSION) {
    throw new TypeError('Face observation requires a valid descriptor')
  }
  if (!isNonNegativeFinite(timestampMs)) {
    throw new RangeError('Face observation timestampMs must be a non-negative finite number')
  }
  if (!isNonNegativeSafeInteger(ordinal)) {
    throw new RangeError('Face observation ordinal must be a non-negative safe integer')
  }
  if (!isValidRegionId(regionId)) {
    throw new TypeError('Face observation regionId must be a string, number or null')
  }
  validateObservationExtras(value)
}

function isSameDescriptorState({
  difference,
  localRelease,
  thresholds,
}: {
  difference: FaceDescriptorDifference
  localRelease: FaceLocalChangeAnalysis
  thresholds: FaceEventThresholds
}): boolean {
  return isSameDescriptorValues({
    meanAbsoluteDifference: difference.meanAbsoluteDifference,
    medianLumaShift: difference.medianLumaShift,
    localRelease,
    thresholds,
  })
}

function isSameDescriptorValues({
  meanAbsoluteDifference,
  medianLumaShift,
  localRelease,
  thresholds,
}: {
  meanAbsoluteDifference: number
  medianLumaShift: number
  localRelease: FaceLocalChangeAnalysis
  thresholds: FaceEventThresholds
}): boolean {
  return (
    !localRelease.evidence &&
    meanAbsoluteDifference <=
      releaseFaceEventThreshold(thresholds.cumulativeGlobalMad, thresholds.hysteresisRatio) &&
    Math.abs(medianLumaShift) <=
      releaseFaceEventThreshold(thresholds.sustainedLightShift, thresholds.hysteresisRatio)
  )
}

function changeSpread(difference: FaceDescriptorDifference): number {
  const changedTiles = Math.round(difference.changedTileFraction * FACE_TILE_COUNT)
  return roundMetric(clampUnit(Math.sqrt(changedTiles / FACE_TILE_COUNT)))
}

function localChangeSalience(local: FaceLocalChangeAnalysis): number {
  return roundMetric(clampUnit(Math.sqrt(local.changedTileCount / FACE_TILE_COUNT)))
}

function reappearanceSalience(difference: FaceDescriptorDifference): number {
  return changeSpread(difference)
}

function isNarrowLocalChange(tileCount: number): boolean {
  return tileCount <= Math.floor(FACE_TILE_COUNT * FACE_NARROW_LOCAL_TILE_FRACTION)
}

function isNarrowBaseReturn({
  difference,
  base,
  observation,
  thresholds,
}: {
  difference: FaceDescriptorDifference
  base: FaceCurrentState
  observation: FaceObservation
  thresholds: FaceEventThresholds
}): boolean {
  if (difference.meanAbsoluteDifference > FACE_NARROW_BASE_RETURN_MAD) return false
  const localRelease = analyzeLocalFaceChange({
    previous: base.descriptor,
    current: observation.descriptor,
    thresholds,
    mode: 'release',
  })
  return isSameDescriptorState({ difference, localRelease, thresholds })
}

export function areFaceDescriptorsSimilar({
  left,
  right,
  thresholds = FACE_EVENT_THRESHOLDS,
}: {
  left: FaceDescriptor
  right: FaceDescriptor
  thresholds?: FaceEventThresholds
}): boolean {
  const releaseLight = releaseFaceEventThreshold(
    thresholds.sustainedLightShift,
    thresholds.hysteresisRatio,
  )
  if (Math.abs(right.medianLuma - left.medianLuma) > releaseLight) return false
  let tileDifferenceSum = 0
  for (let tile = 0; tile < FACE_TILE_COUNT; tile++) {
    tileDifferenceSum += Math.max(
      Math.abs(left.tileLuma[tile] - right.tileLuma[tile]),
      Math.abs(left.tileAlpha[tile] - right.tileAlpha[tile]),
    )
  }
  // WHY: Any matching state has luma-grid MAD <= release(cumulative); tile
  // WHY: averages cannot exceed that by more than the generous prefilter bound.
  if (tileDifferenceSum / FACE_TILE_COUNT > FACE_SIMILARITY_TILE_PREFILTER) {
    return false
  }
  const releaseCumulative = releaseFaceEventThreshold(
    thresholds.cumulativeGlobalMad,
    thresholds.hysteresisRatio,
  )
  const meanAbsoluteDifference = gridMeanAbsoluteDifference({
    left,
    right,
    earlyExitAbove: releaseCumulative,
  })
  if (meanAbsoluteDifference > releaseCumulative) {
    return false
  }
  const localRelease = analyzeLocalFaceChange({
    previous: left,
    current: right,
    thresholds,
    mode: 'release',
  })
  return isSameDescriptorValues({
    meanAbsoluteDifference,
    medianLumaShift: right.medianLuma - left.medianLuma,
    localRelease,
    thresholds,
  })
}

export const isSameFaceState = areFaceDescriptorsSimilar

export function isUsableFaceDescriptor(descriptor: FaceDescriptor): boolean {
  return descriptor.visible && descriptor.alphaCoverage >= FACE_MIN_USABLE_COVERAGE
}

export function faceDescriptorDistance(left: FaceDescriptor, right: FaceDescriptor): number {
  let tileDifferenceSum = 0
  let changedTiles = 0
  let maxTileDifference = 0
  for (let tile = 0; tile < FACE_TILE_COUNT; tile++) {
    const difference = Math.max(
      Math.abs(left.tileLuma[tile] - right.tileLuma[tile]),
      Math.abs(left.tileAlpha[tile] - right.tileAlpha[tile]),
    )
    tileDifferenceSum += difference
    maxTileDifference = Math.max(maxTileDifference, difference)
    if (difference >= FACE_EVENT_THRESHOLDS.localTileDifference) changedTiles += 1
  }
  const lumaHistogramDistance = histogramDistance(left.lumaHistogram, right.lumaHistogram)
  const chromaHistogramDistance = histogramDistance(left.chromaHistogram, right.chromaHistogram)
  const combinedHistogramDistance =
    FACE_HISTOGRAM_LUMA_WEIGHT * lumaHistogramDistance +
    FACE_HISTOGRAM_CHROMA_WEIGHT * chromaHistogramDistance
  return roundMetric(
    clampUnit(
      Math.max(
        changedTiles / FACE_TILE_COUNT,
        combinedHistogramDistance * FACE_DISTANCE_HISTOGRAM_WEIGHT,
        tileDifferenceSum / FACE_TILE_COUNT / FACE_DISTANCE_TILE_SCALE,
      ),
    ),
  )
}

function changedTileFractionAt(difference: FaceDescriptorDifference, threshold: number): number {
  let changed = 0
  for (let tile = 0; tile < FACE_TILE_COUNT; tile++) {
    if ((difference.tileDifferences[tile] ?? 0) >= threshold) changed++
  }
  return changed / FACE_TILE_COUNT
}

function tileClusterAt({
  previous,
  current,
  threshold,
}: {
  previous: FaceDescriptor
  current: FaceDescriptor
  threshold: number
}): number[] {
  const mask: boolean[] = Array.from({ length: FACE_TILE_COUNT }, () => false)
  for (let tile = 0; tile < FACE_TILE_COUNT; tile++) {
    const difference = Math.max(
      Math.abs(previous.tileLuma[tile] - current.tileLuma[tile]),
      Math.abs(previous.tileAlpha[tile] - current.tileAlpha[tile]),
    )
    mask[tile] = difference >= threshold
  }
  return largestTileCluster(mask)
}

function overlapSize(left: Set<number>, right: readonly number[]): number {
  let count = 0
  for (const value of right) {
    if (left.has(value)) count++
  }
  return count
}

function boundaryEntryFromEvent(event: FaceEventRecord): FaceBoundaryEntry {
  return {
    eventId: event.id,
    timestampMs: event.startTimestampMs,
    endTimestampMs: event.endTimestampMs,
    ordinal: event.startOrdinal,
    endOrdinal: event.endOrdinal,
    kind: event.kind,
    importance: event.importance,
    strength: event.strength,
    quality: event.quality,
    cut: event.cut,
    aba: event.aba,
  }
}

function compareBoundaryEntries(left: FaceBoundaryEntry, right: FaceBoundaryEntry): number {
  return (
    localPriority(right.kind) - localPriority(left.kind) ||
    right.importance - left.importance ||
    right.strength - left.strength ||
    right.eventId - left.eventId
  )
}

function eventRetentionScore(event: FaceEventRecord): number {
  return (
    event.importance +
    (event.aba ? FACE_RETENTION_ABA_BONUS : 0) +
    (event.cut ? FACE_RETENTION_CUT_BONUS : 0) +
    event.quality * FACE_RETENTION_QUALITY_WEIGHT
  )
}

function eventDecisionFields(
  event: FaceEventRecord | null,
  currentSegmentId: number,
): {
  eventId: number | null
  event: FaceEventRecord | null
  segmentId: number
  importance: number
  aba: boolean
} {
  if (event === null) {
    return {
      eventId: null,
      event: null,
      segmentId: currentSegmentId,
      importance: 0,
      aba: false,
    }
  }
  return {
    eventId: event.id,
    event,
    segmentId: event.segmentId,
    importance: event.importance,
    aba: event.aba,
  }
}

export class FaceEventDetector {
  readonly maxEvents: number
  readonly maxSegments: number
  readonly singleSegment: boolean
  readonly thresholds: FaceEventThresholds
  private readonly maxAdjacencyGapMs: number
  private readonly eventList: FaceEventRecord[] = []
  private readonly segmentList: MutableSegment[] = [emptySegment(0)]
  private activeBoundary: FaceBoundaryEntry[] = []
  private state: FaceCurrentState | null = null
  private readonly runStates = new Map<number, FaceCurrentState>()
  private readonly reappearancePairs = new Set<string>()
  private previousObservation: {
    descriptor: FaceDescriptor
    timestampMs: number
    ordinal: number
    regionId: string | number | null
  } | null = null
  private lastTimestampMs: number | null = null
  private lastOrdinal: number | null = null
  private lastRegionId: string | number | null = null
  private awaitingGapReason: FaceGapReason | null = null
  private localPending: LocalPending | null = null
  private lightPending: LightPending | null = null
  private cumulativeLocalPending: CumulativeLocalPending | null = null
  private activeEventId: number | null = null
  private activeReference: ActiveReference | null = null
  private activeLocalTiles: Set<number> | null = null
  private activeLocalDirection: FaceLocalDirection | null = null
  private narrowLocalBase: FaceCurrentState | null = null
  private narrowLocalNuisance = false
  private runId = 0
  private nextEventId = 1
  private nextStateId = 1
  private nextProposalId = 1
  private observationCount = 0
  private usefulEventCount = 0
  private droppedEventCount = 0
  private gapCount = 0
  private abaEventCount = 0
  private cutEventCount = 0

  constructor(options: FaceEventDetectorOptions = {}) {
    const resolved = resolveDetectorOptions(options)
    this.maxEvents = resolved.maxEvents
    this.maxSegments = resolved.maxSegments
    this.singleSegment = resolved.singleSegment
    this.maxAdjacencyGapMs = resolved.maxAdjacencyGapMs
    this.thresholds = resolved.thresholds
  }

  get events(): readonly FaceEventRecord[] {
    return Object.freeze([...this.eventList])
  }

  get currentState(): FaceCurrentState | null {
    return this.state
  }

  get segments(): readonly FaceSegmentSummary[] {
    return Object.freeze(this.segmentList.map((segment) => segmentSnapshot(segment)))
  }

  get metadata(): FaceEventMetadata {
    return Object.freeze({
      observationCount: this.observationCount,
      eventCount: this.eventList.length,
      eventCapacity: this.maxEvents,
      droppedEventCount: this.droppedEventCount,
      usefulEventCount: this.usefulEventCount,
      segmentCount: this.segmentList.length,
      segmentCapacity: this.maxSegments,
      gapCount: this.gapCount,
      abaEventCount: this.abaEventCount,
      cutEventCount: this.cutEventCount,
      currentStateId: this.state?.stateId ?? null,
      singleSegment: this.singleSegment,
    })
  }

  segmentForEvent(eventId: number): number {
    let segmentId = 0
    for (const segment of this.segmentList) {
      if (segment.startEventId !== null && segment.startEventId <= eventId) {
        segmentId = segment.id
      }
    }
    return segmentId
  }

  observe(observation: FaceObservation): FaceObservationDecision {
    validateObservation(observation)
    this.observationCount += 1
    const detectedGap = this.detectGap(observation)
    if (detectedGap !== null) {
      this.resetAdjacency()
      this.awaitingGapReason = detectedGap
    }
    const gapReason = this.awaitingGapReason
    let decision: FaceObservationDecision
    if (!isUsableFaceDescriptor(observation.descriptor)) {
      decision = this.handleUnusable({ observation, gapReason })
    } else {
      this.awaitingGapReason = null
      decision = this.state
        ? this.evaluateObservation({ observation, gapReason })
        : this.openObservation({ observation, gapReason })
    }
    this.previousObservation = {
      descriptor: observation.descriptor,
      timestampMs: observation.timestampMs,
      ordinal: observation.ordinal,
      regionId: observation.regionId ?? null,
    }
    this.lastTimestampMs = observation.timestampMs
    this.lastOrdinal = observation.ordinal
    this.lastRegionId = observation.regionId ?? null
    return decision
  }

  private detectGap(observation: FaceObservation): FaceGapReason | null {
    if (this.previousObservation === null) return null
    if (observation.gap === true) return 'explicit'
    if ((observation.regionId ?? null) !== this.lastRegionId) return 'region-change'
    return this.timelineGapReason(observation)
  }

  private timelineGapReason(observation: FaceObservation): FaceGapReason | null {
    if (this.lastTimestampMs !== null) {
      if (observation.timestampMs < this.lastTimestampMs) return 'reordered'
      if (observation.timestampMs - this.lastTimestampMs > this.maxAdjacencyGapMs) {
        return 'time-gap'
      }
    }
    if (this.lastOrdinal !== null && observation.ordinal <= this.lastOrdinal) return 'reordered'
    return null
  }

  private resetAdjacency(): void {
    this.previousObservation = null
    this.localPending = null
    this.lightPending = null
    this.cumulativeLocalPending = null
    this.activeEventId = null
    this.activeReference = null
    this.activeLocalTiles = null
    this.activeLocalDirection = null
    this.narrowLocalBase = null
    this.narrowLocalNuisance = false
    this.runStates.clear()
    this.reappearancePairs.clear()
    this.runId += 1
    this.gapCount += 1
  }

  private handleUnusable({
    observation,
    gapReason,
  }: {
    observation: FaceObservation
    gapReason: FaceGapReason | null
  }): FaceObservationDecision {
    this.localPending = null
    this.lightPending = null
    this.cumulativeLocalPending = null
    return this.skipDecision({
      observation,
      reason: 'unusable-frame',
      gapReason,
      segmentId: this.currentSegmentId(),
    })
  }

  private openObservation({
    observation,
    gapReason,
  }: {
    observation: FaceObservation
    gapReason: FaceGapReason | null
  }): FaceObservationDecision {
    return this.appendEvent({
      input: observation,
      kind: 'opening',
      strength: roundMetric(clampUnit(observation.descriptor.quality)),
      importance: FACE_OPENING_IMPORTANCE,
      decisive: true,
      evolving: false,
      gapBefore: gapReason !== null,
      gapReason,
    })
  }

  private evaluateObservation({
    observation,
    gapReason,
  }: {
    observation: FaceObservation
    gapReason: FaceGapReason | null
  }): FaceObservationDecision {
    if (gapReason !== null) return this.evaluateAfterGap({ observation, gapReason })
    return this.evaluateContinuous(observation)
  }

  private createBaselineState({
    observation,
    previousState,
  }: {
    observation: FaceObservation
    previousState: FaceCurrentState
  }): FaceCurrentState {
    const baseline: FaceCurrentState = Object.freeze({
      stateId: this.nextStateId++,
      descriptor: observation.descriptor,
      quality: observation.descriptor.quality,
      firstTimestampMs: observation.timestampMs,
      firstOrdinal: observation.ordinal,
      lastTimestampMs: observation.timestampMs,
      lastOrdinal: observation.ordinal,
      eventId: null,
      eventKind: previousState.eventKind,
      distinctContent: FACE_CONTENT_DISTINCT_KINDS.has(previousState.eventKind),
      runId: this.runId,
    })
    this.state = baseline
    this.rememberRunState(baseline)
    return baseline
  }

  private evaluateAfterGap({
    observation,
    gapReason,
  }: {
    observation: FaceObservation
    gapReason: FaceGapReason
  }): FaceObservationDecision {
    const state = this.state
    if (!state) return this.openObservation({ observation, gapReason })
    const difference = compareFaceDescriptors(state.descriptor, observation.descriptor)
    const localRelease = analyzeLocalFaceChange({
      previous: state.descriptor,
      current: observation.descriptor,
      thresholds: this.thresholds,
      mode: 'release',
    })
    if (isSameDescriptorState({ difference, localRelease, thresholds: this.thresholds })) {
      this.createBaselineState({ observation, previousState: state })
      return this.skipDecision({
        observation,
        reason: 'gap-same-state',
        gapReason,
        segmentId: this.currentSegmentId(),
      })
    }
    return this.appendEvent({
      input: observation,
      kind: 'uncertain-change',
      strength: roundMetric(
        clampUnit(
          Math.max(
            difference.meanAbsoluteDifference / FACE_STRENGTH_LUMA_SCALE,
            localRelease.maxTileDifference / FACE_LOCAL_DECISIVE_STRENGTH,
          ),
        ),
      ),
      importance: FACE_UNCERTAIN_IMPORTANCE,
      decisive: false,
      evolving: true,
      gapBefore: true,
      gapReason,
    })
  }

  private evaluateStructuralChange({
    observation,
    difference,
    localEntry,
    localRelease,
  }: {
    observation: FaceObservation
    difference: FaceDescriptorDifference
    localEntry: FaceLocalChangeAnalysis
    localRelease: FaceLocalChangeAnalysis
  }): FaceObservationDecision | null {
    const aba = this.findReappearance(observation.descriptor)
    if (aba) {
      if (aba.repeated) {
        return this.skipDecision({
          observation,
          reason: 'repeated-reappearance',
          gapReason: null,
          segmentId: this.currentSegmentId(),
        })
      }
      return this.handleReappearance({
        observation,
        match: aba.entry,
        salience: reappearanceSalience(difference),
      })
    }
    if (this.isSceneCut(difference)) {
      return this.acceptOrMerge({
        input: observation,
        kind: FACE_SCENE_CUT_KIND,
        strength: roundMetric(
          clampUnit(difference.compensatedMeanAbsoluteDifference / FACE_STRENGTH_CUT_SCALE),
        ),
        importance: 1,
        decisive: true,
        evolving: false,
      })
    }
    return this.handleLocalChange({ observation, localEntry, localRelease })
  }

  private findActiveEvent(): FaceEventRecord | undefined {
    if (this.activeEventId === null) return undefined
    return this.eventList.find((event) => event.id === this.activeEventId)
  }

  private clearNarrowLocalState(): void {
    this.narrowLocalBase = null
    this.narrowLocalNuisance = false
  }

  private beginNarrowLocalNuisance(
    base: FaceCurrentState,
    observation: FaceObservation,
  ): FaceObservationDecision {
    this.state = base
    this.closeActiveEvent()
    this.localPending = null
    this.narrowLocalNuisance = true
    return this.skipDecision({
      observation,
      reason: 'narrow-local-motion',
      gapReason: null,
      segmentId: this.currentSegmentId(),
    })
  }

  private continuesStableNarrowPending({
    pending,
    observation,
    localEntry,
  }: {
    pending: LocalPending
    observation: FaceObservation
    localEntry: FaceLocalChangeAnalysis
  }): boolean {
    if (pending.descriptor === undefined) return false
    if (pending.direction !== localEntry.direction) return false
    if (pending.tiles.size !== localEntry.changedTiles.length) return false
    if (!localEntry.changedTiles.every((tile) => pending.tiles.has(tile))) return false
    return areFaceDescriptorsSimilar({
      left: pending.descriptor,
      right: observation.descriptor,
      thresholds: this.thresholds,
    })
  }

  private confirmStableNarrowCandidate({
    observation,
    localEntry,
  }: {
    observation: FaceObservation
    localEntry: FaceLocalChangeAnalysis
  }): FaceObservationDecision | null {
    const previous = this.localPending
    let pending: LocalPending
    if (
      previous !== null &&
      this.continuesStableNarrowPending({ pending: previous, observation, localEntry })
    ) {
      pending = {
        ...previous,
        descriptor: observation.descriptor,
        observations: previous.observations + 1,
        maxDifference: Math.max(previous.maxDifference, localEntry.maxTileDifference),
      }
    } else {
      pending = {
        tiles: new Set(localEntry.changedTiles),
        descriptor: observation.descriptor,
        observations: 1,
        firstTimestampMs: observation.timestampMs,
        firstOrdinal: observation.ordinal,
        direction: localEntry.direction,
        maxDifference: localEntry.maxTileDifference,
      }
    }
    if (pending.observations >= this.thresholds.localPersistenceObservations) {
      this.narrowLocalNuisance = false
      return null
    }
    this.localPending = pending
    return this.skipDecision({
      observation,
      reason: 'narrow-local-pending',
      gapReason: null,
      segmentId: this.currentSegmentId(),
      pending: 'local',
    })
  }

  private handleNarrowLocalNuisance({
    observation,
    localEntry,
  }: {
    observation: FaceObservation
    localEntry: FaceLocalChangeAnalysis
  }): FaceObservationDecision | null {
    const base = this.narrowLocalBase
    if (base === null) return null
    if (!isNarrowLocalChange(localEntry.changedTileCount)) {
      this.clearNarrowLocalState()
      this.localPending = null
      return null
    }
    const baseDifference = compareFaceDescriptors(base.descriptor, observation.descriptor)
    if (
      isNarrowBaseReturn({
        difference: baseDifference,
        base,
        observation,
        thresholds: this.thresholds,
      })
    ) {
      return null
    }
    if (this.narrowLocalNuisance) {
      return this.confirmStableNarrowCandidate({ observation, localEntry })
    }
    const active = this.findActiveEvent()
    if (
      active &&
      this.canMergeLocalChange({
        localTiles: localEntry.changedTiles,
        localDirection: localEntry.direction,
      })
    ) {
      return null
    }
    return this.beginNarrowLocalNuisance(base, observation)
  }

  private evaluateContinuous(observation: FaceObservation): FaceObservationDecision {
    const state = this.state
    if (!state) return this.openObservation({ observation, gapReason: null })
    const difference = compareFaceDescriptors(state.descriptor, observation.descriptor)
    const localEntry = analyzeLocalFaceChange({
      previous: state.descriptor,
      current: observation.descriptor,
      thresholds: this.thresholds,
      mode: 'entry',
    })
    const localRelease = analyzeLocalFaceChange({
      previous: state.descriptor,
      current: observation.descriptor,
      thresholds: this.thresholds,
      mode: 'release',
    })
    if (isSameDescriptorState({ difference, localRelease, thresholds: this.thresholds })) {
      return this.handleSameState({ observation, difference })
    }
    const narrowLocal = this.handleNarrowLocalNuisance({ observation, localEntry })
    if (narrowLocal) return narrowLocal
    const coherentLightShift = this.isCoherentLightDifference(difference)
    const lightDecision = this.evaluateCoherentLight({ observation, difference })
    if (lightDecision) return lightDecision
    if (!coherentLightShift) {
      const structural = this.evaluateStructuralChange({
        observation,
        difference,
        localEntry,
        localRelease,
      })
      if (structural) return structural
    }
    const cumulativeDecision = this.handleCumulativeChange({ observation, difference })
    if (cumulativeDecision) return cumulativeDecision
    const continuation = this.continueActiveEvent(observation)
    if (continuation) return continuation
    return this.skipDecision({
      observation,
      reason: 'below-thresholds',
      gapReason: null,
      segmentId: this.currentSegmentId(),
    })
  }

  private continueActiveEvent(observation: FaceObservation): FaceObservationDecision | null {
    if (this.activeEventId === null) return null
    const active = this.eventList.find((event) => event.id === this.activeEventId)
    if (active?.evolving !== true) return null
    return this.mergeActiveEvent({
      active,
      observation,
      strength: active.strength,
      importance: active.importance,
    })
  }

  private handleSameState({
    observation,
    difference,
  }: {
    observation: FaceObservation
    difference: FaceDescriptorDifference
  }): FaceObservationDecision {
    const state = this.state
    if (!state) return this.openObservation({ observation, gapReason: null })
    this.localPending = null
    this.cumulativeLocalPending = null
    if (
      Math.abs(difference.medianLumaShift) <
      releaseFaceEventThreshold(this.thresholds.sustainedLightShift, this.thresholds.hysteresisRatio)
    ) {
      this.lightPending = null
    }
    if (this.activeEventId !== null) {
      const active = this.eventList.find((event) => event.id === this.activeEventId)
      if (active?.evolving) {
        return this.mergeActiveEvent({
          active,
          observation,
          strength: active.strength,
          importance: active.importance,
        })
      }
    }
    if (
      observation.descriptor.visible &&
      observation.descriptor.quality > state.quality + FACE_QUALITY_UPGRADE_MARGIN
    ) {
      return this.appendQualityUpgrade({ observation, state })
    }
    this.touchCurrentState(observation)
    return this.skipDecision({
      observation,
      reason: 'same-state',
      gapReason: null,
      segmentId: this.currentSegmentId(),
    })
  }

  private touchCurrentState(observation: FaceObservation): void {
    const state = this.state
    if (!state) return
    const updated = Object.freeze({
      ...state,
      lastTimestampMs: observation.timestampMs,
      lastOrdinal: observation.ordinal,
    })
    this.state = updated
    this.rememberRunState(updated)
  }

  private appendQualityUpgrade({
    observation,
    state,
  }: {
    observation: FaceObservation
    state: FaceCurrentState
  }): FaceObservationDecision {
    const decision = this.appendEvent({
      input: observation,
      kind: FACE_QUALITY_UPGRADE_KIND,
      strength: roundMetric(
        clampUnit(observation.descriptor.quality - state.quality + FACE_QUALITY_UPGRADE_MARGIN),
      ),
      importance: roundMetric(
        FACE_QUALITY_UPGRADE_IMPORTANCE_BASE +
          FACE_QUALITY_UPGRADE_IMPORTANCE_GAIN * observation.descriptor.quality,
      ),
      decisive: false,
      evolving: false,
      reuseStateId: state.stateId,
      replacesEventId: state.eventId,
    })
    if (this.activeEventId !== null && observation.resolveRetainedReference === undefined) {
      this.activeReference = {
        eventId: this.activeEventId,
        descriptor: observation.descriptor,
        quality: observation.descriptor.quality,
        timestampMs: observation.timestampMs,
        ordinal: observation.ordinal,
      }
    }
    return decision
  }

  private isCoherentLightDifference(difference: FaceDescriptorDifference): boolean {
    const release = releaseFaceEventThreshold(
      this.thresholds.sustainedLightShift,
      this.thresholds.hysteresisRatio,
    )
    return (
      difference.compensatedMeanAbsoluteDifference <=
        this.thresholds.sustainedLightMaxCompensatedMad &&
      difference.meanAbsoluteDifference >= release &&
      Math.abs(difference.medianLumaShift) >= release
    )
  }

  private existingLightDecision({
    observation,
    sign,
    magnitude,
    coherent,
  }: {
    observation: FaceObservation
    sign: number
    magnitude: number
    coherent: boolean
  }): FaceObservationDecision | null {
    const pending = this.lightPending
    if (pending === null) return null
    const entry = this.thresholds.sustainedLightShift
    const release = releaseFaceEventThreshold(entry, this.thresholds.hysteresisRatio)
    if (!coherent || sign === 0 || sign !== pending.sign || magnitude < release) {
      this.lightPending = null
      return coherent && sign !== 0 && magnitude >= entry
        ? this.startLightPending({ observation, sign, magnitude })
        : null
    }
    return this.updateLightPending({ observation, magnitude })
  }

  private evaluateCoherentLight({
    observation,
    difference,
  }: {
    observation: FaceObservation
    difference: FaceDescriptorDifference
  }): FaceObservationDecision | null {
    const shift = difference.medianLumaShift
    const magnitude = Math.abs(shift)
    const sign = Math.sign(shift)
    const entry = this.thresholds.sustainedLightShift
    const coherent = this.isCoherentLightDifference(difference)
    if (this.lightPending !== null) {
      return this.existingLightDecision({ observation, sign, magnitude, coherent })
    }
    if (!coherent || sign === 0 || magnitude < entry) return null
    return this.startLightPending({ observation, sign, magnitude })
  }

  private startLightPending({
    observation,
    sign,
    magnitude,
  }: {
    observation: FaceObservation
    sign: number
    magnitude: number
  }): FaceObservationDecision {
    const visibleUntilMs = observation.timestampMs + (observation.durationMs ?? 0)
    if (visibleUntilMs - observation.timestampMs >= this.thresholds.sustainedLightDurationMs) {
      return this.acceptSustainedLight({ observation, magnitude })
    }
    this.lightPending = Object.freeze({
      sign,
      firstTimestampMs: observation.timestampMs,
      firstOrdinal: observation.ordinal,
      visibleUntilMs,
      peakShift: magnitude,
    })
    return this.skipDecision({
      observation,
      reason: 'sustained-light-pending',
      gapReason: null,
      segmentId: this.currentSegmentId(),
      pending: 'light',
    })
  }

  private updateLightPending({
    observation,
    magnitude,
  }: {
    observation: FaceObservation
    magnitude: number
  }): FaceObservationDecision {
    const pending = this.lightPending
    if (pending === null) {
      return this.skipDecision({
        observation,
        reason: 'sustained-light-pending',
        gapReason: null,
        segmentId: this.currentSegmentId(),
        pending: 'light',
      })
    }
    const visibleUntilMs = Math.max(
      pending.visibleUntilMs,
      observation.timestampMs + (observation.durationMs ?? 0),
    )
    if (visibleUntilMs - pending.firstTimestampMs >= this.thresholds.sustainedLightDurationMs) {
      return this.acceptSustainedLight({ observation, magnitude })
    }
    this.lightPending = Object.freeze({
      ...pending,
      visibleUntilMs,
      peakShift: Math.max(pending.peakShift, magnitude),
    })
    return this.skipDecision({
      observation,
      reason: 'sustained-light-pending',
      gapReason: null,
      segmentId: this.currentSegmentId(),
      pending: 'light',
    })
  }

  private acceptSustainedLight({
    observation,
    magnitude,
  }: {
    observation: FaceObservation
    magnitude: number
  }): FaceObservationDecision {
    this.lightPending = null
    const strength = roundMetric(clampUnit(magnitude / FACE_STRENGTH_LUMA_SCALE))
    return this.acceptOrMerge({
      input: observation,
      kind: 'sustained-light',
      strength,
      importance: roundMetric(
        FACE_LIGHT_IMPORTANCE_BASE + FACE_LIGHT_IMPORTANCE_GAIN * strength,
      ),
      decisive: true,
      evolving: true,
    })
  }

  private findReappearance(
    descriptor: FaceDescriptor,
  ): { entry: FaceCurrentState; repeated: boolean } | null {
    const state = this.state
    if (!state?.distinctContent) return null
    const entries = [...this.runStates.values()].reverse()
    for (const entry of entries) {
      if (entry.stateId === state.stateId) continue
      if (entry.lastTimestampMs > state.lastTimestampMs) continue
      if (
        !areFaceDescriptorsSimilar({
          left: entry.descriptor,
          right: descriptor,
          thresholds: this.thresholds,
        })
      ) {
        continue
      }
      const key = `${entry.stateId}:${state.stateId}`
      return { entry, repeated: this.reappearancePairs.has(key) }
    }
    return null
  }

  private handleReappearance({
    observation,
    match,
    salience,
  }: {
    observation: FaceObservation
    match: FaceCurrentState
    salience: number
  }): FaceObservationDecision {
    const state = this.state
    if (!state) return this.openObservation({ observation, gapReason: null })
    this.reappearancePairs.add(`${match.stateId}:${state.stateId}`)
    this.localPending = null
    this.lightPending = null
    this.cumulativeLocalPending = null
    this.narrowLocalBase = null
    this.narrowLocalNuisance = false
    this.closeActiveEvent()
    return this.appendEvent({
      input: observation,
      kind: FACE_REAPPEARANCE_KIND,
      strength: salience,
      importance: roundMetric(
        FACE_REAPPEARANCE_IMPORTANCE_BASE + FACE_REAPPEARANCE_IMPORTANCE_GAIN * salience,
      ),
      decisive: true,
      evolving: false,
      aba: true,
      matchedEventId: match.eventId,
      matchedStateId: match.stateId,
      interveningEventId: state.eventId,
      interveningStateId: state.stateId,
      reuseStateId: match.stateId,
    })
  }

  private isSceneCut(difference: FaceDescriptorDifference): boolean {
    return (
      difference.compensatedMeanAbsoluteDifference >= this.thresholds.sceneCutCompensatedMad &&
      changedTileFractionAt(difference, this.thresholds.localTileDifference) >=
        this.thresholds.sceneCutChangedTileFraction &&
      difference.histogramDistance >= this.thresholds.sceneCutHistogramDistance
    )
  }

  private updateLocalPending({
    observation,
    localEntry,
  }: {
    observation: FaceObservation
    localEntry: FaceLocalChangeAnalysis
  }): LocalPending {
    const pending = this.localPending
    if (
      pending === null ||
      pending.direction !== localEntry.direction ||
      overlapSize(pending.tiles, localEntry.changedTiles) === 0
    ) {
      return {
        tiles: new Set(localEntry.changedTiles),
        observations: 1,
        firstTimestampMs: observation.timestampMs,
        firstOrdinal: observation.ordinal,
        direction: localEntry.direction,
        maxDifference: localEntry.maxTileDifference,
      }
    }
    return {
      tiles: new Set<number>([...pending.tiles, ...localEntry.changedTiles]),
      observations: pending.observations + 1,
      firstTimestampMs: pending.firstTimestampMs,
      firstOrdinal: pending.firstOrdinal,
      direction: localEntry.direction,
      maxDifference: Math.max(localEntry.maxTileDifference, pending.maxDifference),
    }
  }

  private localEventKind(direction: FaceLocalDirection): FaceEventKind {
    if (direction === 'exit') return FACE_LOCAL_EXIT_KIND
    if (direction === 'entry') return FACE_LOCAL_ENTRY_KIND
    return FACE_LOCAL_CHANGE_KIND
  }

  private localHysteresisDecision(observation: FaceObservation): FaceObservationDecision {
    return this.skipDecision({
      observation,
      reason: 'local-hysteresis',
      gapReason: null,
      segmentId: this.currentSegmentId(),
      pending: 'local',
    })
  }

  private releaseLocalPending({
    observation,
    localRelease,
  }: {
    observation: FaceObservation
    localRelease: FaceLocalChangeAnalysis
  }): FaceObservationDecision | null {
    const pending = this.localPending
    if (pending === null) return null
    if (!localRelease.evidence) {
      this.localPending = null
      return null
    }
    if (
      pending.direction !== localRelease.direction ||
      overlapSize(pending.tiles, localRelease.changedTiles) === 0
    ) {
      this.localPending = null
      return null
    }
    return this.localHysteresisDecision(observation)
  }

  private handleLocalChange({
    observation,
    localEntry,
    localRelease,
  }: {
    observation: FaceObservation
    localEntry: FaceLocalChangeAnalysis
    localRelease: FaceLocalChangeAnalysis
  }): FaceObservationDecision | null {
    const state = this.state
    if (!state) return null
    if (localEntry.evidence) {
      const pending = this.updateLocalPending({ observation, localEntry })
      if (
        localEntry.decisive ||
        pending.observations >= this.thresholds.localPersistenceObservations
      ) {
        this.localPending = null
        const salience = localChangeSalience(localEntry)
        return this.acceptOrMerge({
          input: observation,
          kind: this.localEventKind(localEntry.direction),
          strength: salience,
          importance: roundMetric(
            FACE_LOCAL_IMPORTANCE_BASE + FACE_LOCAL_IMPORTANCE_GAIN * salience,
          ),
          decisive: localEntry.decisive,
          evolving: true,
          localTiles: localEntry.changedTiles,
          localDirection: localEntry.direction,
        })
      }
      this.localPending = pending
      return this.skipDecision({
        observation,
        reason: 'local-pending',
        gapReason: null,
        segmentId: this.currentSegmentId(),
        pending: 'local',
      })
    }
    return this.releaseLocalPending({ observation, localRelease })
  }

  private handleCumulativeChange({
    observation,
    difference,
  }: {
    observation: FaceObservation
    difference: FaceDescriptorDifference
  }): FaceObservationDecision | null {
    const state = this.state
    if (!state) return null
    if (difference.meanAbsoluteDifference >= this.thresholds.cumulativeGlobalMad) {
      this.cumulativeLocalPending = null
      const strength = roundMetric(
        clampUnit(difference.meanAbsoluteDifference / FACE_STRENGTH_LUMA_SCALE),
      )
      return this.acceptOrMerge({
        input: observation,
        kind: 'cumulative-change',
        strength,
        importance: roundMetric(
          FACE_CUMULATIVE_IMPORTANCE_BASE + FACE_CUMULATIVE_IMPORTANCE_GAIN * strength,
        ),
        decisive: true,
        evolving: true,
      })
    }
    const cluster = tileClusterAt({
      previous: state.descriptor,
      current: observation.descriptor,
      threshold: this.thresholds.cumulativeLocalClusterDifference,
    })
    if (cluster.length < this.thresholds.localMinimumAdjacentTiles) {
      this.cumulativeLocalPending = null
      return null
    }
    const compatible =
      this.cumulativeLocalPending !== null &&
      overlapSize(this.cumulativeLocalPending.tiles, cluster) > 0
    const observations =
      compatible && this.cumulativeLocalPending
        ? this.cumulativeLocalPending.observations + 1
        : 1
    if (observations < this.thresholds.cumulativeLocalPersistenceObservations) {
      this.cumulativeLocalPending = { tiles: new Set(cluster), observations }
      return this.skipDecision({
        observation,
        reason: 'cumulative-local-pending',
        gapReason: null,
        segmentId: this.currentSegmentId(),
        pending: 'cumulative-local',
      })
    }
    this.cumulativeLocalPending = null
    const strength = roundMetric(
      clampUnit(
        Math.max(
          difference.meanAbsoluteDifference / FACE_STRENGTH_LUMA_SCALE,
          cluster.length / FACE_LOCAL_CLUSTER_SCALE,
        ),
      ),
    )
    return this.acceptOrMerge({
      input: observation,
      kind: 'cumulative-change',
      strength,
      importance: roundMetric(
        FACE_CUMULATIVE_IMPORTANCE_BASE + FACE_CUMULATIVE_IMPORTANCE_GAIN * strength,
      ),
      decisive: true,
      evolving: true,
    })
  }

  private resolveActiveReference({
    active,
    observation,
  }: {
    active: FaceEventRecord
    observation: FaceObservation
  }): ActiveReference | null {
    if (observation.resolveRetainedReference !== undefined) {
      const resolved = observation.resolveRetainedReference(active.id)
      if (resolved === null || resolved === undefined) return null
      return {
        eventId: active.id,
        descriptor: resolved.descriptor,
        quality: resolved.quality,
        timestampMs: resolved.timestampMs,
        ordinal: resolved.ordinal,
      }
    }
    if (this.activeReference?.eventId === active.id) return this.activeReference
    return {
      eventId: active.id,
      descriptor: active.descriptor,
      quality: active.quality,
      timestampMs: active.startTimestampMs,
      ordinal: active.startOrdinal,
    }
  }

  private isWorthwhileActiveReplacement({
    reference,
    observation,
  }: {
    reference: ActiveReference | null
    observation: FaceObservation
  }): boolean {
    if (reference === null) return true
    if (observation.descriptor.quality > reference.quality + FACE_QUALITY_UPGRADE_MARGIN) {
      return true
    }
    const difference = compareFaceDescriptors(reference.descriptor, observation.descriptor)
    return difference.meanAbsoluteDifference >= this.thresholds.cumulativeGlobalMad
  }

  private mergeActiveEvent({
    active,
    observation,
    strength,
    importance,
  }: {
    active: FaceEventRecord
    observation: FaceObservation
    strength: number
    importance: number
  }): FaceObservationDecision {
    const reference = this.resolveActiveReference({ active, observation })
    const replaceRepresentative = this.isWorthwhileActiveReplacement({
      reference,
      observation,
    })
    const merged = this.extendActiveEvent({
      event: active,
      observation,
      strength: replaceRepresentative ? strength : active.strength,
      importance: replaceRepresentative ? importance : active.importance,
      replaceRepresentative,
    })
    if (!replaceRepresentative) {
      return this.decisionFor({
        observation,
        action: 'merge',
        promote: false,
        reason: 'merged-evolving-event',
        event: merged,
        proposal: null,
        pending: null,
      })
    }
    if (observation.resolveRetainedReference === undefined) {
      this.activeReference = {
        eventId: merged.id,
        descriptor: observation.descriptor,
        quality: observation.descriptor.quality,
        timestampMs: observation.timestampMs,
        ordinal: observation.ordinal,
      }
    } else {
      this.activeReference = null
    }
    const state = this.state
    if (state) {
      const updatedState = Object.freeze({
        ...state,
        descriptor: observation.descriptor,
        quality: observation.descriptor.quality,
        lastTimestampMs: observation.timestampMs,
        lastOrdinal: observation.ordinal,
        eventId: merged.id,
      })
      this.state = updatedState
      this.rememberRunState(updatedState)
    }
    return this.decisionFor({
      observation,
      action: 'merge',
      promote: true,
      reason: 'merged-evolving-event',
      event: merged,
      proposal: this.buildProposal({
        observation,
        event: merged,
        replacesEventId: merged.id,
      }),
      pending: null,
    })
  }

  private activateEvolvingEvent({
    event,
    input,
    previousState,
    localTiles,
    localDirection,
  }: {
    event: FaceEventRecord
    input: FaceObservation
    previousState: FaceCurrentState | null
    localTiles?: readonly number[]
    localDirection?: FaceLocalDirection
  }): void {
    this.activeEventId = event.id
    this.activeReference =
      input.resolveRetainedReference === undefined
        ? {
            eventId: event.id,
            descriptor: input.descriptor,
            quality: input.descriptor.quality,
            timestampMs: input.timestampMs,
            ordinal: input.ordinal,
          }
        : null
    this.activeLocalTiles = localTiles ? new Set(localTiles) : null
    this.activeLocalDirection = localDirection ?? null
    if (
      isLocalEventKind(event.kind) &&
      localTiles !== undefined &&
      isNarrowLocalChange(localTiles.length)
    ) {
      this.narrowLocalBase ??= previousState
      this.narrowLocalNuisance = false
    } else {
      this.clearNarrowLocalState()
    }
  }

  private acceptOrMerge({
    input,
    kind,
    strength,
    importance,
    decisive,
    evolving,
    localTiles,
    localDirection,
  }: {
    input: FaceObservation
    kind: FaceEventKind
    strength: number
    importance: number
    decisive: boolean
    evolving: boolean
    localTiles?: readonly number[]
    localDirection?: FaceLocalDirection
  }): FaceObservationDecision {
    const previousState = this.state
    const active = this.findActiveEvent()
    if (active && this.canMergeIntoActive({ active, kind, localTiles, localDirection })) {
      return this.mergeActiveEvent({
        active,
        observation: input,
        strength,
        importance,
      })
    }
    this.closeActiveEvent()
    const decision = this.appendEvent({
      input,
      kind,
      strength,
      importance,
      decisive,
      evolving,
      gapBefore: false,
      gapReason: null,
    })
    if (!evolving || !decision.event) {
      this.clearNarrowLocalState()
      return decision
    }
    this.activateEvolvingEvent({
      event: decision.event,
      input,
      previousState,
      localTiles,
      localDirection,
    })
    return decision
  }

  private canMergeLocalChange({
    localTiles,
    localDirection,
  }: {
    localTiles?: readonly number[]
    localDirection?: FaceLocalDirection
  }): boolean {
    if (localDirection !== this.activeLocalDirection) return false
    if (localTiles === undefined || this.activeLocalTiles === null) return false
    return overlapSize(this.activeLocalTiles, localTiles) > 0
  }

  private canMergeIntoActive({
    active,
    kind,
    localTiles,
    localDirection,
  }: {
    active: FaceEventRecord
    kind: FaceEventKind
    localTiles?: readonly number[]
    localDirection?: FaceLocalDirection
  }): boolean {
    if (!active.evolving || active.runId !== this.runId) return false
    if (isDecisiveMergeBlockingKind(kind) || isDecisiveMergeBlockingKind(active.kind)) {
      return false
    }
    if (isLocalEventKind(kind)) {
      return this.canMergeLocalEvent({
        activeKind: active.kind,
        localTiles,
        localDirection,
      })
    }
    if (kind === 'sustained-light') return active.kind === 'sustained-light'
    return active.kind === 'cumulative-change' || isLocalEventKind(active.kind)
  }

  private canMergeLocalEvent({
    activeKind,
    localTiles,
    localDirection,
  }: {
    activeKind: FaceEventKind
    localTiles?: readonly number[]
    localDirection?: FaceLocalDirection
  }): boolean {
    if (!isLocalEventKind(activeKind)) return false
    if (!this.canMergeLocalChange({ localTiles, localDirection })) return false
    if (localTiles === undefined || this.activeLocalTiles === null) return true
    return localTiles.length <= this.activeLocalTiles.size * FACE_LOCAL_MERGE_MAX_GROWTH
  }

  private extendActiveEvent({
    event,
    observation,
    strength,
    importance,
    replaceRepresentative,
  }: {
    event: FaceEventRecord
    observation: FaceObservation
    strength: number
    importance: number
    replaceRepresentative: boolean
  }): FaceEventRecord {
    const updated: FaceEventRecord = Object.freeze({
      ...event,
      endTimestampMs: Math.max(event.endTimestampMs, observation.timestampMs),
      endOrdinal: Math.max(event.endOrdinal, observation.ordinal),
      observationCount: event.observationCount + 1,
      strength: Math.max(event.strength, strength),
      importance: Math.max(event.importance, importance),
      quality: replaceRepresentative
        ? observation.descriptor.quality
        : Math.max(event.quality, observation.descriptor.quality),
      descriptor: replaceRepresentative ? observation.descriptor : event.descriptor,
    })
    const index = this.eventList.findIndex((candidate) => candidate.id === event.id)
    if (index >= 0) this.eventList[index] = updated
    this.touchSegmentEnd(updated)
    this.updateBoundaryEvent(updated)
    return updated
  }

  private closeActiveEvent(): void {
    this.activeEventId = null
    this.activeReference = null
    this.activeLocalTiles = null
    this.activeLocalDirection = null
  }

  private buildEventRecord({
    trigger,
    stateId,
    eventId,
    segmentId,
    previousState,
  }: {
    trigger: EventTrigger
    stateId: number
    eventId: number
    segmentId: number
    previousState: FaceCurrentState | null
  }): FaceEventRecord {
    const { input, kind } = trigger
    return Object.freeze({
      id: eventId,
      kind,
      segmentId,
      stateId,
      previousStateId: previousState?.stateId ?? null,
      matchedStateId: trigger.matchedStateId ?? null,
      interveningStateId: trigger.interveningStateId ?? null,
      matchedEventId: trigger.matchedEventId ?? null,
      interveningEventId: trigger.interveningEventId ?? null,
      startTimestampMs: input.timestampMs,
      endTimestampMs: input.timestampMs,
      startOrdinal: input.ordinal,
      endOrdinal: input.ordinal,
      observationCount: 1,
      runId: this.runId,
      regionId: input.regionId ?? null,
      aba: trigger.aba === true,
      uncertain: kind === 'uncertain-change',
      cut: kind === FACE_SCENE_CUT_KIND,
      decisive: trigger.decisive,
      evolving: trigger.evolving,
      gapBefore: trigger.gapBefore === true,
      strength: trigger.strength,
      importance: trigger.importance,
      quality: input.descriptor.quality,
      descriptor: input.descriptor,
    })
  }

  private updateStateAfterEvent({
    trigger,
    record,
    previousState,
    reuseState,
  }: {
    trigger: EventTrigger
    record: FaceEventRecord
    previousState: FaceCurrentState | null
    reuseState: boolean
  }): void {
    if (reuseState && previousState) {
      const base =
        record.kind === FACE_REAPPEARANCE_KIND
          ? this.runStates.get(record.stateId) ?? previousState
          : previousState
      const updated = Object.freeze({
        ...base,
        stateId: record.stateId,
        descriptor: trigger.input.descriptor,
        quality: trigger.input.descriptor.quality,
        lastTimestampMs: trigger.input.timestampMs,
        lastOrdinal: trigger.input.ordinal,
        eventId: record.id,
        eventKind:
          record.kind === FACE_QUALITY_UPGRADE_KIND ? base.eventKind : record.kind,
        distinctContent:
          record.kind === FACE_QUALITY_UPGRADE_KIND
            ? base.distinctContent
            : FACE_CONTENT_DISTINCT_KINDS.has(record.kind),
        runId: this.runId,
      })
      this.state = updated
      this.rememberRunState(updated)
      return
    }
    const created: FaceCurrentState = Object.freeze({
      stateId: record.stateId,
      descriptor: trigger.input.descriptor,
      quality: trigger.input.descriptor.quality,
      firstTimestampMs: trigger.input.timestampMs,
      firstOrdinal: trigger.input.ordinal,
      lastTimestampMs: trigger.input.timestampMs,
      lastOrdinal: trigger.input.ordinal,
      eventId: record.id,
      eventKind: record.kind,
      distinctContent: FACE_CONTENT_DISTINCT_KINDS.has(record.kind),
      runId: this.runId,
    })
    this.state = created
    this.rememberRunState(created)
  }

  private rememberRunState(state: FaceCurrentState): void {
    // WHY: Refresh recency so active/returning states survive bounded history eviction.
    this.runStates.delete(state.stateId)
    this.runStates.set(state.stateId, state)
    while (this.runStates.size > FACE_RUN_STATE_LIMIT) {
      const oldest = this.runStates.keys().next().value
      if (oldest === undefined || oldest === state.stateId) break
      this.runStates.delete(oldest)
      this.removeReappearancePairs(oldest)
    }
  }

  private removeReappearancePairs(stateId: number): void {
    for (const key of [...this.reappearancePairs]) {
      if (key.startsWith(`${stateId}:`) || key.endsWith(`:${stateId}`)) {
        this.reappearancePairs.delete(key)
      }
    }
  }

  private addBoundaryEntryToSegment({
    segment,
    entry,
  }: {
    segment: MutableSegment
    entry: FaceBoundaryEntry
  }): void {
    segment.startEventId ??= entry.eventId
    if (segment.eventCount === 0) {
      segment.startTimestampMs = entry.timestampMs
      segment.endTimestampMs = entry.endTimestampMs
      segment.startOrdinal = entry.ordinal
      segment.endOrdinal = entry.endOrdinal
    } else {
      segment.startTimestampMs = Math.min(segment.startTimestampMs, entry.timestampMs)
      segment.endTimestampMs = Math.max(segment.endTimestampMs, entry.endTimestampMs)
      segment.startOrdinal = Math.min(segment.startOrdinal, entry.ordinal)
      segment.endOrdinal = Math.max(segment.endOrdinal, entry.endOrdinal)
    }
    segment.eventCount += 1
    segment.importance = Math.max(segment.importance, entry.importance)
    if (entry.kind !== FACE_QUALITY_UPGRADE_KIND) segment.usefulEventCount += 1
    if (entry.cut) segment.cutCount += 1
    if (entry.aba) segment.abaCount += 1
    if (
      segment.bestEventId === null ||
      entry.importance > segment.bestImportance ||
      (entry.importance === segment.bestImportance && entry.quality > segment.bestQuality)
    ) {
      segment.bestEventId = entry.eventId
      segment.bestImportance = entry.importance
      segment.bestQuality = entry.quality
    }
  }

  private addEventToSegment({
    event,
    segmentId,
  }: {
    event: FaceEventRecord
    segmentId: number
  }): void {
    const segment = this.segmentList.at(segmentId)
    if (segment === undefined) return
    this.addBoundaryEntryToSegment({ segment, entry: boundaryEntryFromEvent(event) })
  }

  private recordBoundaryEvent(event: FaceEventRecord): void {
    if (this.singleSegment || this.segmentList.length >= this.maxSegments) {
      this.activeBoundary = []
      return
    }
    this.activeBoundary.push(boundaryEntryFromEvent(event))
    const limit = FACE_MAX_EVENTS
    while (this.activeBoundary.length > limit) {
      const qualityIndex = this.activeBoundary.findIndex(
        (entry) => entry.kind === FACE_QUALITY_UPGRADE_KIND,
      )
      if (qualityIndex >= 0) this.activeBoundary.splice(qualityIndex, 1)
      else this.activeBoundary.shift()
    }
  }

  private updateBoundaryEvent(event: FaceEventRecord): void {
    const entry = this.activeBoundary.find((candidate) => candidate.eventId === event.id)
    if (entry === undefined) return
    entry.endTimestampMs = event.endTimestampMs
    entry.endOrdinal = event.endOrdinal
    entry.importance = event.importance
    entry.strength = event.strength
    entry.quality = event.quality
  }

  private touchSegmentEnd(event: FaceEventRecord): void {
    const segment = this.segmentList.at(event.segmentId)
    if (!segment) return
    segment.endTimestampMs = Math.max(segment.endTimestampMs, event.endTimestampMs)
    segment.endOrdinal = Math.max(segment.endOrdinal, event.endOrdinal)
  }

  private findHistoryVictim(record: FaceEventRecord): number {
    let victim: FaceEventRecord | null = null
    for (const event of this.eventList) {
      if (
        event.id === this.activeEventId ||
        event.id === record.id ||
        event.id === this.state?.eventId
      ) {
        continue
      }
      if (victim === null || compareHistoryVictims(event, victim) < 0) victim = event
    }
    if (victim === null) return 0
    return this.eventList.indexOf(victim)
  }

  private admitEventToHistory(record: FaceEventRecord): void {
    if (this.eventList.length <= this.maxEvents) return
    const victimIndex = this.findHistoryVictim(record)
    this.eventList.splice(victimIndex, 1)
    this.droppedEventCount += 1
  }

  private chooseBoundaryIndex(): number {
    const useful = this.activeBoundary.filter(
      (entry) => entry.kind !== FACE_QUALITY_UPGRADE_KIND,
    )
    const candidateEnd = Math.min(FACE_SEGMENT_CANDIDATE_END, useful.length - 1)
    let chosenIndex = -1
    let chosenEntry: FaceBoundaryEntry | null = null
    for (let index = FACE_SEGMENT_CANDIDATE_START; index <= candidateEnd; index++) {
      const entry = useful.at(index)
      if (entry === undefined) continue
      if (chosenEntry === null || compareBoundaryEntries(chosenEntry, entry) > 0) {
        chosenEntry = entry
        chosenIndex = index
      }
    }
    return chosenIndex
  }

  private buildSegmentFromBoundary({
    id,
    startEventId,
    entries,
  }: {
    id: number
    startEventId: number | null
    entries: readonly FaceBoundaryEntry[]
  }): MutableSegment {
    const segment = emptySegment(id)
    segment.startEventId = startEventId
    for (const entry of entries) {
      this.addBoundaryEntryToSegment({ segment, entry })
    }
    return segment
  }

  private splitSegment(chosenIndex: number): void {
    const useful = this.activeBoundary.filter(
      (entry) => entry.kind !== FACE_QUALITY_UPGRADE_KIND,
    )
    const nextUseful = useful.at(chosenIndex + 1)
    if (nextUseful === undefined) return
    const newStartEventId = nextUseful.eventId
    const prefix = this.activeBoundary.filter((entry) => entry.eventId < newStartEventId)
    const suffix = this.activeBoundary.filter((entry) => entry.eventId >= newStartEventId)
    const oldSegmentId = this.segmentList.length - 1
    const oldSegment = this.segmentList.at(oldSegmentId)
    if (oldSegment === undefined) return
    const newSegmentId = this.segmentList.length
    this.segmentList[oldSegmentId] = this.buildSegmentFromBoundary({
      id: oldSegmentId,
      startEventId: oldSegment.startEventId,
      entries: prefix,
    })
    this.segmentList.push(
      this.buildSegmentFromBoundary({
        id: newSegmentId,
        startEventId: newStartEventId,
        entries: suffix,
      }),
    )
    for (let index = 0; index < this.eventList.length; index++) {
      const event = this.eventList.at(index)
      if (event === undefined || event.id < newStartEventId) continue
      if (event.segmentId === oldSegmentId) {
        this.eventList[index] = Object.freeze({ ...event, segmentId: newSegmentId })
      }
    }
    this.activeBoundary = this.segmentList.length < this.maxSegments ? suffix : []
  }

  private maybeSplitSegment(): void {
    if (this.singleSegment || this.segmentList.length >= this.maxSegments) {
      this.activeBoundary = []
      return
    }
    const usefulCount = this.activeBoundary.filter(
      (entry) => entry.kind !== FACE_QUALITY_UPGRADE_KIND,
    ).length
    if (usefulCount < FACE_SEGMENT_SPLIT_THRESHOLD) return
    const chosenIndex = this.chooseBoundaryIndex()
    if (chosenIndex < 0) return
    this.splitSegment(chosenIndex)
  }

  private registerEventRecord({ record, segmentId }: { record: FaceEventRecord; segmentId: number }): void {
    this.eventList.push(record)
    this.admitEventToHistory(record)
    this.addEventToSegment({ event: record, segmentId })
    this.recordBoundaryEvent(record)
    if (record.kind !== FACE_QUALITY_UPGRADE_KIND) this.usefulEventCount += 1
    if (record.kind === FACE_SCENE_CUT_KIND) this.cutEventCount += 1
    if (record.aba) this.abaEventCount += 1
  }

  private appendEvent(trigger: EventTrigger): FaceObservationDecision {
    const { input, kind } = trigger
    if (kind !== FACE_QUALITY_UPGRADE_KIND) {
      this.localPending = null
      this.lightPending = null
      this.cumulativeLocalPending = null
    }
    const previousState = this.state
    const reusedStateId = trigger.reuseStateId ?? null
    const reuseState = reusedStateId !== null
    const stateId = reuseState ? reusedStateId : this.nextStateId++
    const segmentId = this.segmentList.length - 1
    const eventId = this.nextEventId++
    const record = this.buildEventRecord({
      trigger,
      stateId,
      eventId,
      segmentId,
      previousState,
    })
    this.registerEventRecord({ record, segmentId })
    this.updateStateAfterEvent({ trigger, record, previousState, reuseState })
    this.maybeSplitSegment()
    const finalEvent = this.eventList.find((event) => event.id === eventId) ?? record
    const proposal = this.buildProposal({
      observation: input,
      event: finalEvent,
      replacesEventId: trigger.replacesEventId ?? null,
    })
    return this.decisionFor({
      observation: input,
      action: 'promote',
      promote: true,
      reason: kind,
      event: finalEvent,
      proposal,
      pending: null,
      gap: trigger.gapBefore === true,
      gapReason: trigger.gapReason ?? null,
    })
  }

  private buildProposal({
    observation,
    event,
    replacesEventId,
  }: {
    observation: FaceObservation
    event: FaceEventRecord
    replacesEventId: number | null
  }): FaceEventProposal {
    const matched =
      event.matchedEventId === null
        ? undefined
        : this.eventList.find((candidate) => candidate.id === event.matchedEventId)
    return Object.freeze({
      id: `face-proposal-${this.nextProposalId++}`,
      descriptor: observation.descriptor,
      timestampMs: observation.timestampMs,
      ordinal: observation.ordinal,
      importance: event.importance,
      quality: observation.descriptor.quality,
      segmentId: event.segmentId,
      eventId: event.id,
      eventKind: event.kind,
      stateId: event.stateId,
      previousStateId: event.previousStateId,
      aba: event.aba,
      matchedEventId: event.matchedEventId,
      matchedStateId: event.matchedStateId,
      matchedTimestampMs: matched?.startTimestampMs ?? null,
      matchedOrdinal: matched?.startOrdinal ?? null,
      interveningEventId: event.interveningEventId,
      interveningStateId: event.interveningStateId,
      replacesEventId,
    })
  }

  private currentSegmentId(): number {
    return this.segmentList.length - 1
  }

  private decisionFor({
    observation,
    action,
    promote,
    reason,
    event,
    proposal,
    pending,
    gap = false,
    gapReason = null,
  }: {
    observation: FaceObservation
    action: FaceObservationAction
    promote: boolean
    reason: string
    event: FaceEventRecord | null
    proposal: FaceEventProposal | null
    pending: FaceObservationDecision['pending']
    gap?: boolean
    gapReason?: FaceGapReason | null
  }): FaceObservationDecision {
    const eventFields = eventDecisionFields(event, this.currentSegmentId())
    return Object.freeze({
      action,
      promote,
      reason,
      ...eventFields,
      proposal,
      gap,
      gapReason,
      pending,
      timestampMs: observation.timestampMs,
      ordinal: observation.ordinal,
    })
  }

  private skipDecision({
    observation,
    reason,
    gapReason,
    segmentId,
    pending = null,
  }: {
    observation: FaceObservation
    reason: string
    gapReason: FaceGapReason | null
    segmentId: number
    pending?: FaceObservationDecision['pending']
  }): FaceObservationDecision {
    return Object.freeze({
      action: pending ? 'pending' : 'skip',
      promote: false,
      reason,
      eventId: null,
      event: null,
      proposal: null,
      segmentId,
      importance: 0,
      aba: false,
      gap: gapReason !== null,
      gapReason,
      pending,
      timestampMs: observation.timestampMs,
      ordinal: observation.ordinal,
    })
  }
}

export function createFaceEventDetector(
  options: FaceEventDetectorOptions = {},
): FaceEventDetector {
  return new FaceEventDetector(options)
}

export const createFaceEventTracker = createFaceEventDetector
