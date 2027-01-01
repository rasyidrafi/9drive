import sharp from 'sharp'
import { gifFrameInput, parseGif, RESTORE_PREVIOUS } from './animation-gif.js'
import { type Bounds, checkAbort, invalid, OPAQUE_ALPHA, PROBE_INTERVAL, RGB_CHANNELS, RGBA, rowOffset, SHARP_TIMEOUT_SECONDS, validatePixels, yieldAfterAbortCheck } from './animation-guards.js'
import { webpFrameInput } from './webp-frame-input.js'
import { convertIcc, iccPngChunk, parseWebp } from './animation-webp.js'
import {
  createFaceEventDetector,
  describeFaceFrame,
  type FaceDescriptor,
  type FaceEventDetector,
  type FaceObservationDecision,
} from './face-events.js'
import { createFaceReservoir, type FaceReservoir, type FaceRetainedCandidate } from './face-reservoir.js'
import { sequenceFrames } from './sequence.js'
import { MAX_INPUT_PIXELS } from './still.js'
import { adaptiveFaceIccReserveUnits, adaptiveFaceMaxCandidates, adaptiveFaceMaxDecodedPixels, limitAdaptiveTargets,
  maxAnimationFrames, maxDecodedPixels, maxImageBytes, planAdaptiveTargets, planFaceSamplingBudget, planTimeline,
  previewEdge } from './timeline.js'
import type { FaceSamplingMode, Frame, FrameFaceSamplingMetadata } from './types.js'

const BACKGROUND = 2
const DISPOSAL_MODES = new Set([BACKGROUND, RESTORE_PREVIOUS])
const PAINT_INTERVAL_BYTES = 0x40000
const RGBA_LE_ALPHA_SHIFT = 24
const LARGE_EDGE = 1536
const CHANGE_GRID_INTERVAL = 5
const CHANGE_SAMPLE_YIELD_MASK = 0x3fff
const CHANGE_GREEN_WEIGHT = 2
const CHANGE_SCORE_DIVISOR = 1020
const RED_CHANNEL_OFFSET = 0
const GREEN_CHANNEL_OFFSET = 1
const BLUE_CHANNEL_OFFSET = RGB_CHANNELS - 1
// WHY: Leave time for scoring, encoding and cleanup before the caller's deadline.
const SAMPLING_TIME_MS = 35_000
const ANIMATION_REGION_ID = 'animation'
const FACE_SAMPLING_EVENTS_V1: FaceSamplingMode = 'events-v1'

export type DeltaFrame = Bounds & { left: number; top: number; start: number; duration: number;
  disposal: number; blend: boolean; transparent: boolean; transparentIndex: number; image: Buffer }
type Cycle = Bounds & { frames: DeltaFrame[]; count: number; duration: number; transparent: boolean }
export type GifAnimation = Cycle & { kind: 'gif'; gifHeader: Buffer; gifPalette: Buffer; background: Buffer }
export type WebpAnimation = Cycle & { kind: 'webp'; icc?: Buffer; orientation?: number }
type Animation = GifAnimation | WebpAnimation
export type Render = { animation: Animation; canvas: Buffer; signal: AbortSignal; stopAt: number;
  profile?: Buffer; options?: AnimationOptions; edge?: number; timelineDuration?: number }

async function paint({ animation, canvas, signal }: Render, { frame, pixels }: { frame: DeltaFrame; pixels: Buffer }): Promise<void> {
  const replace = animation.kind === 'webp' && !frame.blend
  const source = new DataView(pixels.buffer, pixels.byteOffset, pixels.byteLength)
  const target = new DataView(canvas.buffer, canvas.byteOffset, canvas.byteLength)
  for (let row = 0; row < frame.height; row++) {
    let dst = rowOffset(frame, { row, width: animation.width })
    let src = row * frame.width * RGBA
    const end = src + frame.width * RGBA
    for (; src < end; src += RGBA, dst += RGBA) {
      // WHY: Even a single wide row must yield.
      if ((src & (PAINT_INTERVAL_BYTES - 1)) === 0) await yieldAfterAbortCheck(signal)
      const rgba = source.getUint32(src, true)
      const alpha = rgba >>> RGBA_LE_ALPHA_SHIFT
      if (replace || alpha === OPAQUE_ALPHA) target.setUint32(dst, rgba, true)
      else if (alpha !== 0) blendPixel(canvas, { dst, pixels, src, alpha })
    }
  }
}

// WHY: Use libwebp's straight-alpha integer weighting, before ICC conversion.
function blendPixel(canvas: Buffer, { dst, pixels, src, alpha }: { dst: number; pixels: Buffer; src: number; alpha: number }): void {
  const destAlpha = Math.floor(canvas[dst + RGB_CHANNELS] * (OPAQUE_ALPHA - alpha) / OPAQUE_ALPHA)
  const outAlpha = alpha + destAlpha
  for (let channel = 0; channel < RGB_CHANNELS; channel++) {
    canvas[dst + channel] = Math.floor((pixels[src + channel] * alpha + canvas[dst + channel] * destAlpha) / outAlpha)
  }
  canvas[dst + RGB_CHANNELS] = outAlpha
}

