export const maxRasterPixels = 64_000_000
export const maxAnimationFrames = 512
const maxComposedPixels = 256_000_000

// WHY: Encoding and proof operate on bounded batches. Cap total decoded work independently.
export function withinRasterBudget(pixels: number, frames: number) {
  return Number.isSafeInteger(pixels) && pixels > 0 && pixels <= maxRasterPixels &&
    Number.isSafeInteger(frames) && frames > 0 && frames <= maxAnimationFrames && pixels * frames <= maxComposedPixels
}
