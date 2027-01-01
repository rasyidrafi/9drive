import { abortable } from './abortable.js'
import { type AnimationOptions, animationFrames } from './animation.js'
import { videoBudget } from './budget.js'
import type { Frame } from './types.js'
import { type VideoFrameOptions, videoFrames } from './video-reader.js'

export type { Frame, ReadRange } from './types.js'

export async function sampleVideo({
  total,
  read,
  signal,
  edge,
  adaptiveFace,
  faceSampling,
  onDimensions,
}: VideoFrameOptions): Promise<Frame[]> {
  const frames = await videoFrames({
    total,
    read: videoBudget({ total, read }),
    signal,
    edge,
    adaptiveFace,
    faceSampling,
    onDimensions,
  })
  signal.throwIfAborted()
  return frames.sort(compareTime)
}

function compareTime(left: Frame, right: Frame): number {
  return left.time - right.time
}

// WHY: The worker has more image slots than can safely decode large sequences at once.
let animationSlot = Promise.resolve()
export async function sampleAnimation({
  input,
  mime,
  signal,
  options,
}: {
  input: Buffer
  mime: string
  signal: AbortSignal
  options?: AnimationOptions
}): Promise<Frame[]> {
  const work = animationSlot.then(async () => {
    signal.throwIfAborted()
    const frames = await animationFrames(input, { mime, signal, options })
    signal.throwIfAborted()
    return frames.sort(compareTime)
  })
  // WHY: Cancellation releases the caller, not the decoder slot still unwinding.
  animationSlot = work.then(
    () => undefined,
    () => undefined,
  )
  return await abortable(signal, () => work)
}
