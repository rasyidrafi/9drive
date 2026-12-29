import { MAX_VIDEO_BYTES } from '../media-frames/limits.js'

type RecordValue = Record<string, unknown>
const ZERO_BYTES = BigInt(0)
const RECOVERY_OUTPUT_OVERHEAD = 12n

function record(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function matchesList(requirement: unknown, offered: unknown): boolean {
  if (requirement === undefined) return true
  if (typeof requirement !== 'string' || requirement.length === 0 || !Array.isArray(offered)) return false
  const normalize = (value: string) => value.toLowerCase().replace(/^(image|video)\//, '').replace(/^jpg$/, 'jpeg')
  return offered.some(value => typeof value === 'string' && normalize(value) === normalize(requirement))
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function withinResolution(params: RecordValue, capability: RecordValue): boolean {
  const resolution = record(params.resolution) ? params.resolution : params
  const width = resolution.width
  const height = resolution.height
  if (width === undefined && height === undefined) return true
  const requestedWidth = positiveInteger(width)
  const requestedHeight = positiveInteger(height)
  if (requestedWidth === undefined || requestedHeight === undefined || !record(capability.maxResolution)) return false
  const maxWidth = positiveInteger(capability.maxResolution.width)
  const maxHeight = positiveInteger(capability.maxResolution.height)
  return maxWidth !== undefined && maxHeight !== undefined && requestedWidth <= maxWidth && requestedHeight <= maxHeight
}

function withinBytes(inputBytes: bigint, limit: unknown): boolean {
  if (inputBytes < ZERO_BYTES) return false
  if (limit === undefined) return true
  if ((typeof limit !== 'string' || !/^[0-9]+$/.test(limit)) &&
      (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 0)) return false
  return inputBytes <= BigInt(limit)
}

function matchesFormats(params: RecordValue, entry: RecordValue): boolean {
  return matchesList(params.inputFormat, entry.inputFormats) &&
    (entry.inputFormats === undefined || matchesList(params.mimeType, entry.inputFormats)) &&
    matchesList(params.outputFormat, entry.outputFormats) &&
    matchesList(params.encoder, entry.encoders)
}

type JobInput = { task: string; params: unknown; inputBytes: bigint }

export function isRecoveryTask(task: string): boolean {
  return task === 'image.recovery' || task === 'video.recovery'
}

function fitsRecoveryBudget(entry: RecordValue, { params, inputBytes }: { params: RecordValue; inputBytes: bigint }): boolean {
  const inputLimit = positiveInteger(entry.maxInputBytes)
  const outputLimit = positiveInteger(entry.maxOutputBytes)
  const outputBytes = positiveInteger(params.maxOutputBytes)
  return inputLimit !== undefined && inputBytes > ZERO_BYTES && inputBytes <= BigInt(inputLimit) &&
    outputLimit !== undefined && outputBytes !== undefined && BigInt(outputBytes) === inputBytes + RECOVERY_OUTPUT_OVERHEAD && outputBytes <= outputLimit
}

function matchesRecoveryProfile(entry: RecordValue, profile: unknown): boolean {
  return typeof profile === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(profile) &&
    Array.isArray(entry.profiles) && entry.profiles.includes(profile)
}

// DESIGN: Capability matching is independent of authorization and availability.
export function matchesRecoveryCapability(entry: unknown, job: JobInput): boolean {
  if (!isRecoveryTask(job.task) || !record(entry) || !record(job.params)) return false
  const { params } = job
  return entry.task === job.task && entry.recoveryVersion === 1 && params.recoveryVersion === 1 &&
    fitsRecoveryBudget(entry, { params, inputBytes: job.inputBytes }) && matchesRecoveryProfile(entry, params.profile)
}

export function needsRange(job: JobInput): boolean {
  return job.task === 'ai.preview' && record(job.params) && job.params.inputMode === 'range'
}

export function scratchInputBytes(job: JobInput): bigint {
  return needsRange(job) ? BigInt(MAX_VIDEO_BYTES) : job.inputBytes
}

export function canProcess(capabilities: unknown, job: { task: string; params: unknown; inputBytes: bigint }): boolean {
  // WHY: Recovery remains disabled until grant-aware, lease-bound transfers are implemented.
  if (isRecoveryTask(job.task)) return false
  const { params } = job
  if (!record(capabilities) || !Array.isArray(capabilities.tasks) || !record(params)) return false
  return capabilities.tasks.some(entry => {
    if (!record(entry) || entry.task !== job.task) return false
    if (needsRange(job) && entry.rangeInput !== true) return false
    const still = typeof params.mimeType === 'string' && params.mimeType.startsWith('image/')
    return withinBytes(scratchInputBytes(job), entry.maxInputBytes) && (!still || withinBytes(job.inputBytes, entry.maxStillBytes)) &&
      withinResolution(params, entry) && matchesFormats(params, entry)
  })
}
