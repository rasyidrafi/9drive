import { FACE_DIMENSION, FACE_MODEL_ID, FACE_MODEL_REVISION } from '../../src/modules/ai/face-pipeline.js'

export const faceGrant = { task: 'face.analysis', modelId: FACE_MODEL_ID, modelRevision: FACE_MODEL_REVISION } as const
export const faceQuality = { size: 0.7, sharpness: 0.6, exposure: 0.5, pose: 0.4, visibility: 0.9 }

export function faceVector(...components: number[]) {
  return Array.from({ length: FACE_DIMENSION }, (_, index) => components[index] ?? 0)
}
