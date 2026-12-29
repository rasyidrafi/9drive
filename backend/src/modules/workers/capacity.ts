const disk = new Set(['ENOSPC', 'EDQUOT', 'INSUFFICIENT_DISK_SPACE'])
const capacity = new Set(['EAGAIN', 'EMFILE', 'ENFILE', 'ENOMEM', 'WORKER_CAPACITY'])

// WHY: A transient worker resource shortage must never consume a media repair attempt.
export function workerCapacityCode(error: unknown) {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  if (typeof error.code !== 'string') return undefined
  if (disk.has(error.code)) return 'INSUFFICIENT_DISK_SPACE' as const
  if (capacity.has(error.code)) return 'WORKER_CAPACITY' as const
  return undefined
}

export function capacityFailure(error: unknown) {
  const code = workerCapacityCode(error)
  if (code) return Object.assign(new Error('Worker is at capacity'), { code })
  return undefined
}
