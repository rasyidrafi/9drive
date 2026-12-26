import { formatBytes } from '@/lib/api'

export function displayBytes(value: bigint | null) {
  return value == null ? 'Unknown' : formatBytes(value)
}
