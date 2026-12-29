import { Prisma } from '@prisma/client'
import { videoFormats } from '../media/profile.js'
import { videoFaceEnabled } from './media-task-policy.js'
import { resultSourceVersionSql } from './result-source-sql.js'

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
export function eligibleResultSql({ retention = false } = {}) {
  const current = retention ? Prisma.empty : Prisma.sql`AND EXISTS (SELECT 1 FROM ai_profiles catalog
    WHERE catalog.id=result_scope.profile_id AND catalog.retired_at IS NULL)`
  const video = videoFaceEnabled()
    ? Prisma.sql`OR (f.mime_type IN (${Prisma.join([...videoFormats])}) AND r.task = 'face.analysis' AND r.video_face_consent = TRUE)`
    : Prisma.empty
  return Prisma.sql`(r.file_id = f.id AND r.user_id = f.user_id AND f.status = 'active' AND f.deleted_at IS NULL
    AND r.source_version = ${resultSourceVersionSql()}
    AND (r.profile_id IS NULL OR EXISTS (SELECT 1 FROM ai_owner_profiles result_scope
      WHERE result_scope.user_id = r.user_id AND result_scope.profile_id = r.profile_id
        AND result_scope.disposition IN ('available', 'archived') ${current}))
    AND (f.mime_type LIKE 'image/%' ${video}))`
}
