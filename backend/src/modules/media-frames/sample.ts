import { abortable } from './abortable.js'
import { animationFrames } from './animation.js'
import { videoBudget } from './budget.js'
import type { Frame, ReadRange } from './types.js'
import { videoFrames } from './video-reader.js'

export type { Frame, ReadRange } from './types.js'

// This is a low-resolution temporal sampler. Consumers choose how to use the
// frames (single poster, chronological sequence, etc.). No model, task, job,
// credentials, result encoding or poster ranking belongs here.
export async function sampleVideo(total: number, read: ReadRange, signal: AbortSignal): Promise<Frame[]> {
  const frames = await videoFrames(total, videoBudget(total, read), signal)
  signal.throwIfAborted()
  return frames.sort((a, b) => a.time - b.time)
}

// Serialize native canvas composition, not downloads or poster encoding. The
// worker has more image slots than can safely decode large sequences at once.
let animationSlot = Promise.resolve()
export async function sampleAnimation(input: Buffer, mime: string, signal: AbortSignal): Promise<Frame[]> {
  const work = animationSlot.then(async () => {
    signal.throwIfAborted()
    const frames = await animationFrames(input, mime, signal)
    signal.throwIfAborted()
    return frames.sort((a, b) => a.time - b.time)
  })
  // Cancellation releases the caller immediately, never the decoder slot while
  // an in-progress native operation is still unwinding.
  animationSlot = work.then(() => {}, () => {})
  return abortable(signal, () => work)
}
