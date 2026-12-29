import type { AiCluster, AiPeopleFace, PeopleIdentity, Prisma } from '@prisma/client'
import type { Face, Person } from './types.js'

function strings(json: Prisma.JsonValue) {
  return Array.isArray(json) ? json.filter((value) => typeof value === 'string') : []
}

export function readPerson(row: AiCluster & { identity: PeopleIdentity | null }): Person {
  const { id, identityId, identity, provisional, separated } = row
  return { id, identityId, name: identity?.name ?? null, hidden: identity?.hidden ?? false,
    coverId: identity?.coverId ?? null, provisional, separated: strings(separated) }
}

export function readFace(row: AiPeopleFace & { rejections: { clusterId: string }[] }): Face {
  const { id, resultId, fileId, slot, profileId: space, clusterId: personId, confirmed, core, quality, evidenceKey,
    frames, suggestion, alternative, skipped, rejections } = row
  return {
    id, resultId, fileId, slot, space, personId, confirmed, core, quality, evidenceKey,
    frames: Array.isArray(frames) ? frames.filter((value) => typeof value === 'number') : [],
    suggestion, alternative, skipped, ...(row.ignored ? { ignored: true } : {}),
    ...(row.sampleIndex >= 0 ? { sampleIndex: row.sampleIndex } : {}), rejected: rejections.map((rejection) => rejection.clusterId),
  }
}

export function personData(person: Person) {
  const { provisional, separated } = person
  return { provisional: !!provisional, separated: separated ?? [] }
}

export function faceDecision(face: Face) {
  const { personId, confirmed, core, suggestion, alternative, skipped } = face
  return { clusterId: personId, confirmed, core: !!core, suggestion, alternative: alternative ?? null, skipped,
    ignored: !!face.ignored }
}

export function faceData(userId: string, face: Face): Prisma.AiPeopleFaceCreateManyInput {
  const { id, resultId, fileId, slot, space: profileId, quality, evidenceKey, frames } = face
  return {
    id, userId, resultId, fileId, slot, profileId, quality: quality ?? 0, evidenceKey: evidenceKey ?? fileId,
    frames: frames ?? [], ...faceDecision(face),
  }
}
