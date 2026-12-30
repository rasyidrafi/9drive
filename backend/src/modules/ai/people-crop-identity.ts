import { createHash } from 'node:crypto'
import { parseFrameSamplesForProfile, type FrameManifestProfile } from './frame-samples.js'
import { parseBox, type FaceBox } from './people-crop.js'
import { resultPayloads } from './tasks.js'

export const CROP_RENDERER_VERSION = 'people-webp-v1'

type CropIdentityParts = {
  userId: string
  fileId: string
  sourceVersion: string
  digest: string
  box: readonly number[]
  recoveryPin?: string | null
}

// WHY: Observation IDs, policy epochs and publication times fence access, not the pixels.
export function cropIdentityKey(parts: CropIdentityParts): string {
  return createHash('sha256').update(JSON.stringify([
    CROP_RENDERER_VERSION, parts.userId, parts.fileId, parts.sourceVersion, parts.digest, [...parts.box],
    ...(parts.recoveryPin != null ? [parts.recoveryPin] : []),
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
  { result, frameDigests, slot, frameIndex, profile }: {
    result: unknown; frameDigests: unknown; slot: number; frameIndex?: number; profile?: FrameManifestProfile
  },
): { box: FaceBox; digest: string; frameIndex: number } | null {
  const parsed = resultPayloads['face.analysis'].safeParse(result)
  if (!parsed.success) return null
  const samples = parseFrameSamplesForProfile(frameDigests, profile)
  if (samples.length === 0 || parsed.data.faces.some(face =>
    samples.at(face.frameIndex) === undefined || (face.observations?.some(({ frameIndex: index }) => samples.at(index) === undefined) ?? false)))
    return null
  const observation = observationAt(parsed.data, { slot, frameIndex })
  if (!observation || !Number.isSafeInteger(observation.frameIndex) || observation.frameIndex < 0) return null
  const sample = samples.at(observation.frameIndex)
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
