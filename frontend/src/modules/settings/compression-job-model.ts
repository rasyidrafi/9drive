import { formatBytes } from '@/lib/api'
import { compressionSavings, type CompressionJob } from './compression'

const ZERO_BYTES = 0n

export function compressionJobLabel(job: Pick<CompressionJob, 'name'>) {
  return job.name === '' ? 'Untitled file' : job.name
}

export function compressionJobSavingsText(
  job: Pick<CompressionJob, 'originalBytes' | 'outputBytes'>,
) {
  const savings = compressionSavings(job.originalBytes, job.outputBytes)
  if (savings === null) return '—'
  if (savings.bytes > ZERO_BYTES) return `${formatBytes(savings.bytes)} (${savings.percent})`
  return `No savings (${savings.percent})`
}
