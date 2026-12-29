import { aiConfig } from './config.js'
import { videoFormats } from '../media/profile.js'
import { taskSchema } from './tasks.js'

export function videoFaceEnabled() {
  return aiConfig.videoFaceAnalysis
}

export function isVideo(mimeType: string) {
  return mimeType.toLowerCase().startsWith('video/')
}

export function mediaAllowsTask(mimeType: string, task: string): boolean {
  if (isVideo(mimeType)) return videoFaceEnabled() && task === 'face.analysis' && videoFormats.some(mime => mime === mimeType.toLowerCase())
  return mimeType.toLowerCase().startsWith('image/') && taskSchema.safeParse(task).success
}