async function rectangle({ canvas, animation, signal }: Render, frame: DeltaFrame): Promise<Buffer> {
  const rowBytes = frame.width * RGBA
  if (frame.width === animation.width) {
    const at = frame.top * rowBytes
    return Buffer.from(canvas.subarray(at, at + rowBytes * frame.height))
  }
  const saved = Buffer.allocUnsafe(rowBytes * frame.height)
  for (let row = 0; row < frame.height; row++) {
    if ((row & (PROBE_INTERVAL - 1)) === 0) await yieldAfterAbortCheck(signal)
    const at = rowOffset(frame, { row, width: animation.width })
    canvas.copy(saved, row * rowBytes, at, at + rowBytes)
  }
  return saved
}

async function dispose({ canvas, animation, signal }: Render, { frame, saved }: { frame: DeltaFrame; saved?: Buffer }): Promise<void> {
  if (!DISPOSAL_MODES.has(frame.disposal)) return
  const rowBytes = frame.width * RGBA
  const color = disposalColor(animation, frame)
  const restore = frame.disposal === RESTORE_PREVIOUS ? saved ?? invalid() : undefined
  if (frame.width === animation.width) {
    const at = frame.top * rowBytes
    disposeFullRows(canvas, { restore, color, at, end: at + frame.height * rowBytes })
    return
  }
  const fill = restore ? undefined : Buffer.alloc(rowBytes, color)
  for (let row = 0; row < frame.height; row++) {
    if ((row & (PROBE_INTERVAL - 1)) === 0) await yieldAfterAbortCheck(signal)
    const at = rowOffset(frame, { row, width: animation.width })
    if (fill) fill.copy(canvas, at)
    else restore?.copy(canvas, at, row * rowBytes, (row + 1) * rowBytes)
  }
}

function disposalColor(animation: Animation, frame: DeltaFrame): Buffer {
  return animation.kind === 'gif' && !frame.transparent ? animation.background : Buffer.alloc(RGBA)
}

function disposeFullRows(canvas: Buffer, { restore, color, at, end }: { restore?: Buffer; color: Buffer; at: number; end: number }): void {
  if (restore) restore.copy(canvas, at)
  else canvas.fill(color, at, end)
}

// WHY: Orientation applies to the logical canvas; Sharp flips before rotating.
function orient(pipeline: sharp.Sharp, orientation: number | undefined): sharp.Sharp {
  const exif = { mirror: 2, halfTurn: 3, flip: 4, transpose: 5, clockwise: 6, transverse: 7, counterclockwise: 8 }
  const rotation = { clockwise: 90, half: 180, counterclockwise: 270 }
  switch (orientation) {
    case undefined: return pipeline
    case exif.mirror: return pipeline.flop()
    case exif.halfTurn: return pipeline.rotate(rotation.half)
    case exif.flip: return pipeline.flip()
    case exif.transpose: return pipeline.flip().rotate(rotation.clockwise)
    case exif.clockwise: return pipeline.rotate(rotation.clockwise)
    case exif.transverse: return pipeline.flop().rotate(rotation.clockwise)
    case exif.counterclockwise: return pipeline.rotate(rotation.counterclockwise)
    default: return pipeline
  }
}

async function renderFullFrame(render: Render, frame: DeltaFrame): Promise<Frame> {
  const { canvas, animation, profile, options } = render
  const edge = render.edge ?? (options?.edge === LARGE_EDGE ? LARGE_EDGE : previewEdge)
  const pixels = profile ? await convertIcc(render, profile) : canvas
  const pipeline = sharp(pixels, { raw: { width: animation.width, height: animation.height, channels: RGBA },
    limitInputPixels: MAX_INPUT_PIXELS })
  const { data, info } = await orient(pipeline, animation.kind === 'webp' ? animation.orientation : undefined)
    .resize(edge, edge, { fit: 'inside', withoutEnlargement: true }).toColourspace('srgb').ensureAlpha().raw()
    .timeout({ seconds: SHARP_TIMEOUT_SECONDS }).toBuffer({ resolveWithObject: true })
  if (info.width > edge || info.height > edge) invalid()
  validatePixels({ data, info }, info)
  return { rgba: data, width: info.width, height: info.height,
    time: frame.start / (render.timelineDuration ?? animation.duration), timestampMs: frame.start }
}

function targetBudget(animation: Animation, { hasProfile, enlarged = hasProfile }: {
  hasProfile: boolean; enlarged?: boolean
}): { reachable: number; pixelUnits: number } {
  // WHY: Charge each delta a full canvas to bound native decode and compositing work.
  // WHY: Face sampling treats animations like videos (enlarged budget, no
  // WHY: short image-style frame cap); ICC reserve stays profile-bound.
  const pixelBudget = enlarged ? adaptiveFaceMaxDecodedPixels : maxDecodedPixels
  const pixelUnits = Math.floor(pixelBudget / (animation.width * animation.height))
  const reserve = hasProfile ? adaptiveFaceIccReserveUnits(pixelUnits) : 0
  const reachable = enlarged
    ? Math.min(animation.frames.length, pixelUnits - reserve)
    : Math.min(animation.frames.length, maxAnimationFrames, pixelUnits - reserve)
  if (reachable === 0) invalid()
  return { reachable, pixelUnits }
}

