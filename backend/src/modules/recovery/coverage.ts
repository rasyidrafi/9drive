const minimumPrefixFrames = 2
const maximumPrefixFrames = 4096

export type RecoveryCoverage = { frames: number; totalFrames: null; missingTail: true }

function coverageFields(value: unknown) {
  if (typeof value !== 'object' || value === null || !('frames' in value) ||
    !('totalFrames' in value) || !('missingTail' in value)) return undefined
  return value
}

export function verifiedGifCoverage(value: unknown): RecoveryCoverage | undefined {
  const fields = coverageFields(value)
  if (fields === undefined) return undefined
  const { frames, totalFrames, missingTail } = fields
  if (typeof frames !== 'number' || !Number.isSafeInteger(frames) || frames < minimumPrefixFrames ||
    frames > maximumPrefixFrames || totalFrames !== null || missingTail !== true) return undefined
  return { frames, totalFrames, missingTail }
}
