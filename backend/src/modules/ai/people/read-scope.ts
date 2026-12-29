import { Prisma } from '@prisma/client'
import { eligibleResultSql } from '../media-task-policy-sql.js'

export type ReadScope = { userId: string; profileId?: string | undefined }
export type Page = { offset: number; limit: number }

export const fromObservations = Prisma.sql`
  FROM ai_people_faces a
  JOIN ai_people_sources s ON s.user_id=a.user_id AND s.profile_id=a.profile_id
    AND s.result_id=a.result_id AND s.file_id=a.file_id
  JOIN ai_results r ON r.id=s.result_id AND r.user_id=s.user_id AND r.file_id=s.file_id
    AND r.profile_id=s.profile_id AND r.completed_at=s.version
  JOIN files f ON f.id=r.file_id AND f.user_id=r.user_id`

export const observationClusterOn = Prisma.sql`c.user_id=a.user_id AND c.profile_id=a.profile_id AND c.id=a.cluster_id`
export const observationCluster = Prisma.sql`JOIN ai_clusters c ON ${observationClusterOn}`
export const activeObservation = Prisma.sql`NOT a.ignored`

export const clusterIdentity = Prisma.sql`
  LEFT JOIN people_identities i ON i.user_id=c.user_id AND i.id=c.identity_id`

export function eligibleObservation() {
  return Prisma.sql`r.task='face.analysis' AND ${eligibleResultSql()}`
}

export function observationScope({ userId, profileId }: ReadScope) {
  const profile = profileId === undefined ? Prisma.empty : Prisma.sql`AND a.profile_id=${profileId}`
  return Prisma.sql`a.user_id=${userId} AND s.available=TRUE AND ${eligibleObservation()} ${profile}`
}

export const observationOrder = Prisma.sql`f.gallery_at DESC, a.file_id, a.profile_id, a.slot, a.id`

export type Album = { kind: 'identity' | 'cluster'; id: string }

export function albumTarget({ kind, id }: Album) {
  return kind === 'identity' ? Prisma.sql`c.identity_id=${id}` : Prisma.sql`c.id=${id}`
}