function targets(animation: Animation, hasProfile: boolean): Set<number> {
  const { reachable, pixelUnits } = targetBudget(animation, { hasProfile })
  const wanted = new Set(planTimeline({ frames: animation.frames, duration: animation.duration, limit: reachable }))
  const count = pixelUnits - reachable
  if (!hasProfile || wanted.size <= count) return wanted
  // WHY: Keep timeline endpoints without charging extra decodes.
  const choices = [...wanted].sort((left, right) => left - right)
  return new Set(Array.from({ length: count }, (_unused, index) =>
    choices[count === 1 ? 0 : Math.round(index * (choices.length - 1) / (count - 1))]))
}

type AdaptivePlan = { anchors: Set<number>; reachable: number; duration: number; changeSlots: number }

function adaptivePlan(animation: Animation, hasProfile: boolean): AdaptivePlan {
  const { reachable } = targetBudget(animation, { hasProfile, enlarged: true })
  const timeline = planAdaptiveTargets({ frames: animation.frames })
  if (timeline.anchors.length === 0 || timeline.duration <= 0) invalid()
  const anchors = limitAdaptiveTargets(timeline.anchors, adaptiveFaceMaxCandidates)
  if (anchors.length === 0) invalid()
  return { anchors: new Set(anchors), reachable, duration: timeline.duration,
    changeSlots: Math.max(0, adaptiveFaceMaxCandidates - anchors.length) }
}

type ChangeCandidate = { index: number; score: number; frame: Frame }

function changeGridSize(dimension: number): { start: number; count: number } {
  const start = Math.min(2, dimension - 1)
  return { start, count: Math.floor((dimension - 1 - start) / CHANGE_GRID_INTERVAL) + 1 }
}

async function scoreDisplayedChange({ render, previous, current, initialized }: {
  render: Render; previous: Uint32Array; current: Uint32Array; initialized: boolean
}): Promise<number> {
  const { canvas, animation, signal } = render
  const xAxis = changeGridSize(animation.width)
  const yAxis = changeGridSize(animation.height)
  const pixels = new DataView(canvas.buffer, canvas.byteOffset, canvas.byteLength)
  let score = 0
  let sample = 0
  for (let row = yAxis.start; row < animation.height; row += CHANGE_GRID_INTERVAL) {
    for (let column = xAxis.start; column < animation.width; column += CHANGE_GRID_INTERVAL) {
      if ((sample & CHANGE_SAMPLE_YIELD_MASK) === 0) await yieldAfterAbortCheck(signal)
      const at = (row * animation.width + column) * RGBA
      const value = (pixels.getUint8(at + RED_CHANNEL_OFFSET) + CHANGE_GREEN_WEIGHT * pixels.getUint8(at + GREEN_CHANNEL_OFFSET) +
        pixels.getUint8(at + BLUE_CHANNEL_OFFSET)) * pixels.getUint8(at + RGB_CHANNELS)
      current.fill(value, sample, sample + 1)
      const preceding = previous.at(sample)
      if (initialized && preceding !== undefined) score += Math.abs(value - preceding)
      sample++
    }
  }
  return score / CHANGE_SCORE_DIVISOR
}

function compareChangeCandidates(left: ChangeCandidate, right: ChangeCandidate): number {
  return right.score - left.score || left.index - right.index
}

function shouldRetainChange({ index, score, candidates, limit }: {
  index: number; score: number; candidates: ChangeCandidate[]; limit: number
}): boolean {
  if (score <= 0 || limit <= 0 || candidates.length < limit) return score > 0 && limit > 0
  const worst = candidates.at(-1)
  return worst !== undefined && (score > worst.score || (score === worst.score && index < worst.index))
}

function isBudgetExhaustion(error: unknown): boolean {
  return error instanceof Error && /animation budget|animation decode timed out|timeout/i.test(error.message)
}

async function decodeAdaptiveFrames(render: Render, plan: AdaptivePlan): Promise<Frame[]> {
  const state = createAdaptiveDecodeState(render, plan)

  for (let index = 0; index < plan.reachable; index++) {
    if (!withinDeadline(render)) break
    if (await decodeAdaptiveStep({ render, plan, state, index })) break
  }

  checkAbort(render.signal)
  const frames = [...state.anchors.values()]
  frames.push(...state.changes.map(({ frame }) => frame))
  frames.sort((left, right) => left.timestampMs - right.timestampMs)
  return completeFrames(frames, render.signal)
}

type AdaptiveDecodeState = {
  anchors: Map<number, Frame>
  changes: ChangeCandidate[]
  previous: Uint32Array
  current: Uint32Array
  initialized: boolean
}

function createAdaptiveDecodeState(render: Render, plan: AdaptivePlan): AdaptiveDecodeState {
  const xAxis = changeGridSize(render.animation.width)
  const yAxis = changeGridSize(render.animation.height)
  const gridSize = plan.changeSlots > 0 ? xAxis.count * yAxis.count : 0
  const previous = new Uint32Array(gridSize)
  return { anchors: new Map(), changes: [], previous, current: new Uint32Array(previous.length), initialized: false }
}

