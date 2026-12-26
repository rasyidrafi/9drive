import { derivePoints } from '../vector/points.js'
import { parseFrameSamples } from '../frame-samples.js'
import type { resultPayloads } from '../tasks.js'
import type { z } from 'zod'
import type { CurrentSource } from '../vector-source.js'
import type { Space } from '../vector/types.js'
import { digest } from '../people-repository.js'
import type { Face } from './types.js'

const OBSERVATION_DIGEST_LENGTH = 32
type FaceResult = z.infer<(typeof resultPayloads)['face.analysis']>

function sourceKey(source: CurrentSource) {
  const frames = parseFrameSamples(source.frameDigests).map(({ digest }) => digest)
  const content = digest([source.userId, frames.length ? frames : source.fileId])
  return `${content}:${source.capturedAt?.getTime() ?? ''}`
}

function recognitionQuality(signals: FaceResult['faces'][number]['quality']) {
  const values = Object.values(signals)
  return Math.sqrt(Math.min(...values) * values.reduce((sum, value) => sum + value, 0) / values.length)
}

export function observe(space: Space, source: CurrentSource) {
  const evidenceKey = sourceKey(source)
  return derivePoints(space, source).map(point => {
    const { payload, vector } = point
    const detection = (source.result as FaceResult).faces.at(payload.slot)
    if (!detection) throw new Error('Face result does not contain the indexed observation')
    const fingerprint = digest([payload.fingerprint, source.updatedAt, payload.slot]).slice(
      0,
      OBSERVATION_DIGEST_LENGTH,
    )
    const face: Face = {
      id: source.id.replaceAll('-', '') + fingerprint,
      quality: recognitionQuality(detection.quality),
      evidenceKey,
      frames: (detection.observations ?? [detection]).map(({ frameIndex }) => frameIndex),
      core: false,
      alternative: null,
      fileId: source.fileId,
      jobId: source.id,
      slot: payload.slot,
      space: space.collection,
      personId: null,
      confirmed: false,
      rejected: [],
      suggestion: null,
      skipped: false,
    }
    return { face, point, vector }
  })
}
