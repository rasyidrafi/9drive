type Candidate = { task: string; mimeType: string; originalBytes: bigint }

function supportsFormats(value: unknown, task: string): boolean {
  if (value === undefined) return true
  const allowed = task === 'image.compress' ? ['image/webp', 'image/avif'] : ['video/webm', 'video/mp4']
  return Array.isArray(value) && value.some((format: unknown) => typeof format === 'string' && allowed.includes(format))
}

function supportsMime(value: unknown, mimeType: string): boolean {
  if (value === undefined) return true
  return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string') &&
    value.includes(mimeType.toLowerCase().split(';')[0].trim())
}

function supportsSize(value: unknown, job: Candidate): boolean {
  if (value === undefined) return true
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const limit = (value as Record<string, unknown>)[job.task]
  return typeof limit === 'string' && /^[1-9][0-9]{0,17}$/.test(limit) && job.originalBytes <= BigInt(limit)
}

// WHY: A task grant advertises the standard contract; extra constraints can only narrow it.
export function supportsCompression(capabilities: unknown, job: Candidate): boolean {
  if (capabilities == null) return true
  if (typeof capabilities !== 'object' || Array.isArray(capabilities)) return false
  const report = capabilities as Record<string, unknown>
  return supportsFormats(report.outputFormats, job.task) && supportsMime(report.mimeTypes, job.mimeType) && supportsSize(report.maxInputBytes, job)
}
