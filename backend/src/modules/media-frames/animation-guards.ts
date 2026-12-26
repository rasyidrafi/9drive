import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import { MAX_INPUT_PIXELS } from './still.js'

export const RGB_CHANNELS = 3
export const RGBA = 4
export const OPAQUE_ALPHA = 255
export const PROBE_INTERVAL = 0x4000
export const SHARP_TIMEOUT_SECONDS = 5

export type Bounds = { width: number; height: number }
export type Tile = Bounds & { left: number; top: number }

export function invalid(): never {
  throw new Error('Invalid animation')
}

export function dimensions(width: number, height: number): void {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width * height > MAX_INPUT_PIXELS
  )
    invalid()
}

export function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw new Error('Animation cancelled')
}

export function yieldAfterAbortCheck(signal: AbortSignal): Promise<void> {
  checkAbort(signal)
  return yieldToEventLoop()
}

// WHY: Probe even unretained frames and fragmented metadata cooperatively.
export async function cooperate(counter: number, signal: AbortSignal): Promise<void> {
  if ((counter & (PROBE_INTERVAL - 1)) === 0) {
    await yieldAfterAbortCheck(signal)
    checkAbort(signal)
  }
}

export function rowOffset(frame: Tile, { row, width }: { row: number; width: number }): number {
  return ((frame.top + row) * width + frame.left) * RGBA
}

export function validatePixels(
  { data, info }: { data: Buffer; info: Bounds & { channels: number } },
  bounds: Bounds,
): void {
  if (
    info.width !== bounds.width ||
    info.height !== bounds.height ||
    info.channels !== RGBA ||
    data.length !== bounds.width * bounds.height * RGBA
  )
    invalid()
}
