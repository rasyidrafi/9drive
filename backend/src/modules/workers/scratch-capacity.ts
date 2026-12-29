import { statfs } from 'node:fs/promises'
import { tmpdir } from 'node:os'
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

export function parseScratchBudget(value: string | undefined): bigint | undefined {
  if (value === undefined || value === '') return undefined
  if (!/^[1-9][0-9]{0,18}$/.test(value)) throw new Error('Invalid worker scratch budget.')
  return BigInt(value)
}

export function scratchInputLimit({ freeBytes, budgetBytes, concurrency, activeJobs, compression }: {
  freeBytes: bigint; budgetBytes?: bigint; compression?: boolean; concurrency: number; activeJobs: number
}): bigint {
  if (activeJobs >= concurrency) return NO_BYTES
  const slot = budgetBytes === undefined ? freeBytes / BigInt(concurrency) : budgetBytes / BigInt(concurrency)
  // WHY: Active jobs may not have written their reservations yet, so reserve for every slot.
  const available = freeBytes / BigInt(concurrency)
  const capacity = slot < available ? slot : available
  const standard = capacity <= MARGIN_BYTES ? NO_BYTES : (capacity - MARGIN_BYTES) / COPIES
  if (!compression || capacity <= COMPRESSION_MARGIN) return standard
  const streamed = (capacity - COMPRESSION_MARGIN) / COMPRESSION_COPIES
  return streamed > standard ? streamed : standard
}

export async function scratchLimit(options: {
  workRoot?: string; budgetBytes?: bigint; compression?: boolean; concurrency: number; activeJobs: number
}): Promise<bigint> {
  const fs = await statfs(options.workRoot ?? tmpdir(), { bigint: true })
  return scratchInputLimit({ ...options, freeBytes: fs.bavail * fs.bsize })
}

export function createScratchAdmission(options: {
  workRoot?: string; budgetBytes?: bigint; compression?: boolean; concurrency: number
}): { maxInputBytes: bigint; claimLimit: (activeJobs: number) => Promise<string | undefined> } {
  const budgetBytes = options.budgetBytes ?? parseScratchBudget(workerScratchBudget())
  const configuredLimit = budgetBytes === undefined ? MAX_INPUT_BYTES : scratchInputLimit({
    freeBytes: budgetBytes, budgetBytes, compression: options.compression, concurrency: options.concurrency, activeJobs: 0,
  })
  const maxInputBytes = configuredLimit < MAX_INPUT_BYTES ? configuredLimit : MAX_INPUT_BYTES
  return {
    maxInputBytes,
    async claimLimit(activeJobs) {
      const available = await scratchLimit({ ...options, budgetBytes, activeJobs })
      const limit = available < maxInputBytes ? available : maxInputBytes
      return limit === NO_BYTES ? undefined : limit.toString()
    },
  }
}
