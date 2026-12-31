import { statfs } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { workerScratchBudget } from '../../config/worker-scratch.js'

// WHY: Each slot needs room for input, output, intermediates and a safety margin.
const MARGIN_BYTES = 268_435_456n
const COPIES = 4n
// WHY: The compressor drops its private download after verifying a repaired copy.
// WHY: At most two files coexist. Reserve extra space for repair and mux overhead.
const COMPRESSION_COPIES = 2n
const COMPRESSION_MARGIN = 1_073_741_824n
const NO_BYTES = 0n
const MAX_INPUT_BYTES = 10_737_418_240n
const DISK_CHECK_MS = 1_000

export function parseScratchBudget(value: string | undefined): bigint | undefined {
  if (value === undefined || value === '') return undefined
  if (!/^[1-9][0-9]{0,18}$/.test(value)) throw new Error('Invalid worker scratch budget.')
  return BigInt(value)
}

type ScratchOptions = {
  freeBytes: bigint; budgetBytes?: bigint; compression?: boolean; concurrency: number; activeJobs: number
}

function scratchSlotBytes({ freeBytes, budgetBytes, concurrency, activeJobs }: ScratchOptions): bigint {
  if (activeJobs >= concurrency) return NO_BYTES
  const usableBytes = budgetBytes !== undefined && budgetBytes < freeBytes ? budgetBytes : freeBytes
  // WHY: Active jobs may not have written their reservations yet, so divide by all slots.
  return usableBytes / BigInt(concurrency)
}

function inputLimitForSlot(capacity: bigint, compression: boolean | undefined): bigint {
  const standard = capacity <= MARGIN_BYTES ? NO_BYTES : (capacity - MARGIN_BYTES) / COPIES
  if (!compression || capacity <= COMPRESSION_MARGIN) return standard
  const streamed = (capacity - COMPRESSION_MARGIN) / COMPRESSION_COPIES
  return streamed > standard ? streamed : standard
}

export function scratchInputLimit(options: ScratchOptions): bigint {
  return inputLimitForSlot(scratchSlotBytes(options), options.compression)
}

async function freeScratchBytes(workRoot = tmpdir()): Promise<bigint> {
  const fs = await statfs(workRoot, { bigint: true })
  return fs.bavail * fs.bsize
}

export async function scratchLimit(options: {
  workRoot?: string; budgetBytes?: bigint; compression?: boolean; concurrency: number; activeJobs: number
}): Promise<bigint> {
  return scratchInputLimit({ ...options, freeBytes: await freeScratchBytes(options.workRoot) })
}

type ScratchClaim = { maxInputBytes: string; slotBytes: bigint }

export function createScratchAdmission(options: {
  workRoot?: string; budgetBytes?: bigint; compression?: boolean; concurrency: number
}) {
  const budgetBytes = options.budgetBytes ?? parseScratchBudget(workerScratchBudget())
  const configuredLimit = budgetBytes === undefined ? MAX_INPUT_BYTES : scratchInputLimit({
    freeBytes: budgetBytes, budgetBytes, compression: options.compression, concurrency: options.concurrency, activeJobs: 0,
  })
  const maxInputBytes = configuredLimit < MAX_INPUT_BYTES ? configuredLimit : MAX_INPUT_BYTES
  const claimCapacity = async (activeJobs: number): Promise<ScratchClaim | undefined> => {
    const slotBytes = scratchSlotBytes({
      ...options, budgetBytes, activeJobs, freeBytes: await freeScratchBytes(options.workRoot),
    })
    const available = inputLimitForSlot(slotBytes, options.compression)
    const limit = available < maxInputBytes ? available : maxInputBytes
    return limit === NO_BYTES ? undefined : { maxInputBytes: limit.toString(), slotBytes }
  }
  return {
    maxInputBytes, claimCapacity,
    async claimLimit(activeJobs: number) {
      return (await claimCapacity(activeJobs))?.maxInputBytes
    },
  }
}

export function scratchOutputLimit(slotBytes: bigint, inputBytes: bigint): bigint {
  const available = slotBytes - inputBytes - MARGIN_BYTES
  return available > NO_BYTES ? available : NO_BYTES
}

export function requireScratchOutput({ plannedBytes, outputLimit }: { plannedBytes: bigint; outputLimit: bigint }): void {
  if (plannedBytes > outputLimit) throw new Error('Insufficient video scratch capacity')
}

// WHY: Cooperatively stop before unrelated writers or encoder overshoot fill the disk; only filesystem quotas are hard limits.
export async function guardScratchWrite<T>({ workRoot, parent }: { workRoot: string; parent: AbortSignal },
  run: (signal: AbortSignal, freeOutputBytes: bigint) => Promise<T>,
): Promise<T> {
  const check = async () => {
    const available = await freeScratchBytes(workRoot).catch(() => NO_BYTES)
    if (available < MARGIN_BYTES) throw new Error('Insufficient video scratch capacity')
    return available - MARGIN_BYTES
  }
  parent.throwIfAborted()
  const freeOutputBytes = await check()
  const stop = new AbortController()
  const capacity = new AbortController()
  const signal = AbortSignal.any([parent, capacity.signal])
  const watchdog = (async () => {
    try {
      while (!stop.signal.aborted && !signal.aborted) {
        await delay(DISK_CHECK_MS, undefined, { signal: stop.signal })
        await check()
      }
    } catch (error) {
      if (!stop.signal.aborted) capacity.abort(error)
    }
  })()
  try {
    const result = await run(signal, freeOutputBytes)
    signal.throwIfAborted()
    return result
  } catch (error) {
    if (!parent.aborted) capacity.signal.throwIfAborted()
    throw error
  } finally {
    stop.abort()
    await watchdog
  }
}
