import { aiConfig } from './config.js'
import { Prisma } from '@prisma/client'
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

/* DESIGN: Both the queue and downstream indexes use ai_jobs j and files f.
   Recheck the MIME type in JS when locking the individual file before a claim. */
export function videoGrantSql(cloud = false) {
  return !cloud && videoFaceEnabled()
    ? Prisma.sql`(j.task = 'face.analysis' AND j.video_face_consent = TRUE AND j.automatic_revoked = FALSE)`
    : Prisma.sql`FALSE`
}

export function eligibleMediaSql(cloud = false) {
  return Prisma.sql`(f.mime_type LIKE 'image/%' OR (f.mime_type IN (${Prisma.join([...videoFormats])}) AND ${videoGrantSql(cloud)}))`
}
