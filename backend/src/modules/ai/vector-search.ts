import { HttpError } from '../../utils/http-error.js'
import { derivePoints, findSpace } from './vector/points.js'
import {
  loadSources,
  MAX_IGNORED_POINT_IDS,
  MAX_IGNORED_SCAN_COUNT,
  readIgnoredPointIds,
  type CurrentSource,
} from './vector-source.js'
import { MAX_EXCLUDED_POINT_IDS } from './vector/types.js'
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
const MAX_IGNORED_SEARCH_PAGES = Math.ceil(MAX_IGNORED_SCAN_COUNT / SEARCH_PAGE_SIZE) + 1
const MAX_SEARCH_PAGE_BUDGET = MAX_SEARCH_PAGES + MAX_IGNORED_SEARCH_PAGES
const EVIDENCE_PAGE_SIZE = 64
const MAX_EVIDENCE_PAGES = 4
const MAX_EVIDENCE_HITS = EVIDENCE_PAGE_SIZE * MAX_EVIDENCE_PAGES
const MAX_IGNORED_EVIDENCE_PAGES = Math.ceil(MAX_IGNORED_SCAN_COUNT / EVIDENCE_PAGE_SIZE) + 1
const MAX_EVIDENCE_PAGE_BUDGET = MAX_EVIDENCE_PAGES + MAX_IGNORED_EVIDENCE_PAGES
// WHY: Qdrant compares float32 vectors; the matcher compares canonical vectors.
const SCORE_ROUNDING_BUFFER = 0.0001
const NOT_FOUND_STATUS = 404
const UNAVAILABLE_STATUS = 503

function searchPageBudget(ignoredCount: number) {
  const ignoredPages = Math.ceil(Math.min(ignoredCount, MAX_IGNORED_SCAN_COUNT) / SEARCH_PAGE_SIZE)
  return Math.min(MAX_SEARCH_PAGE_BUDGET, MAX_SEARCH_PAGES + ignoredPages + (ignoredPages ? 1 : 0))
}

function evidencePageBudget(ignoredCount: number) {
  const ignoredPages = Math.ceil(Math.min(ignoredCount, MAX_IGNORED_SCAN_COUNT) / EVIDENCE_PAGE_SIZE)
  return Math.min(MAX_EVIDENCE_PAGE_BUDGET, MAX_EVIDENCE_PAGES + ignoredPages + (ignoredPages ? 1 : 0))
}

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

