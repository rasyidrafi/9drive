import type { FaceDescriptor, FaceEventKind, FaceObservationAction } from './face-events.js'

export type FaceSamplingMode = 'events-v1'

/* DESIGN: Internal-only origin metadata for event-aware sampling. It is never
 * serialized into preview or provider receipts; consumers read it directly
 * from the returned Frame while it stays in-process.
 */
export type FrameFaceSamplingMetadata = Readonly<{
  mode: FaceSamplingMode
  candidateId: string | null
  ordinal: number
  timestampMs: number
  durationMs: number
  regionId: string
  action: FaceObservationAction
  reason: string
  importance: number
  quality: number
  descriptor: FaceDescriptor
  eventId: number | null
  eventKind: FaceEventKind | null
  stateId: number | null
  previousStateId: number | null
  segmentId: number
  aba: boolean
  matchedEventId: number | null
  matchedStateId: number | null
  matchedTimestampMs: number | null
  matchedOrdinal: number | null
  interveningEventId: number | null
  interveningStateId: number | null
  replacesEventId: number | null
  promoted: boolean
  fallback: boolean
}>

/* DESIGN: One displayed canvas, not a compressed packet or an animation delta.
 * Straight-alpha sRGB; time is the normalized position in one presentation.
 * Positions are not seconds; 0 is also used for unknown duration. The array
 * preserves decode order for equal times (including unindexed streams).
 * timestampMs is the absolute presentation start in milliseconds (the frame's
 * own start, never interpolated); 0 is also used where no absolute start is
 * known (stills and unknown-duration video), matching time 0.
 */
export type Frame = {
  rgba: Buffer
  width: number
  height: number
  time: number
  timestampMs: number
  faceSampling?: FrameFaceSamplingMetadata
}

// DESIGN: End is inclusive. The caller owns authorization, transport and cancellation.
export type RangeReadOptions = { start: number; end: number; total: number; signal: AbortSignal }
export type ReadRange = (options: RangeReadOptions) => Promise<Buffer>
