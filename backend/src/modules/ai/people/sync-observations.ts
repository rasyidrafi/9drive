import { derivePoints } from '../vector/points.js'
import { parseFrameSamplesForProfile } from '../frame-samples.js'
import { getProfile, historicalProfile } from '../profiles.js'
import type { resultPayloads } from '../tasks.js'
import type { z } from 'zod'
import type { CurrentSource } from '../vector-source.js'
import type { Space } from '../vector/types.js'
import { digest } from '../people-repository.js'
import { peoplePolicy } from './policy.js'
import type { Face } from './types.js'

const OBSERVATION_DIGEST_LENGTH = 32
type FaceResult = z.infer<(typeof resultPayloads)['face.analysis']>

function sourceKey(source: CurrentSource) {
  const profile = historicalProfile(source.profileId) ?? getProfile(source.profileId)
  const frames = parseFrameSamplesForProfile(source.frameDigests, profile).map(({ digest }) => digest)
  const content = digest([source.userId, frames.length ? frames : source.fileId])
  return `${content}:${source.capturedAt?.getTime() ?? ''}`
}

export function observe(space: Space, source: CurrentSource) {
  const policy = peoplePolicy()
  const evidenceKey = sourceKey(source)
  return derivePoints(space, source).map(point => {
    const { payload, vector } = point
    const detection = (source.result as FaceResult).faces.at(payload.slot)
    if (!detection) throw new Error('Face result does not contain the indexed observation')
    const fingerprint = digest([payload.fingerprint, source.completedAt, payload.slot]).slice(
      0,
      OBSERVATION_DIGEST_LENGTH,
    )
    const face: Face = {
      id: source.id.replaceAll('-', '') + fingerprint,
      quality: policy.recognitionQuality(detection.quality),
      evidenceKey,
      frames: (detection.observations ?? [detection]).map(({ frameIndex }) => frameIndex),
      core: false,
      alternative: null,
      fileId: source.fileId,
      resultId: source.id,
      slot: payload.slot,
      space: space.profileId,
      personId: null,
      confirmed: false,
      ignored: false,
      rejected: [],
      suggestion: null,
      skipped: false,
    }
    return { face, point, vector }
  })
}
