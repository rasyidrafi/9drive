/* DESIGN: One displayed canvas, not a compressed packet or an animation delta.
 * Straight-alpha sRGB; time is the normalized position in one presentation.
 * Positions are not seconds; 0 is also used for unknown duration. The array
 * preserves decode order for equal times (including unindexed streams).
 */
export type Frame = {
  rgba: Buffer
  width: number
  height: number
  time: number
}

// DESIGN: End is inclusive. The caller owns authorization, transport and cancellation.
export type RangeReadOptions = { start: number; end: number; total: number; signal: AbortSignal }
export type ReadRange = (options: RangeReadOptions) => Promise<Buffer>
