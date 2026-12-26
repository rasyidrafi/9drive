import { findSpace } from '../vector/points.js'
import { searchSimilar } from '../vector-search.js'
import { loadSources } from '../vector-source.js'
import type { PeopleConfig } from './config.js'
import { match } from './match.js'
import { observe } from './sync-observations.js'
import type { Book, Face } from './types.js'

const NEAREST_FACE_LIMIT = 100
const DIRECT_REFERENCE_LIMIT = 64
const VECTOR_SOURCE_BATCH_SIZE = 64

type MatchContext = {
  config: PeopleConfig
  userId: string
  ids: readonly string[]
  active: ReadonlySet<string>
}

export function activeFace(faces: ReadonlyMap<string, Face>, id: string): Face {
  const face = faces.get(id)
  if (face === undefined) throw new Error('Active face is missing from the people book')
  return face
}

function sourceSlot(ref: Pick<Face, 'jobId' | 'slot'>): string {
  return `${ref.jobId}:${ref.slot}`
}

type References = {
  id: string
  face: Face
  active: ReadonlyMap<string, Face>
  candidates: Set<string>
}

// WHY: Bound direct references; a partial automatic group must not look stronger merely because a distant member fell outside top K.
function includeDirectReferences({ id, face, active, candidates }: References, jobs: Set<string>) {
  const persons = new Set(
    [...candidates, id]
      .map((key) => activeFace(active, key).personId)
      .filter((key) => key !== null && key !== ''),
  )
  const similarGroup = (ref: Face) =>
    (ref.confirmed && ref.personId !== null && persons.has(ref.personId)) ||
    ref.rejected.some((personId) => persons.has(personId))
  let added = 0
  for (const [key, ref] of active) {
    if (face.space !== ref.space || candidates.has(key) || key === id || !similarGroup(ref))
      continue
    if (added >= DIRECT_REFERENCE_LIMIT) break
    jobs.add(ref.jobId)
    candidates.add(key)
    added++
  }
}

async function collectCandidates(
  { config, userId }: MatchContext,
  { id, face, active }: Omit<References, 'candidates'>,
) {
  const { matches } = await searchSimilar(config, {
    userId,
    input: { jobId: face.jobId, slot: face.slot, limit: NEAREST_FACE_LIMIT },
  })
  const keys = new Set(matches.map(sourceSlot))
  const candidates = new Set(
    [...active].filter(([, ref]) => keys.has(sourceSlot(ref))).map(([id]) => id),
  )
  const jobs = new Set([face.jobId])
  for (const id of candidates) jobs.add(activeFace(active, id).jobId)
  includeDirectReferences({ id, face, active, candidates }, jobs)
  return { candidates, jobs: [...jobs] }
}

async function loadVectors(
  { config, userId, active }: MatchContext,
  { jobs, collection }: { jobs: string[]; collection: string },
) {
  const vectors = new Map<string, number[]>()
  for (let offset = 0; offset < jobs.length; offset += VECTOR_SOURCE_BATCH_SIZE) {
    for (const row of await loadSources(
      userId,
      jobs.slice(offset, offset + VECTOR_SOURCE_BATCH_SIZE),
    )) {
      const space = findSpace(config.spaces, row)
      if (space?.collection !== collection) continue
      for (const { face, vector } of observe(space, row)) {
        if (active.has(face.id)) vectors.set(face.id, vector)
      }
    }
  }
  return vectors
}

export async function matchFace(
  context: MatchContext,
  { book, id }: { book: Book; id: string },
): Promise<Book | undefined> {
  const allFaces = new Map(Object.entries(book.faces))
  const active = new Map(context.ids.map((key) => [key, activeFace(allFaces, key)]))
  const face = activeFace(active, id)
  const { candidates, jobs } = await collectCandidates(context, { id, face, active })
  const vectors = await loadVectors(context, { jobs, collection: face.space })
  if (!vectors.has(id)) return
  const rules = context.config.rules.get(face.space)
  if (rules === undefined) throw new Error('Missing matching rules for face space')
  const decision = match(
    { people: book.people, faces: Object.fromEntries(active) },
    { target: id, vectors, candidates, calibration: rules },
  )
  return { people: decision.people, faces: { ...book.faces, ...decision.faces } }
}
