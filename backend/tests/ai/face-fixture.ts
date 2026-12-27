import { profileId } from '../../src/modules/ai/profile-catalog.js'

export const faceGrant = {
  task: 'face.analysis',
  modelId: 'nine-drive/yunet-edgeface-s-gamma',
  modelRevision: 'yunet23mar-edgeface-s-gamma-v1',
} as const
export const faceProfileId = profileId(faceGrant)
export const faceQuality = { size: 0.7, sharpness: 0.6, exposure: 0.5, pose: 0.4, visibility: 0.9 }

export function faceVector(...components: number[]) {
  return Array.from({ length: 512 }, (_, index) => components[index] ?? 0)
}