async function ignoredPoints(
  scope: { userId: string; space: Space },
  points?: readonly { resultId: string; slot: number }[],
) {
  try {
    return new Set(await readIgnoredPointIds({ ...scope, points }, MAX_IGNORED_POINT_IDS))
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

function currentReference(
  rows: CurrentSource[],
  { userId, space, reference }: { userId: string; space: Space; reference: Point },
) {
  const source = rows.find(row => row.id === reference.payload.resultId && row.userId === userId)
  if (!source || !findSpace([space], source)) throw notFound()
  if (source.indexCollection !== space.collection) throw unavailable()
  const canonical = canonicalCandidates(rows, { userId, space })
  const fresh = canonical.get(reference.id)
  if (!fresh || !isExactPayload(reference.payload, fresh)) throw notFound()
  return canonical
}

function acceptedCandidates({ candidates, canonical, ignored }: {
  candidates: Hit[]
  canonical: Map<string, Point>
  ignored: Set<string>
}) {
  const accepted: Hit[] = []
  const ignoredPointIds = new Set<string>()
  for (const hit of candidates) {
    if (ignored.has(hit.id)) {
      ignoredPointIds.add(hit.id)
      continue
    }
    const point = canonical.get(hit.id)
    if (!point || !isExactPayload(hit.payload, point)) continue
    canonical.delete(hit.id)
    accepted.push(hit)
  }
  return { accepted, ignoredPointIds: [...ignoredPointIds] }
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
  const ignored = await ignoredPoints({ userId, space }, [
    { resultId: reference.payload.resultId, slot: reference.payload.slot },
    ...candidates.map(({ payload }) => ({ resultId: payload.resultId, slot: payload.slot })),
  ])
  if (ignored.has(reference.id)) throw notFound()
  const canonical = currentReference(rows, { userId, space, reference })
  return acceptedCandidates({ candidates, canonical, ignored })
}

async function collectSimilar(
  { store, userId, space, reference, limit, excludedPointIds }: {
    store: Store
    userId: string
    space: Space
    reference: Point
    limit: number
    excludedPointIds: Set<string>
  },
) {
  let accepted: Hit[] = []
  const ignoredPointIds = new Set<string>()
  let pageBudget = MAX_SEARCH_PAGES
  for (let page = 0; page < pageBudget; page++) {
    const hits = await searchPage(store, {
      space,
      ownerId: userId,
      vector: reference.vector,
      limit: SEARCH_PAGE_SIZE,
      offset: page * SEARCH_PAGE_SIZE,
      ...(excludedPointIds.size ? {
        excludedPointIds: [...excludedPointIds].slice(0, MAX_EXCLUDED_POINT_IDS),
      } : {}),
    })
    const candidates = [
      ...accepted,
      ...hits.filter(hit =>
        hasScope(hit.payload, { ownerId: userId, profileId: space.profileId }) &&
        hit.id !== reference.id && Number.isFinite(hit.score)),
    ]
    const rechecked = await recheckCandidates(candidates, { userId, space, reference })
    accepted = rechecked.accepted
    for (const id of rechecked.ignoredPointIds) ignoredPointIds.add(id)
    pageBudget = searchPageBudget(ignoredPointIds.size)
    if (accepted.length >= limit || hits.length < SEARCH_PAGE_SIZE) break
    if (page + 1 >= pageBudget) throw unavailable()
  }
  return accepted
}

export async function searchSimilar(
  { store, spaces }: VectorConfig,
  { userId, input }: { userId: string; input: SimilarityInput },
): Promise<SimilarityResult> {
  validateInput(input)
  const { resultId, slot, limit } = input
  const { space, reference } = await loadReference(spaces, { userId, resultId, slot })
  await recheckCandidates([], { userId, space, reference })
  const excludedPointIds = await ignoredPoints({ userId, space })
  if (!(await store.contains({ space, point: reference }).catch(() => false))) throw unavailable()
  await recheckCandidates([], { userId, space, reference })
  const accepted = await collectSimilar({ store, userId, space, reference, limit, excludedPointIds })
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

async function pageIgnoredPointIds(
  { readIgnored, ownerId, space, hits, hasOverflow }: {
    readIgnored: typeof readIgnoredPointIds
    ownerId: string
    space: Space
    hits: Hit[]
    hasOverflow: boolean
  },
) {
  if (!hasOverflow || hits.length === 0) return []
  return await readIgnored({
    userId: ownerId,
    space,
    points: hits.map(({ payload }) => ({ resultId: payload.resultId, slot: payload.slot })),
  }, Math.min(hits.length, MAX_IGNORED_POINT_IDS))
}

function appendEvidenceHits(
  { next, payloadScope, excluded, seen, hits, ignored }: {
    next: Hit[]
    payloadScope: { ownerId: string; profileId: string }
    excluded: Set<string>
    seen: Set<string>
    hits: Hit[]
    ignored: Set<string>
  },
): 'invalid' | 'saturated' | 'appended' {
  let limitReached = false
  for (const hit of next) {
    if (seen.has(hit.id) || !hasScope(hit.payload, payloadScope))
      return 'invalid'
    seen.add(hit.id)
    if (excluded.has(hit.id)) {
      ignored.add(hit.id)
      continue
    }
    if (hits.length < MAX_EVIDENCE_HITS) hits.push(hit)
    if (hits.length >= MAX_EVIDENCE_HITS) limitReached = true
  }
  return limitReached ? 'saturated' : 'appended'
}

type EvidenceScope = Omit<SearchOptions, 'limit' | 'offset' | 'scoreThreshold' | 'readIgnoredPointIds'>
type EvidenceReader = NonNullable<SearchOptions['readIgnoredPointIds']>

type EvidenceState = {
  scope: EvidenceScope
  payloadScope: { ownerId: string; profileId: string }
  readIgnored: EvidenceReader
  knownIgnored: Set<string>
  prefilterIds: string[]
  hasOverflow: boolean
  hits: Hit[]
  seen: Set<string>
  ignoredPointIds: Set<string>
}

async function createEvidenceState(
  scope: EvidenceScope,
  readIgnored: EvidenceReader,
): Promise<EvidenceState> {
  const excludedPointIds = scope.excludedPointIds ??
    await readIgnored({ userId: scope.ownerId, space: scope.space }, MAX_IGNORED_POINT_IDS)
  const knownIgnored = new Set(excludedPointIds)
  return {
    scope,
    payloadScope: { ownerId: scope.ownerId, profileId: scope.space.profileId },
    readIgnored,
    knownIgnored,
    prefilterIds: [...knownIgnored].slice(0, MAX_EXCLUDED_POINT_IDS),
    hasOverflow: knownIgnored.size > MAX_EXCLUDED_POINT_IDS,
    hits: [],
    seen: new Set(),
    ignoredPointIds: new Set(),
  }
}

async function searchEvidencePage(
  { store, state, floor, page }: {
    store: Store
    state: EvidenceState
    floor: number
    page: number
  },
): Promise<'invalid' | 'saturated' | 'complete' | 'continue'> {
  const { scope } = state
  const next = await store.search({
    ...scope,
    limit: EVIDENCE_PAGE_SIZE,
    offset: page * EVIDENCE_PAGE_SIZE,
    scoreThreshold: Math.max(-1, floor - SCORE_ROUNDING_BUFFER),
    ...(state.prefilterIds.length ? { excludedPointIds: state.prefilterIds } : {}),
  })
  if (next.length > EVIDENCE_PAGE_SIZE) return 'invalid'
  const exactIgnored = await pageIgnoredPointIds({
    readIgnored: state.readIgnored,
    ownerId: scope.ownerId,
    space: scope.space,
    hits: next,
    hasOverflow: state.hasOverflow,
  })
  const appendResult = appendEvidenceHits({
    next,
    payloadScope: state.payloadScope,
    excluded: new Set([...state.knownIgnored, ...exactIgnored]),
    seen: state.seen,
    hits: state.hits,
    ignored: state.ignoredPointIds,
  })
  if (appendResult === 'invalid' || appendResult === 'saturated') return appendResult
  return next.length < EVIDENCE_PAGE_SIZE ? 'complete' : 'continue'
}

export async function searchEvidence(
  store: Store,
  options: Omit<SearchOptions, 'limit' | 'offset' | 'scoreThreshold'> & { floor: number },
): Promise<{ hits: Hit[]; complete: boolean; saturated?: boolean }> {
  const { floor, readIgnoredPointIds: suppliedReader, ...scope } = options
  const readIgnored = suppliedReader ?? readIgnoredPointIds
  const state = await createEvidenceState(scope, readIgnored)
  for (let page = 0; page < evidencePageBudget(state.ignoredPointIds.size); page++) {
    const result = await searchEvidencePage({ store, state, floor, page })
    if (result === 'invalid') return { hits: state.hits, complete: false }
    if (result === 'saturated') return { hits: state.hits, complete: false, saturated: true }
    if (result === 'complete') return { hits: state.hits, complete: true }
  }
  return { hits: state.hits, complete: false, saturated: true }
}
