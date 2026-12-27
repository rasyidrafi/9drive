import { aiConfig } from './config.js'
import { Prisma } from '@prisma/client'
import { videoFormats } from '../media/profile.js'
import { taskSchema } from './tasks.js'
import { resultSourceVersionSql } from './result-source.js'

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

// DESIGN: Queue SQL uses ai_jobs j and files f. Recheck the locked file before claiming.
export function videoGrantSql(cloud = false) {
  return !cloud && videoFaceEnabled()
    ? Prisma.sql`(j.task = 'face.analysis' AND j.video_face_consent = TRUE AND j.automatic_revoked = FALSE)`
    : Prisma.sql`FALSE`
}

export function eligibleMediaSql(cloud = false) {
  return Prisma.sql`(f.mime_type LIKE 'image/%' OR (f.mime_type IN (${Prisma.join([...videoFormats])}) AND ${videoGrantSql(cloud)}))`
}

// DESIGN: Readers join ai_results r and files f. Queue status is not an eligibility condition.
export function eligibleResultSql() {
  const video = videoFaceEnabled()
    ? Prisma.sql`OR (f.mime_type IN (${Prisma.join([...videoFormats])}) AND r.task = 'face.analysis' AND r.video_face_consent = TRUE)`
    : Prisma.empty
  return Prisma.sql`(r.file_id = f.id AND r.user_id = f.user_id AND f.status = 'active' AND f.deleted_at IS NULL
    AND r.source_version = ${resultSourceVersionSql()}
    AND (r.profile_id IS NULL OR EXISTS (SELECT 1 FROM ai_owner_profiles result_scope
      WHERE result_scope.user_id = r.user_id AND result_scope.profile_id = r.profile_id
        AND result_scope.disposition IN ('available', 'archived')))
    AND (f.mime_type LIKE 'image/%' ${video}))`
}