async function decodeAdaptiveStep({ render, plan, state, index }: {
  render: Render; plan: AdaptivePlan; state: AdaptiveDecodeState; index: number
}): Promise<boolean> {
  const frame = render.animation.frames.at(index) ?? invalid()
  const { data, info } = await decodeDelta(render.animation, frame)
  checkAbort(render.signal)
  validatePixels({ data, info }, frame)
  const hasNext = index < plan.reachable - 1
  const saved = frame.disposal === RESTORE_PREVIOUS && hasNext ? await rectangle(render, frame) : undefined
  await paint(render, { frame, pixels: data })
  checkAbort(render.signal)

  const score = plan.changeSlots > 0 ? await scoreAdaptiveDisplay(render, state) : 0
  if (await retainAdaptiveSnapshot({ render, plan, state, index, frame, score })) return true
  if (hasNext) await dispose(render, { frame, saved })
  return false
}

async function scoreAdaptiveDisplay(render: Render, state: AdaptiveDecodeState): Promise<number> {
  const score = await scoreDisplayedChange({ render, previous: state.previous, current: state.current,
    initialized: state.initialized })
  const preceding = state.previous
  state.previous = state.current
  state.current = preceding
  state.initialized = true
  return score
}

async function retainAdaptiveSnapshot({ render, plan, state, index, frame, score }: {
  render: Render; plan: AdaptivePlan; state: AdaptiveDecodeState; index: number; frame: DeltaFrame; score: number
}): Promise<boolean> {
  const isAnchor = plan.anchors.has(index)
  if (!isAnchor && !shouldRetainChange({ index, score, candidates: state.changes, limit: plan.changeSlots })) return false
  try {
    const snapshot = await renderFullFrame(render, frame)
    if (isAnchor) state.anchors.set(index, snapshot)
    else {
      state.changes.push({ index, score, frame: snapshot })
      state.changes.sort(compareChangeCandidates)
      if (state.changes.length > plan.changeSlots) state.changes.pop()
    }
    return false
  } catch (error) {
    const hasSnapshot = state.anchors.size + state.changes.length > 0
    if (!isBudgetExhaustion(error) || render.options?.requireComplete || !hasSnapshot) throw error
    return true
  }
}

export type FaceSamplingReport = Readonly<{
  mode: FaceSamplingMode
  parsed: number
  retained: number
  reachable: number
  observed: number
  promotions: number
  failedPromotions: number
  blockedPromotions: number
  iccConversions: number
  iccRenderBudget: number
  fallback: boolean
}>

type EventSamplingPlan = {
  parsed: number
  retained: number
  reachable: number
  duration: number
  iccRenderBudget: number
}

type EventSamplingCounters = {
  observed: number
  promotions: number
  failedPromotions: number
  blockedPromotions: number
  iccConversions: number
  fallback: boolean
}

function resolveFaceSamplingMode(options?: AnimationOptions): FaceSamplingMode | undefined {
  const mode: unknown = options?.faceSampling
  if (mode === undefined) return undefined
  if (mode !== FACE_SAMPLING_EVENTS_V1) throw new Error('Unknown face sampling mode')
  if (options?.adaptiveFace !== true) {
    throw new Error('Face sampling mode requires adaptive face sampling')
  }
  return FACE_SAMPLING_EVENTS_V1
}

function planEventSampling(animation: Animation, hasProfile: boolean): EventSamplingPlan {
  const parsed = animation.count
  const retained = animation.frames.length
  if (retained === 0) invalid()
  const last = animation.frames.at(-1) ?? invalid()
  if (!Number.isFinite(last.start) || !Number.isFinite(last.duration) || last.duration <= 0) invalid()
  const duration = last.start + last.duration
  if (!Number.isFinite(duration) || duration <= 0) invalid()
  const budget = planFaceSamplingBudget({
    frameCount: retained,
    pixelCount: animation.width * animation.height,
    hasProfile,
  })
  if (budget.reachable <= 0) invalid()
  return {
    parsed,
    retained,
    reachable: budget.reachable,
    duration,
    iccRenderBudget: budget.iccRenderBudget,
  }
}

function committedMetadata({
  candidate,
  decision,
  frame,
  ordinal,
  detector,
}: {
  candidate: FaceRetainedCandidate<Frame>
  decision: FaceObservationDecision
  frame: DeltaFrame
  ordinal: number
  detector: FaceEventDetector
}): FrameFaceSamplingMetadata {
  const segmentId = candidate.eventId === null
    ? candidate.segmentId
    : detector.segmentForEvent(candidate.eventId)
  return Object.freeze({
    mode: FACE_SAMPLING_EVENTS_V1,
    candidateId: candidate.id,
    ordinal,
    timestampMs: frame.start,
    durationMs: frame.duration,
    regionId: ANIMATION_REGION_ID,
    action: decision.action,
    reason: decision.reason,
    importance: candidate.importance,
    quality: candidate.quality,
    descriptor: candidate.descriptor,
    eventId: candidate.eventId,
    eventKind: candidate.eventKind,
    stateId: candidate.stateId,
    previousStateId: candidate.previousStateId,
    segmentId,
    aba: candidate.aba,
    matchedEventId: candidate.matchedEventId,
    matchedStateId: candidate.matchedStateId,
    matchedTimestampMs: candidate.matchedTimestampMs,
    matchedOrdinal: candidate.matchedOrdinal,
    interveningEventId: candidate.interveningEventId,
    interveningStateId: candidate.interveningStateId,
    replacesEventId: candidate.replacesEventId,
    promoted: true,
    fallback: false,
  })
}

