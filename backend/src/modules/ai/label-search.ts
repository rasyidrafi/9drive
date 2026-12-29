import { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { eligibleResultSql } from './media-task-policy-sql.js'

function labelRows(owner: string, term: string) {
  const pattern = `%${term.toLowerCase().replace(/[!%_]/g, '!$&')}%`
  /* WHY: Only label strings are searchable. Never match model metadata, scores,
   * coordinates or unrelated tasks. Return no result payloads to the file API. */
  return Prisma.sql`
    FROM ai_results r
    JOIN users u ON u.id = r.user_id AND u.role = 'admin' AND u.status = 'active'
    JOIN files f ON f.id = r.file_id AND f.user_id = r.user_id
    WHERE r.user_id = ${owner} AND ${eligibleResultSql()}
      AND f.mime_type LIKE 'image/%'
      AND ((r.task = 'image.classification' AND JSON_SEARCH(
        LOWER(CAST(r.result AS CHAR CHARACTER SET utf8mb4)), 'one', ${pattern}, '!',
        '$.labels[*].label', '$.labels[*].children[*].label') IS NOT NULL)
        OR (r.task = 'image.object_detection' AND JSON_SEARCH(
        LOWER(CAST(r.result AS CHAR CHARACTER SET utf8mb4)), 'one', ${pattern}, '!',
        '$.objects[*].label') IS NOT NULL))
  `
}

export function labelQuery(owner: string, term: string) {
  return Prisma.sql`SELECT DISTINCT r.file_id AS fileId, r.task ${labelRows(owner, term)} ORDER BY r.file_id, r.task`
}

/* WHY: Keep filtering in MySQL before the gallery's cursor and LIMIT. Never
 * materialize every matching ID on each page of the timeline. */
export function galleryLabels(owner: string, term: string) {
  return Prisma.sql`EXISTS (SELECT 1 ${labelRows(owner, term)} AND r.file_id = files.id)`
}

export async function searchLabels(owner: string, term: string) {
  const rows = await prisma.$queryRaw<{ fileId: string; task: string }[]>(labelQuery(owner, term))
  const matches = new Map<string, string[]>()
  for (const { fileId, task } of rows) matches.set(fileId, [...(matches.get(fileId) ?? []), task])
  return matches
}
