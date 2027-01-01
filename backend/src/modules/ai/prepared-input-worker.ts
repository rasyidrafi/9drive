import { prisma } from '../../config/prisma.js'
import { preparedSourceProof } from './prepared-input-source.js'
import { inputRendition } from './input-rendition.js'
import { createVisualFrames } from './still-preview.js'
import { resultSourceVersion } from './result-source.js'
import { parsePreparedFrames, preparationSpec } from './prepared-input-policy.js'
import {
  abandonPreviousPreparation, preparationWanted, publishPreparation, recordPreparationDispatch, reservePreparation, retryPreparation, sweepPreparedInputs,
} from './prepared-input-store.js'

const POLL_MS = 5_000
const SWEEP_MS = 60_000
const PREPARE_MS = 105_000
type Reservation = NonNullable<Awaited<ReturnType<typeof reservePreparation>>>

async function loadSource(ref: Reservation) {
  const file = await prisma.file.findFirst({ where: { id: ref.fileId, userId: ref.userId, status: 'active', deletedAt: null,
    provider: 's3', pendingSha256: null, mimeType: 'image/webp', connectedAccount: { userId: ref.userId, status: 'connected' } },
    include: { connectedAccount: true } })
  return file && resultSourceVersion(file) === ref.sourceVersion ? file : null
}

async function prepare(ref: Reservation) {
  const signal = AbortSignal.timeout(PREPARE_MS)
  const authorize = async () => !signal.aborted && await preparationWanted(ref) && await loadSource(ref) !== null
  const spec = preparationSpec(ref.variant)
  const file = await loadSource(ref)
  if (!spec || !file || !await authorize()) return false
  const proof = await preparedSourceProof(file, signal)
  let dispatched: string | undefined
  const frames = await createVisualFrames({ file, task: spec.task, edge: inputRendition(spec.task).edge,
    signal, authorize, onSubmission: async id => {
      if (!await recordPreparationDispatch(ref, id)) throw new Error('AI input preparation lease changed')
      dispatched = id
    } })
  if (dispatched === undefined) return false
  const parsed = parsePreparedFrames({ value: frames, processingJobId: dispatched, variant: ref.variant })
  if (!parsed || await preparedSourceProof(file, signal) !== proof || !await authorize()) return false
  return await publishPreparation(ref, { id: dispatched, frames: parsed, sourceProof: proof })
}

async function runPreparation(ref: Reservation) {
  let published = false
  try {
    if (ref.processingJobId !== null) await abandonPreviousPreparation(ref.processingJobId)
    published = await prepare(ref)
  } finally {
    if (!published) await retryPreparation(ref)
  }
}

export function startPreparedInputWorker(wake: () => void) {
  let nextSweep = 0
  const tick = async () => {
    try {
      if (Date.now() >= nextSweep) {
        await sweepPreparedInputs()
        nextSweep = Date.now() + SWEEP_MS
      }
      const ref = await reservePreparation()
      if (ref) {
        await runPreparation(ref)
        wake()
      }
    } catch {
      console.warn('{"event":"ai_input_preparation_deferred"}')
    } finally {
      setTimeout(() => void tick(), POLL_MS).unref()
    }
  }
  setImmediate(() => void tick()).unref()
}
