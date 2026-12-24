import { HttpError } from '../../../utils/http-error.js'
import { derivePoints, findSpace } from './points.js'
import { loadSources } from './source.js'
import type { Hit, Payload, Point, Source, VectorConfig } from './types.js'

export type SimilarityInput = { jobId: string; slot: number; limit: number }
export type SimilarityMatch = { fileId: string; jobId: string; slot: number; score: number }
export type SimilarityResult = { matches: SimilarityMatch[] }

const MAX_LIMIT = 100
const SEARCH_PAGE_SIZE = 100
const MAX_SEARCH_PAGES = 200

const notFound = () => new HttpError(404, 'AI_SIMILARITY_NOT_FOUND', 'Similarity reference not found.')
const unavailable = () => new HttpError(503, 'AI_SIMILARITY_UNAVAILABLE', 'Similarity search is unavailable.')

function isExactPayload(payload: Payload, point: Point) {
  return payload.ownerId === point.payload.ownerId && payload.jobId === point.payload.jobId
    && payload.fileId === point.payload.fileId && payload.slot === point.payload.slot
    && payload.fingerprint === point.payload.fingerprint
}

async function current(userId: string, ids: string[]): Promise<Source[]> {
  try { return await loadSources(userId, ids) } catch { throw unavailable() }
}

export async function searchSimilar(
  { store, spaces }: VectorConfig, userId: string, input: SimilarityInput,
): Promise<SimilarityResult> {
  const { jobId, slot, limit } = input
  if (!jobId || !Number.isSafeInteger(slot) || slot < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw notFound()
  }
  const [source] = await current(userId, [jobId])
  const space = source && findSpace(spaces, source)
  if (!space || source.userId !== userId || source.id !== jobId) throw notFound()
  let reference: Point | undefined
  try { reference = derivePoints(space, source).find(point => point.payload.slot === slot) } catch { throw notFound() }
  if (!reference) throw notFound()
  if (!await store.healthy().catch(() => false)) throw unavailable()

  let accepted: Hit[] = []
  for (let page = 0; page < MAX_SEARCH_PAGES; page++) {
    let hits: Hit[]
    try {
      hits = await store.search(space, userId, reference.vector, SEARCH_PAGE_SIZE, page * SEARCH_PAGE_SIZE)
    } catch { throw unavailable() }
    const candidates = [...accepted, ...hits.filter(hit => hit.payload?.ownerId === userId &&
      hit.id !== reference.id && Number.isFinite(hit.score))]
    // Recheck the reference AND earlier pages in one current MySQL snapshot
    // after every remote call. No transaction spans external I/O. Another
    // face in the same picture is a valid candidate, unlike the queried slot.
    const ids = [...new Set([jobId, ...candidates.map(hit => hit.payload.jobId)])]
    const canonical = new Map<string, Point>()
    for (const row of await current(userId, ids)) {
      if (row.userId !== userId || findSpace(spaces, row) !== space) continue
      try {
        for (const point of derivePoints(space, row)) canonical.set(point.id, point)
      } catch { /* Ineligible result: ignore any remaining indexed points. */ }
    }
    const fresh = canonical.get(reference.id)
    if (!fresh || !isExactPayload(reference.payload, fresh)) throw notFound()
    accepted = candidates.filter(hit => {
      const point = canonical.get(hit.id)
      if (!point || !isExactPayload(hit.payload, point)) return false
      canonical.delete(hit.id)
      return true
    })
    if (accepted.length >= limit || hits.length < SEARCH_PAGE_SIZE) break
  }
  const matches = accepted.map(({ payload: { jobId, fileId, slot }, score }) => ({ jobId, fileId, slot, score }))
  matches.sort((a, b) => b.score - a.score || a.jobId.localeCompare(b.jobId) || a.slot - b.slot)
  return { matches: matches.slice(0, limit) }
}