function fallbackMetadata({
  frame,
  ordinal,
  decision,
  segmentId,
  descriptor,
}: {
  frame: DeltaFrame
  ordinal: number
  decision: FaceObservationDecision | null
  segmentId: number
  descriptor: FaceDescriptor
}): FrameFaceSamplingMetadata {
  return Object.freeze({
    mode: FACE_SAMPLING_EVENTS_V1,
    candidateId: null,
    ordinal,
    timestampMs: frame.start,
    durationMs: frame.duration,
    regionId: ANIMATION_REGION_ID,
    action: 'skip',
    reason: decision?.reason ?? 'fallback',
    importance: 0,
    quality: 0,
    descriptor,
    eventId: null,
    eventKind: null,
    stateId: null,
    previousStateId: null,
    segmentId,
    aba: false,
    matchedEventId: null,
    matchedStateId: null,
    matchedTimestampMs: null,
    matchedOrdinal: null,
    interveningEventId: null,
    interveningStateId: null,
    replacesEventId: null,
    promoted: false,
    fallback: true,
  })
}

async function describeFaceDisplay(render: Render): Promise<FaceDescriptor> {
  checkAbort(render.signal)
  await yieldAfterAbortCheck(render.signal)
  const descriptor = describeFaceFrame({
    rgba: render.canvas,
    width: render.animation.width,
    height: render.animation.height,
  })
  checkAbort(render.signal)
  return descriptor
}

function consumeIccRender({
  hasProfile,
  plan,
  counters,
}: {
  hasProfile: boolean
  plan: EventSamplingPlan
  counters: EventSamplingCounters
}): boolean {
  if (!hasProfile) return true
  if (counters.iccConversions >= plan.iccRenderBudget) return false
  counters.iccConversions += 1
  return true
}

function handlePromotionFailure({
  render,
  reservoir,
  token,
  counters,
  error,
}: {
  render: Render
  reservoir: FaceReservoir<Frame>
  token: string
  counters: EventSamplingCounters
  error: unknown
}): boolean {
  reservoir.abort(token)
  counters.failedPromotions += 1
  if (render.options?.requireComplete) throw error
  if (isBudgetExhaustion(error) && reservoir.retainedCount > 0) return true
  throw error
}

async function commitEventPromotion({
  render,
  detector,
  reservoir,
  decision,
  frame,
  ordinal,
  token,
  counters,
}: {
  render: Render
  detector: FaceEventDetector
  reservoir: FaceReservoir<Frame>
  decision: FaceObservationDecision
  frame: DeltaFrame
  ordinal: number
  token: string
  counters: EventSamplingCounters
}): Promise<boolean> {
  try {
    const snapshot = await renderFullFrame(render, frame)
    checkAbort(render.signal)
    const candidate = reservoir.commit(token, snapshot)
    snapshot.faceSampling = committedMetadata({ candidate, decision, frame, ordinal, detector })
    counters.promotions += 1
    return false
  } catch (error) {
    return handlePromotionFailure({ render, reservoir, token, counters, error })
  }
}

async function promoteEventObservation({
  render,
  plan,
  hasProfile,
  detector,
  reservoir,
  decision,
  frame,
  ordinal,
  counters,
}: {
  render: Render
  plan: EventSamplingPlan
  hasProfile: boolean
  detector: FaceEventDetector
  reservoir: FaceReservoir<Frame>
  decision: FaceObservationDecision
  frame: DeltaFrame
  ordinal: number
  counters: EventSamplingCounters
}): Promise<boolean> {
  if (!decision.promote || decision.proposal === null) return false
  const proposal = decision.proposal
  const admission = reservoir.admit(proposal)
  if (!admission.promote || admission.token === null) return false
  if (!consumeIccRender({ hasProfile, plan, counters })) {
    reservoir.abort(admission.token)
    counters.blockedPromotions += 1
    return false
  }
  return await commitEventPromotion({
    render,
    detector,
    reservoir,
    decision,
    frame,
    ordinal,
    token: admission.token,
    counters,
  })
}

function collectEventFrames({
  reservoir,
  detector,
}: {
  reservoir: FaceReservoir<Frame>
  detector: FaceEventDetector
}): Frame[] {
  return [...reservoir.retained]
    .sort((left, right) => left.timestampMs - right.timestampMs || left.ordinal - right.ordinal)
    .map((candidate) => {
      const frame = candidate.payload
      const metadata = frame.faceSampling
      if (!metadata) return frame
      const segmentId = candidate.eventId === null
        ? candidate.segmentId
        : detector.segmentForEvent(candidate.eventId)
      if (segmentId === metadata.segmentId) return frame
      return { ...frame, faceSampling: Object.freeze({ ...metadata, segmentId }) }
    })
}

