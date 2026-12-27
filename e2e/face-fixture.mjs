export const faceGrant = {
  task: 'face.analysis', modelId: 'nine-drive/yunet-edgeface-s-gamma',
  modelRevision: 'yunet23mar-edgeface-s-gamma-v1',
}
export const faceGrantS = { task: faceGrant.task, modelId: 'fixture/face-s', modelRevision: 'v1' }
export const faceGrantX = { task: faceGrant.task, modelId: 'fixture/face-x', modelRevision: 'v1' }

export const quality = { size: 0.95, sharpness: 0.95, exposure: 0.95, pose: 0.95, visibility: 0.95 }

export function faceResult(vectors, dimension = 512) {
  return {
    faces: vectors.map((components, slot) => {
      const norm = Math.hypot(...components)
      const vector = Array.from({ length: dimension }, (_, i) => (components[i] ?? 0) / norm)
      const x = 0.1 + (slot % 4) * 0.2
      const y = 0.1 + Math.floor(slot / 4) * 0.2
      return { frameIndex: 0, box: [x, y, x + 0.17, y + 0.17], score: 0.95, quality, vector }
    }),
  }
}
