import { Prisma } from '@prisma/client'
import { eligibleResultSql } from '../media-task-policy-sql.js'
import { conflict, missing, type Tx } from '../people-repository.js'

type Generation = {
  id: string
  resultId: string
  fileId: string
  profileId: string
  slot: number
  sampleIndex: number
}

type Scope = { userId: string; profileId: string }

function sameGeneration(left: Generation, right: Generation) {
  return left.id === right.id && left.resultId === right.resultId && left.fileId === right.fileId &&
    left.profileId === right.profileId && left.slot === right.slot && left.sampleIndex === right.sampleIndex
}

/** WHY: Lock selected observations and revalidate their exact, currently consented source chain. */
export async function lockDispositionTargets(tx: Tx, { userId, profileId, ids }: Scope & { ids: string[] }) {
  if (ids.length === 0) return
  const targets = [...new Set(ids)].sort()
  if (targets.length !== ids.length) throw conflict()

  // WHY: Lock observations in ID order before their shared file/result/profile source chain, matching frame edits.
  const generations = await tx.$queryRaw<Generation[]>`
    SELECT id, result_id AS resultId, file_id AS fileId, profile_id AS profileId,
      slot, sample_index AS sampleIndex
    FROM ai_people_faces
    WHERE user_id=${userId} AND profile_id=${profileId} AND id IN (${Prisma.join(targets)})
    ORDER BY id FOR UPDATE`
  if (generations.length !== targets.length) throw missing()

  const current = await tx.$queryRaw<Generation[]>`
    SELECT a.id, a.result_id AS resultId, a.file_id AS fileId, a.profile_id AS profileId,
      a.slot, a.sample_index AS sampleIndex
    FROM ai_people_faces a
    JOIN ai_people_sources s ON s.user_id=a.user_id AND s.profile_id=a.profile_id
      AND s.result_id=a.result_id AND s.file_id=a.file_id AND s.available=TRUE
    JOIN ai_results r ON r.id=s.result_id AND r.user_id=s.user_id AND r.profile_id=s.profile_id
      AND r.file_id=s.file_id AND r.completed_at=s.version AND r.task='face.analysis'
    JOIN files f ON f.id=r.file_id AND f.user_id=r.user_id
    JOIN ai_owner_profiles p ON p.user_id=a.user_id AND p.profile_id=a.profile_id
      AND p.disposition IN ('available','archived')
    JOIN ai_vector_policies v ON v.user_id=a.user_id AND v.face=TRUE
    WHERE a.user_id=${userId} AND a.profile_id=${profileId} AND a.id IN (${Prisma.join(targets)})
      AND ${eligibleResultSql()}
    ORDER BY a.id FOR SHARE`

  const byId = new Map(current.map(row => [row.id, row]))
  if (byId.size !== targets.length || generations.some(generation => {
    const row = byId.get(generation.id)
    return row === undefined || !sameGeneration(generation, row)
  })) throw conflict()
}