async function renderFallbackEventFrame({
  render,
  plan,
  hasProfile,
  lastPainted,
  lastDecision,
  lastDescriptor,
  detector,
  counters,
}: {
  render: Render
  plan: EventSamplingPlan
  hasProfile: boolean
  lastPainted: { frame: DeltaFrame; ordinal: number } | null
  lastDecision: FaceObservationDecision | null
  lastDescriptor: FaceDescriptor | null
  detector: FaceEventDetector
  counters: EventSamplingCounters
}): Promise<Frame> {
  if (lastPainted === null) invalid()
  if (hasProfile && counters.iccConversions >= plan.iccRenderBudget) invalid()
  // WHY: Never render a fallback after the sampling deadline; report the partial observation only.
  if (!withinDeadline(render)) invalid()
  if (hasProfile) counters.iccConversions += 1
  const snapshot = await renderFullFrame(render, lastPainted.frame)
  checkAbort(render.signal)
  counters.fallback = true
  return {
    ...snapshot,
    faceSampling: fallbackMetadata({
      frame: lastPainted.frame,
      ordinal: lastPainted.ordinal,
      decision: lastDecision,
      descriptor: lastDescriptor ?? invalid(),
      segmentId: detector.segments.at(-1)?.id ?? 0,
    }),
  }
}

type EventSamplingState = {
  lastPainted: { frame: DeltaFrame; ordinal: number } | null
  lastDecision: FaceObservationDecision | null
  lastDescriptor: FaceDescriptor | null
  pendingDispose: (() => Promise<void>) | null
}

function emptyEventSamplingCounters(): EventSamplingCounters {
  return {
    observed: 0,
    promotions: 0,
    failedPromotions: 0,
    blockedPromotions: 0,
    iccConversions: 0,
    fallback: false,
  }
}

function buildFaceSamplingReport(
  plan: EventSamplingPlan,
  counters: EventSamplingCounters,
): FaceSamplingReport {
  return Object.freeze({
    mode: FACE_SAMPLING_EVENTS_V1,
    parsed: plan.parsed,
    retained: plan.retained,
    reachable: plan.reachable,
    observed: counters.observed,
    promotions: counters.promotions,
    failedPromotions: counters.failedPromotions,
    blockedPromotions: counters.blockedPromotions,
    iccConversions: counters.iccConversions,
    iccRenderBudget: plan.iccRenderBudget,
    fallback: counters.fallback,
  })
}

async function observeEventDisplay({
  render,
  plan,
  detector,
  reservoir,
  counters,
  index,
}: {
  render: Render
  plan: EventSamplingPlan
  detector: FaceEventDetector
  reservoir: FaceReservoir<Frame>
  counters: EventSamplingCounters
  index: number
}): Promise<{ frame: DeltaFrame; decision: FaceObservationDecision; descriptor: FaceDescriptor; saved?: Buffer }> {
  const frame = render.animation.frames.at(index) ?? invalid()
  const { data, info } = await decodeDelta(render.animation, frame)
  checkAbort(render.signal)
  validatePixels({ data, info }, frame)
  const hasNext = index < plan.reachable - 1
  const saved = frame.disposal === RESTORE_PREVIOUS && hasNext ? await rectangle(render, frame) : undefined
  await paint(render, { frame, pixels: data })
  checkAbort(render.signal)
  const descriptor = await describeFaceDisplay(render)
  const decision = detector.observe({
    descriptor,
    timestampMs: frame.start,
    ordinal: index,
    regionId: ANIMATION_REGION_ID,
    durationMs: frame.duration,
    resolveRetainedReference: (occurrenceId) => reservoir.retainedReferenceFor(occurrenceId),
  })
  counters.observed += 1
  return { frame, decision, descriptor, saved }
}

async function disposePendingEventDisplay(state: EventSamplingState): Promise<void> {
  const pending = state.pendingDispose
  if (pending === null) return
  state.pendingDispose = null
  await pending()
}

function scheduleEventDispose({
  render,
  state,
  frame,
  saved,
  hasNext,
}: {
  render: Render
  state: EventSamplingState
  frame: DeltaFrame
  saved?: Buffer
  hasNext: boolean
}): void {
  if (!hasNext) return
  state.pendingDispose = async () => {
    await dispose(render, { frame, saved })
  }
}

async function decodeEventDisplays({
  render,
  plan,
  hasProfile,
  detector,
  reservoir,
  counters,
  state,
}: {
  render: Render
  plan: EventSamplingPlan
  hasProfile: boolean
  detector: FaceEventDetector
  reservoir: FaceReservoir<Frame>
  counters: EventSamplingCounters
  state: EventSamplingState
}): Promise<void> {
  for (let index = 0; index < plan.reachable; index++) {
    if (!withinDeadline(render)) break
    await disposePendingEventDisplay(state)
    const display = await observeEventDisplay({ render, plan, detector, reservoir, counters, index })
    state.lastPainted = { frame: display.frame, ordinal: index }
    state.lastDecision = display.decision
    state.lastDescriptor = display.descriptor
    const stop = await promoteEventObservation({
      render,
      plan,
      hasProfile,
      detector,
      reservoir,
      decision: display.decision,
      frame: display.frame,
      ordinal: index,
      counters,
    })
    if (stop) break
    scheduleEventDispose({
      render,
      state,
      frame: display.frame,
      saved: display.saved,
      hasNext: index < plan.reachable - 1,
    })
  }
}

