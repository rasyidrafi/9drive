export const FACE_MODEL_ID = 'nine-drive/yunet-edgeface-s-gamma'
export const FACE_MODEL_REVISION = 'yunet23mar-edgeface-s-gamma-v1'
export const FACE_DIMENSION = 512

const UNIT_NORM_TOLERANCE = 0.001

export function isFacePipeline({ modelId, modelRevision }: { modelId?: string; modelRevision?: string }) {
  return modelId === FACE_MODEL_ID && modelRevision === FACE_MODEL_REVISION
}

export function isUnitFaceVector(vector: number[]) {
  return vector.length === FACE_DIMENSION && Math.abs(Math.hypot(...vector) - 1) <= UNIT_NORM_TOLERANCE
}
