/** One displayed canvas, not a compressed packet or an animation delta.
 * Straight-alpha sRGB; time is the normalized position in one presentation.
 * Positions are not seconds; 0 is also used for unknown duration. The array
 * preserves decode order for equal times (including unindexed streams).
 */
export interface Frame {
  rgba: Buffer
  width: number
  height: number
  time: number
}

/** End is inclusive. The caller owns authorization, transport and cancellation. */
export type ReadRange = (start: number, end: number, total: number, signal: AbortSignal) => Promise<Buffer>