async function decodeEventFrames(render: Render, plan: EventSamplingPlan): Promise<Frame[]> {
  const hasProfile = render.profile !== undefined
  const detector = createFaceEventDetector({ maxAdjacencyGapMs: Number.POSITIVE_INFINITY })
  const reservoir = createFaceReservoir<Frame>({
    limit: adaptiveFaceMaxCandidates,
    resolveSegment: (eventId) => detector.segmentForEvent(eventId),
  })
  const counters = emptyEventSamplingCounters()
  const state: EventSamplingState = {
    lastPainted: null,
    lastDecision: null,
    lastDescriptor: null,
    pendingDispose: null,
  }

  try {
    await decodeEventDisplays({ render, plan, hasProfile, detector, reservoir, counters, state })
    checkAbort(render.signal)
    const frames = collectEventFrames({ reservoir, detector })
    if (frames.length === 0) {
      frames.push(await renderFallbackEventFrame({
        render,
        plan,
        hasProfile,
        lastPainted: state.lastPainted,
        lastDecision: state.lastDecision,
        lastDescriptor: state.lastDescriptor,
        detector,
        counters,
      }))
    }
    return completeFrames(frames, render.signal)
  } finally {
    render.options?.onFaceSamplingReport?.(buildFaceSamplingReport(plan, counters))
  }
}

async function decodeFrames(render: Render, wanted: Set<number>): Promise<Frame[]> {
  const { animation, signal } = render
  const lastWanted = Math.max(...wanted)
  const result: Frame[] = []
  for (let index = 0; index <= lastWanted && withinDeadline(render); index++) {
    try {
      const frame = animation.frames.at(index) ?? invalid()
      const { data, info } = await decodeDelta(animation, frame)
      checkAbort(signal)
      validatePixels({ data, info }, frame)
      const hasNext = index < lastWanted
      const saved = frame.disposal === RESTORE_PREVIOUS && hasNext ? await rectangle(render, frame) : undefined
      await paint(render, { frame, pixels: data })
      checkAbort(signal)
      if (wanted.has(index)) {
        result.push(await renderFullFrame(render, frame))
        checkAbort(signal)
      }
      if (hasNext) await dispose(render, { frame, saved })
    } catch (error) {
      allowPartial(render, { error, hasOpening: result.length > 0 })
      break
    }
  }
  return completeFrames(result, signal)
}

function completeFrames(frames: Frame[], signal: AbortSignal): Frame[] {
  checkAbort(signal)
  if (frames.length === 0) invalid()
  return frames
}

function withinDeadline({ signal, stopAt, options }: Render): boolean {
  checkAbort(signal)
  if (performance.now() >= stopAt) {
    if (options?.requireComplete) invalid()
    return false
  }
  return true
}

function decodeDelta(animation: Animation, frame: DeltaFrame) {
  const input = animation.kind === 'gif' ? gifFrameInput(animation, frame) : webpFrameInput(frame)
  return sharp(input, { pages: 1, limitInputPixels: MAX_INPUT_PIXELS, failOn: 'warning', sequentialRead: true })
    .toColourspace('srgb').ensureAlpha().raw().timeout({ seconds: SHARP_TIMEOUT_SECONDS }).toBuffer({ resolveWithObject: true })
}

// WHY: A decoded opening remains useful after a later delta fails.
function allowPartial({ signal, options }: Render, { error, hasOpening }: { error: unknown; hasOpening: boolean }): void {
  checkAbort(signal)
  if (!hasOpening || options?.requireComplete) throw error
}

function makeCanvas(animation: Animation): Buffer {
  const base = animation.kind === 'gif' && !animation.transparent ? Buffer.from([0, 0, 0, OPAQUE_ALPHA]) : Buffer.alloc(RGBA)
  return Buffer.alloc(animation.width * animation.height * RGBA, base)
}

function isAnimationMime(mime: string): boolean {
  return mime === 'image/gif' || mime === 'image/webp'
}

function isSequenceMime(mime: string): boolean {
  return mime === 'image/png' || mime === 'image/avif'
}

export type AnimationOptions = { edge: typeof previewEdge | typeof LARGE_EDGE; requireComplete: boolean;
  adaptiveFace?: boolean; faceSampling?: FaceSamplingMode;
  onReachableDisplays?: (count: number) => void;
  onFaceSamplingReport?: (report: FaceSamplingReport) => void }
export type ManualAnimationOptions = {
  timestampMs: number
  signal: AbortSignal
  mime: 'image/gif' | 'image/webp'
  edge: number
}

async function boundedDecode(render: Render, last: number): Promise<void> {
  const { animation, signal } = render
  // DESIGN: Charge each delta a full canvas, matching the enlarged sampling bound.
  for (let index = 0; index <= last; index++) {
    checkAbort(signal)
    if (performance.now() >= render.stopAt) throw new Error('animation decode timed out')
    if ((index + 1) * animation.width * animation.height > adaptiveFaceMaxDecodedPixels) {
      throw new Error('animation decode budget exceeded')
    }
    const frame = animation.frames.at(index) ?? invalid()
    const { data, info } = await decodeDelta(animation, frame)
    checkAbort(signal)
    validatePixels({ data, info }, frame)
    const saved = frame.disposal === RESTORE_PREVIOUS && index < last ? await rectangle(render, frame) : undefined
    await paint(render, { frame, pixels: data })
    checkAbort(signal)
    if (index < last) await dispose(render, { frame, saved })
  }
}

