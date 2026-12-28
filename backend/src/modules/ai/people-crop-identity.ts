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

export function parseFaceFrame(
  { result, frameDigests, slot }: { result: unknown; frameDigests: unknown; slot: number },
): { box: FaceBox; digest: string } | null {
  const value = result as { faces?: { box: number[]; frameIndex: number }[] } | null
  const detection = Array.isArray(value?.faces) && slot >= 0 ? value.faces.at(slot) : undefined
  if (!detection || !Number.isSafeInteger(detection.frameIndex) || detection.frameIndex < 0) return null
  const samples = parseFrameSamples(frameDigests)
  const sample = samples.at(detection.frameIndex)
  if (!sample) return null
  try {
    const box = parseBox(detection.box)
    return { box, digest: sample.digest }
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
