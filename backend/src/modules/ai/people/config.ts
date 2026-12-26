import { FACE_DIMENSION, FACE_MODEL_ID, FACE_MODEL_REVISION } from '../face-pipeline.js'
import type { VectorConfig } from '../vector/types.js'

export type PeopleConfig = VectorConfig

export function peopleConfig(vector?: VectorConfig, env = process.env): PeopleConfig | undefined {
  if (!vector || env.AI_PEOPLE_ENABLED !== 'true') return
  const spaces = vector.spaces.filter((space) => space.task === 'face.analysis')
  if (
    spaces.length !== 1 ||
    !spaces.every(
      (space) =>
        space.modelId === FACE_MODEL_ID &&
        space.modelRevision === FACE_MODEL_REVISION &&
        space.dimension === FACE_DIMENSION,
    )
  ) {
    throw new Error(
      `People requires exactly one face vector space for ${FACE_MODEL_ID}@${FACE_MODEL_REVISION} (${FACE_DIMENSION} dimensions); check the vector space configuration`,
    )
  }
  return { ...vector, spaces }
}
