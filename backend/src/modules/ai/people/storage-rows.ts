import type { AiPeopleFace, AiPerson, Prisma } from '@prisma/client'
import type { Face, Person } from './types.js'

function strings(json: Prisma.JsonValue) {
  return Array.isArray(json) ? json.filter((value) => typeof value === 'string') : []
}

export function readPerson(row: AiPerson): Person {
  const { id, name, hidden, coverId, provisional, separated } = row
  return { id, name, hidden, coverId, provisional, separated: strings(separated) }
}

export function readFace(row: AiPeopleFace & { rejections: { personId: string }[] }): Face {
  const { id, jobId, fileId, slot, space, personId, confirmed, core, quality, evidenceKey,
    frames, suggestion, alternative, skipped, rejections } = row
  return {
    id, jobId, fileId, slot, space, personId, confirmed, core, quality, evidenceKey,
    frames: Array.isArray(frames) ? frames.filter((value) => typeof value === 'number') : [],
    suggestion, alternative, skipped, rejected: rejections.map((rejection) => rejection.personId),
  }
}

export function personData(person: Person) {
  const { name, hidden, coverId, provisional, separated } = person
  return { name, hidden, coverId, provisional: !!provisional, separated: separated ?? [] }
}

export function faceDecision(face: Face) {
  const { personId, confirmed, core, suggestion, alternative, skipped } = face
  return { personId, confirmed, core: !!core, suggestion, alternative: alternative ?? null, skipped }
}

export function faceData(userId: string, face: Face): Prisma.AiPeopleFaceCreateManyInput {
  const { id, jobId, fileId, slot, space, quality, evidenceKey, frames } = face
  return {
    id, userId, jobId, fileId, slot, space, quality: quality ?? 0, evidenceKey: evidenceKey ?? fileId,
    frames: frames ?? [], ...faceDecision(face),
  }
}
