import { HttpError } from '../../utils/http-error.js'
import { derivePoints, findSpace } from './vector/points.js'
import { loadSources, type CurrentSource } from './vector-source.js'
import type {
  Hit,
  Payload,
  Point,
  SearchOptions,
  Space,
  Store,
  VectorConfig,
} from './vector/types.js'

export type SimilarityInput = { resultId: string; slot: number; limit: number }
export type SimilarityMatch = { fileId: string; resultId: string; slot: number; score: number }
export type SimilarityResult = { profileId: string; matches: SimilarityMatch[] }

const MAX_LIMIT = 100
const SEARCH_PAGE_SIZE = 100
const MAX_SEARCH_PAGES = 200
const EVIDENCE_PAGE_SIZE = 64
const MAX_EVIDENCE_PAGES = 4
// WHY: Qdrant compares float32 vectors; the matcher compares canonical vectors.
const SCORE_ROUNDING_BUFFER = 0.0001
const NOT_FOUND_STATUS = 404
const UNAVAILABLE_STATUS = 503

const notFound = () =>
  new HttpError(NOT_FOUND_STATUS, 'AI_SIMILARITY_NOT_FOUND', 'Similarity reference not found.')
const unavailable = () =>
  new HttpError(
    UNAVAILABLE_STATUS,
    'AI_SIMILARITY_UNAVAILABLE',
    'Similarity search is unavailable.',
  )

function isExactPayload(payload: Payload, point: Point) {
  return (
    payload.ownerId === point.payload.ownerId &&
    payload.resultId === point.payload.resultId && payload.profileId === point.payload.profileId &&
    payload.fileId === point.payload.fileId &&
    payload.slot === point.payload.slot &&
    payload.fingerprint === point.payload.fingerprint
  )
}

async function current(userId: string, ids: string[]): Promise<CurrentSource[]> {
  try {
    return await loadSources(userId, ids)
  } catch {
    throw unavailable()
  }
}

function validateInput(input: SimilarityInput) {
  const { resultId, slot, limit } = input
  if (
    !resultId ||
    !Number.isSafeInteger(slot) ||
    slot < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_LIMIT
  ) {
    throw notFound()
  }
}

async function loadReference(
  spaces: Space[],
  { userId, resultId, slot }: Omit<SimilarityInput, 'limit'> & { userId: string },
) {
  const source = (await current(userId, [resultId])).at(0)
  if (!source || source.userId !== userId || source.id !== resultId) throw notFound()
  const space = findSpace(spaces, source)
  if (!space) throw unavailable()
  let reference: Point | undefined
  try {
    reference = derivePoints(space, source).find((point) => point.payload.slot === slot)
  } catch {
    throw notFound()
  }
  if (!reference) throw notFound()
  if (source.indexCollection !== space.collection) throw unavailable()
  return { space, reference }
}

async function searchPage(store: Store, options: SearchOptions) {
  try {
    return await store.search(options)
  } catch {
    throw unavailable()
  }
}

function hasScope(payload: Payload | null | undefined, scope: { ownerId: string; profileId: string }) {
  return payload?.ownerId === scope.ownerId && payload.profileId === scope.profileId
}

function canonicalCandidates(rows: CurrentSource[], { userId, space }: { userId: string; space: Space }) {
  const points = new Map<string, Point>()
  for (const row of rows) {
    if (row.userId !== userId || row.indexCollection !== space.collection || !findSpace([space], row)) continue
    try {
      for (const point of derivePoints(space, row)) points.set(point.id, point)
    } catch {
      continue
    }
  }
  return points
}

async function recheckCandidates(
  candidates: Hit[],
  {
    userId,
    space,
    reference,
  }: {
    userId: string
    space: Space
    reference: Point
  },
) {
  // WHY: Recheck the reference and earlier pages in one current snapshot after every remote call.
  const ids = [...new Set([reference.payload.resultId, ...candidates.map((hit) => hit.payload.resultId)])]
  const rows = await current(userId, ids)
  const source = rows.find(row => row.id === reference.payload.resultId && row.userId === userId)
  if (!source || !findSpace([space], source)) throw notFound()
  if (source.indexCollection !== space.collection) throw unavailable()
  const canonical = canonicalCandidates(rows, { userId, space })
  const fresh = canonical.get(reference.id)
  if (!fresh || !isExactPayload(reference.payload, fresh)) throw notFound()
  return candidates.filter((hit) => {
    const point = canonical.get(hit.id)
    if (!point || !isExactPayload(hit.payload, point)) return false
    canonical.delete(hit.id)
    return true
  })
}

export async function searchSimilar(
  { store, spaces }: VectorConfig,
  { userId, input }: { userId: string; input: SimilarityInput },
): Promise<SimilarityResult> {
  validateInput(input)
  const { resultId, slot, limit } = input
  const { space, reference } = await loadReference(spaces, { userId, resultId, slot })
  if (!(await store.contains({ space, point: reference }).catch(() => false))) throw unavailable()
  await recheckCandidates([], { userId, space, reference })
  const scope = { ownerId: userId, profileId: space.profileId }

  let accepted: Hit[] = []
  for (let page = 0; page < MAX_SEARCH_PAGES; page++) {
    const hits = await searchPage(store, {
      space,
      ownerId: userId,
      vector: reference.vector,
      limit: SEARCH_PAGE_SIZE,
      offset: page * SEARCH_PAGE_SIZE,
    })
    const candidates = [
      ...accepted,
      ...hits.filter(
        (hit) =>
          hasScope(hit.payload, scope) && hit.id !== reference.id && Number.isFinite(hit.score),
      ),
    ]
    accepted = await recheckCandidates(candidates, { userId, space, reference })
    if (accepted.length >= limit || hits.length < SEARCH_PAGE_SIZE) break
  }
  const matches = accepted.map(({ payload: { resultId, fileId, slot }, score }) => ({
    resultId,
    fileId,
    slot,
    score,
  }))
  matches.sort(
    (left, right) =>
      right.score - left.score || left.resultId.localeCompare(right.resultId) || left.slot - right.slot,
  )
  return { profileId: space.profileId, matches: matches.slice(0, limit) }
}

export async function searchEvidence(
  store: Store,
  options: Omit<SearchOptions, 'limit' | 'offset' | 'scoreThreshold'> & { floor: number },
): Promise<{ hits: Hit[]; complete: boolean; saturated?: boolean }> {
  const { floor, ...scope } = options
  const payloadScope = { ownerId: scope.ownerId, profileId: scope.space.profileId }
  const hits: Hit[] = []
  const seen = new Set<string>()
  for (let page = 0; page < MAX_EVIDENCE_PAGES; page++) {
    const next = await store.search({
      ...scope,
      limit: EVIDENCE_PAGE_SIZE,
      offset: page * EVIDENCE_PAGE_SIZE,
      scoreThreshold: Math.max(-1, floor - SCORE_ROUNDING_BUFFER),
    })
    if (next.length > EVIDENCE_PAGE_SIZE) return { hits, complete: false }
    for (const hit of next) {
      if (seen.has(hit.id) || !hasScope(hit.payload, payloadScope)) return { hits, complete: false }
      seen.add(hit.id)
      hits.push(hit)
    }
    if (next.length < EVIDENCE_PAGE_SIZE) return { hits, complete: true }
  }
  return { hits, complete: false, saturated: true }
}
