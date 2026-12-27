export function workerScratchBudget(): string | undefined {
  return process.env.WORKER_SCRATCH_BYTES
}
