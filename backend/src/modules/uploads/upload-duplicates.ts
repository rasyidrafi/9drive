import { Prisma } from '@prisma/client'
import type { Response } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import { authenticatedUser, type AuthRequest } from '../../middleware/auth.middleware.js'
import { sha256Schema } from './upload-request.js'

const MAX_DUPLICATE_LOOKUP_FILES = 100
const duplicateRequest = z.object({
  files: z
    .array(
      z.object({
        sha256: sha256Schema,
        visualHash: z.string().regex(/^[0-9a-f]{16}$/).optional(),
      }),
    )
    .max(MAX_DUPLICATE_LOOKUP_FILES),
})

type Candidate = {
  sha256: string
  kind: 'original' | 'current' | 'pending' | 'similar'
  fileId: string
  name: string
  folderId: string | null
  folderName: string | null
  uploadedAt: Date | null
  createdAt: Date
  compressedVersion: string | null
}

const inputSha = Prisma.sql`input.sha256 COLLATE utf8mb4_unicode_ci`
const inputVisual = Prisma.sql`input.visual_hash COLLATE utf8mb4_unicode_ci`
const originalMatch = Prisma.sql`f.original_sha256 = ${inputSha}`
const currentMatch = Prisma.sql`f.content_sha256 = ${inputSha}`
const pendingMatch = Prisma.sql`f.pending_sha256 = ${inputSha}`
const visualMatch = Prisma.sql`f.visual_hash = ${inputVisual}`

function firstActiveFile(
  userId: string,
  { index, match }: { index: Prisma.Sql; match: Prisma.Sql },
) {
  return Prisma.sql`(
    SELECT f.id FROM files AS f FORCE INDEX (${index})
    WHERE f.user_id = ${userId} AND f.status = 'active' AND f.deleted_at IS NULL AND ${match}
    ORDER BY f.id LIMIT 1
  )`
}

async function findCandidates(userId: string, files: z.infer<typeof duplicateRequest>['files']) {
  if (files.length === 0) return []
  // WHY: Top-one index probes avoid materializing every file that shares a hash.
  return await prisma.$queryRaw<Candidate[]>`
    SELECT input.sha256, f.id AS fileId, f.name, folder.id AS folderId, folder.name AS folderName,
      f.uploaded_at AS uploadedAt, f.created_at AS createdAt, f.compressedVersion,
      CASE
        WHEN ${originalMatch} THEN 'original'
        WHEN ${currentMatch} THEN 'current'
        WHEN ${pendingMatch} THEN 'pending'
        ELSE 'similar'
      END AS kind
    FROM JSON_TABLE(${JSON.stringify(files)}, '$[*]' COLUMNS (
      input_index FOR ORDINALITY,
      sha256 VARCHAR(64) CHARACTER SET utf8mb4 PATH '$.sha256',
      visual_hash VARCHAR(16) CHARACTER SET utf8mb4 PATH '$.visualHash'
    )) AS input
    JOIN files AS f ON f.id = COALESCE(
      ${firstActiveFile(userId, { index: Prisma.sql`files_user_id_original_sha256_idx`, match: originalMatch })},
      ${firstActiveFile(userId, { index: Prisma.sql`files_user_id_content_sha256_idx`, match: currentMatch })},
      ${firstActiveFile(userId, { index: Prisma.sql`files_user_id_pending_sha256_idx`, match: pendingMatch })},
      ${firstActiveFile(userId, { index: Prisma.sql`files_user_id_visual_hash_idx`, match: visualMatch })}
    )
    LEFT JOIN folders AS folder ON folder.id = f.folder_id
      AND folder.user_id = f.user_id AND folder.deleted_at IS NULL
    ORDER BY input.input_index
  `
}

export async function checkUploadDuplicates(req: AuthRequest, res: Response) {
  const userId = authenticatedUser(req).id
  const { files } = duplicateRequest.parse(req.body)
  const candidates = await findCandidates(userId, files)
  const matches = candidates.map(({ uploadedAt, createdAt, compressedVersion, ...candidate }) => ({
    ...candidate,
    uploadedAt: (uploadedAt ?? createdAt).toISOString(),
    compressed: compressedVersion !== null,
  }))
  return res.json({ matches })
}
