import { createHash } from 'node:crypto'
import { parseFrameSamples } from './frame-samples.js'
import { parseBox, type FaceBox } from './people-crop.js'

export const CROP_RENDERER_VERSION = 'people-webp-v1'

export type CropIdentityParts = {
  faceId: string
  userId: string
  fileId: string
  profileId: string
  resultId: string
  scopeEpoch: number
  sourceVersion: string
  version: number
  contentVersion: string
  digest: string
  box: readonly number[]
}

export function cropIdentityKey(parts: CropIdentityParts): string {
  return createHash('sha256').update(JSON.stringify([
    parts.faceId,
    parts.userId,
    parts.fileId,
    CROP_RENDERER_VERSION,
    parts.profileId,
    parts.resultId,
    parts.scopeEpoch,
    parts.sourceVersion,
    parts.version,
    parts.contentVersion,
    parts.digest,
    [...parts.box],
  ])).digest('hex')
}

type Observation = { box: number[]; frameIndex: number }

function observationAt(result: unknown, { slot, frameIndex }: { slot: number; frameIndex?: number }) {
  const value = result as { faces?: (Observation & { observations?: Observation[] })[] } | null
  if (slot < 0 || !Array.isArray(value?.faces)) return
  const detection = value.faces.at(slot)
  if (frameIndex === undefined || frameIndex < 0 || detection?.frameIndex === frameIndex) return detection
  return detection?.observations?.find(item => item.frameIndex === frameIndex)
}

export function parseFaceFrame(
  { result, frameDigests, slot, frameIndex }: { result: unknown; frameDigests: unknown; slot: number; frameIndex?: number },
): { box: FaceBox; digest: string; frameIndex: number } | null {
  const observation = observationAt(result, { slot, frameIndex })
  if (!observation || !Number.isSafeInteger(observation.frameIndex) || observation.frameIndex < 0) return null
  const sample = parseFrameSamples(frameDigests).at(observation.frameIndex)
  if (!sample) return null
  try {
    return { box: parseBox(observation.box), digest: sample.digest, frameIndex: observation.frameIndex }
  } catch {
    return null
  }
}

export type LinkedPeopleSource = {
  available: boolean
  userId: string
  resultId: string
  profileId: string
  fileId: string
  version: Date
} | null

export function sameLinkedPeopleSource(
  source: LinkedPeopleSource | undefined,
  expected: { userId: string; resultId: string; profileId: string; fileId: string; version: Date },
): boolean {
  return source?.available === true && source.userId === expected.userId && source.resultId === expected.resultId &&
    source.profileId === expected.profileId && source.fileId === expected.fileId &&
    source.version.getTime() === expected.version.getTime()
}
