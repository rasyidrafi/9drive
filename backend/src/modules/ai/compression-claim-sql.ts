import { Prisma } from '@prisma/client'
import {
  activeCompressionStatuses, POSSIBLY_ANIMATED_MIME_TYPES, VIDEO_WAIT_MINUTES,
  POSSIBLY_ANIMATED_WAIT_MINUTES, STILL_IMAGE_WAIT_MINUTES,
} from './compression.js'

/* DESIGN: Only prefilter ASCII MIME values, where SQL and JS lowercase and MIME
 * normalization agree. Any other value goes through the authoritative locked check. */
export function notWaitingForCompression(now: Date) {
  const lowerMime = Prisma.sql`LOWER(CONVERT(f.mime_type USING ascii))`
  const mime = Prisma.sql`TRIM(SUBSTRING_INDEX(${lowerMime}, ';', 1))`
  // DESIGN: Match media/version.ts's ordered source fields, including the byte count as a string.
  const sourceVersion = Prisma.sql`SHA2(CONCAT('[', JSON_QUOTE(f.user_id), ',', JSON_QUOTE(f.id), ',',
    JSON_QUOTE(f.provider), ',', JSON_QUOTE(f.connected_account_id), ',', JSON_QUOTE(f.provider_file_id), ',',
    COALESCE(JSON_QUOTE(f.checksum), 'null'), ',', JSON_QUOTE(CAST(f.size_bytes AS CHAR)), ',',
    JSON_QUOTE(${lowerMime}), ']'), 256)`
  return Prisma.sql`(REGEXP_LIKE(f.mime_type, '[^ -~]', 'c') OR NOT EXISTS (
    SELECT 1 FROM compression_jobs c
    WHERE c.fileId = f.id AND c.userId = f.user_id AND c.sourceVersion = ${sourceVersion}
      AND c.status IN (${Prisma.join(activeCompressionStatuses)})
      AND COALESCE(j.compressionDeadline, TIMESTAMPADD(MINUTE,
        CASE WHEN ${mime} LIKE 'video/%' THEN ${VIDEO_WAIT_MINUTES}
             WHEN ${mime} IN (${Prisma.join(POSSIBLY_ANIMATED_MIME_TYPES)}) THEN ${POSSIBLY_ANIMATED_WAIT_MINUTES}
             ELSE ${STILL_IMAGE_WAIT_MINUTES} END,
        GREATEST(j.created_at, c.createdAt))) > ${now}
  ))`
}
