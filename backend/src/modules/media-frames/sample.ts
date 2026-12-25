import { abortable } from './abortable.js'
import { animationFrames, type AnimationOptions } from './animation.js'
import { videoBudget } from './budget.js'
import type { Frame, ReadRange } from './types.js'
import { videoFrames } from './video-reader.js'

export type { Frame, ReadRange } from './types.js'

// Consumers choose the output edge and how to use the
// frames (single poster, chronological sequence, etc.). No model, task, job,
// credentials, result encoding or poster ranking belongs here.
export async function sampleVideo(total: number, read: ReadRange, signal: AbortSignal, edge: 384 | 1536 = 384): Promise<Frame[]> {
  const frames = await videoFrames(total, videoBudget(total, read), signal, edge)
  signal.throwIfAborted()
  return frames.sort((a, b) => a.time - b.time)
}

// Serialize native canvas composition, not downloads or poster encoding. The
// worker has more image slots than can safely decode large sequences at once.
let animationSlot = Promise.resolve()
export async function sampleAnimation(input: Buffer, mime: string, signal: AbortSignal, options?: AnimationOptions): Promise<Frame[]> {
  const work = animationSlot.then(async () => {
    signal.throwIfAborted()
    const frames = await animationFrames(input, mime, signal, options)
    signal.throwIfAborted()
    return frames.sort((a, b) => a.time - b.time)
  })
  // Cancellation releases the caller immediately, never the decoder slot while
  // an in-progress native operation is still unwinding.
  animationSlot = work.then(() => {}, () => {})
  return abortable(signal, () => work)
}