function manualTarget(animation: Animation, timestampMs: number): number {
  let target = -1
  for (let index = 0; index < animation.frames.length; index++) {
    if ((animation.frames.at(index) ?? invalid()).start > timestampMs) break
    target = index
  }
  if (target === -1) invalid()
  const last = animation.frames.at(-1) ?? invalid()
  // WHY: Retained deltas are a prefix; a later timestamp needs a dropped frame.
  if (animation.count > animation.frames.length && timestampMs >= last.start + last.duration) {
    throw new Error('timestamp beyond reachable animation frames')
  }
  return target
}

// DESIGN: Manual selection fails closed where sampling may return a partial prefix.
async function parseManualAnimation(input: Buffer, { timestampMs, signal, mime }: ManualAnimationOptions) {
  const animation = mime === 'image/gif' ? await parseGif(input, signal) : await parseWebp(input, signal)
  checkAbort(signal)
  // WHY: A static canvas has no selected animation frame.
  if (!animation || animation.count < 2) throw new Error('not an animated image')
  if (timestampMs >= animation.duration) throw new Error('timestamp beyond animation duration')
  if (animation.kind === 'webp') {
    // WHY: Never ask libvips for a vertical stack of animation pages.
    const metadata = await sharp(input, { pages: 1, limitInputPixels: MAX_INPUT_PIXELS }).metadata()
    checkAbort(signal)
    animation.orientation = metadata.orientation
  }
  const profile = animation.kind === 'webp' && animation.icc ? await iccPngChunk(animation.icc) : undefined
  checkAbort(signal)
  return { animation, profile }
}

type ParsedAnimation = { animation: Animation; profile?: Buffer }

async function parseAnimationForSampling({ input, mime, signal }: {
  input: Buffer; mime: string; signal: AbortSignal
}): Promise<ParsedAnimation | undefined> {
  const animation = mime === 'image/gif' ? await parseGif(input, signal) : await parseWebp(input, signal)
  checkAbort(signal)
  if (!animation || animation.count === 1) return undefined
  if (animation.kind === 'webp') {
    // WHY: Never ask libvips for a vertical stack of animation pages.
    const metadata = await sharp(input, { pages: 1, limitInputPixels: MAX_INPUT_PIXELS }).metadata()
    checkAbort(signal)
    animation.orientation = metadata.orientation
  }
  const profile = animation.kind === 'webp' && animation.icc ? await iccPngChunk(animation.icc) : undefined
  checkAbort(signal)
  return { animation, profile }
}

async function sampleParsedAnimation({ parsed, signal, stopAt, options }: {
  parsed: ParsedAnimation; signal: AbortSignal; stopAt: number; options?: AnimationOptions
}): Promise<Frame[]> {
  const { animation, profile } = parsed
  const faceSampling = resolveFaceSamplingMode(options)
  if (options?.adaptiveFace) {
    if (faceSampling === FACE_SAMPLING_EVENTS_V1) {
      const plan = planEventSampling(animation, profile !== undefined)
      options.onReachableDisplays?.(plan.reachable)
      checkAbort(signal)
      return await decodeEventFrames({ animation, canvas: makeCanvas(animation), signal, stopAt, profile,
        options, timelineDuration: plan.duration }, plan)
    }
    const plan = adaptivePlan(animation, profile !== undefined)
    options.onReachableDisplays?.(plan.reachable)
    checkAbort(signal)
    return await decodeAdaptiveFrames({ animation, canvas: makeCanvas(animation), signal, stopAt, profile,
      options, timelineDuration: plan.duration }, plan)
  }
  const wanted = targets(animation, profile !== undefined)
  const canvas = makeCanvas(animation)
  return await decodeFrames({ animation, canvas, signal, stopAt, profile, options }, wanted)
}

export async function animationFrameAt(input: Buffer, options: ManualAnimationOptions): Promise<Frame> {
  const { timestampMs, signal, edge } = options
  checkAbort(signal)
  if (!Number.isFinite(timestampMs) || timestampMs < 0) throw new Error('invalid timestamp')
  if (input.length > maxImageBytes) throw new Error('animated input too large')
  const { animation, profile } = await parseManualAnimation(input, options)
  const full: Render = { animation, canvas: makeCanvas(animation), signal,
    stopAt: performance.now() + SAMPLING_TIME_MS, profile }
  const target = manualTarget(animation, timestampMs)
  await boundedDecode(full, target)
  // DESIGN: Encode at the caller's edge instead of the sampling preview edge.
  full.edge = edge
  return await renderFullFrame(full, animation.frames.at(target) ?? invalid())
}
export async function animationFrames(input: Buffer, { mime, signal, options }: {
  mime: string; signal: AbortSignal; options?: AnimationOptions
}): Promise<Frame[]> {
  checkAbort(signal)
  mime = mime.toLowerCase()
  if (isSequenceMime(mime)) return await sequenceFrames(input, { mime, signal })
  if (!isAnimationMime(mime)) return []
  if (input.length > maxImageBytes) invalid()
  const stopAt = performance.now() + SAMPLING_TIME_MS
  const parsed = await parseAnimationForSampling({ input, mime, signal })
  if (!parsed) return []
  return await sampleParsedAnimation({ parsed, signal, stopAt, options })
}
