import { statfs } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { ProcessingWorkerError } from './protocol.ts'
import type { ProcessingTask } from './protocol.ts'

const GIB = 1024n ** 3n
const FREE_MARGIN = GIB / 4n
const MAX_INPUT_BYTES = BigInt(Number.MAX_SAFE_INTEGER)

export function createScratchAdmission({ workRoot, scratchBytes, scratchOutputBytes, tasks, concurrency }: {
  workRoot?: string
  scratchBytes?: bigint
  scratchOutputBytes?: bigint
  tasks: readonly ProcessingTask[]
  concurrency: number
}) {
  const outputBytes = scratchOutputBytes ?? (tasks.includes('video.rendition') ? 32n * GIB : GIB)
  const slots = BigInt(concurrency)
  if (typeof outputBytes !== 'bigint' || outputBytes < 0n ||
      (scratchBytes !== undefined && (typeof scratchBytes !== 'bigint' || scratchBytes <= 0n))) {
    throw new ProcessingWorkerError('INVALID_JOB')
  }
  const perSlot = scratchBytes === undefined ? undefined : scratchBytes / slots
  let reserved = 0n
  return {
    outputBytes,
    async reserve() {
      const disk = await statfs(workRoot ?? tmpdir(), { bigint: true })
      const free = disk.bavail * disk.bsize - FREE_MARGIN
      const nominal = perSlot ?? free / slots
      const available = free - reserved
      const capacity = nominal < available ? nominal : available
      const limit = capacity - outputBytes
      if (limit <= 0n) return undefined
      const inputLimit = limit < MAX_INPUT_BYTES ? limit : MAX_INPUT_BYTES
      let bytes = inputLimit + outputBytes
      reserved += bytes
      return {
        inputLimit,
        useInput(size: bigint) {
          if (size <= 0n || size > inputLimit) return false
          const unused = bytes - (size + outputBytes)
          reserved -= unused
          bytes -= unused
          return true
        },
        release() {
          reserved -= bytes
          bytes = 0n
        },
      }
    },
  }
}
