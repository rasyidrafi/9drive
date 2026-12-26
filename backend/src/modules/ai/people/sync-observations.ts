import { derivePoints } from '../vector/points.js'
import type { CurrentSource } from '../vector-source.js'
import type { Space } from '../vector/types.js'
import { digest } from '../people-repository.js'
import type { Face } from './types.js'

const OBSERVATION_DIGEST_LENGTH = 32

export function observe(space: Space, source: CurrentSource) {
  return derivePoints(space, source).map(({ payload, vector }) => {
    const fingerprint = digest([payload.fingerprint, source.updatedAt, payload.slot]).slice(
      0,
      OBSERVATION_DIGEST_LENGTH,
    )
    const face: Face = {
      id: source.id.replaceAll('-', '') + fingerprint,
      pending: true,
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
    return { face, vector }
  })
}
