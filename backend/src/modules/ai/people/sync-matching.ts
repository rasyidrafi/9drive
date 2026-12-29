import type { Hit, Point } from '../vector/types.js'
import { searchEvidence } from '../vector-search.js'
import {
  loadSources,
  MAX_IGNORED_POINT_IDS,
  readIgnoredPointIds,
  type CurrentSource,
} from '../vector-source.js'
import type { PeopleConfig } from './config.js'
import { cosine, diverseEvidence, reciprocalEndpoints } from './retrieval-evidence.js'
import {
  isIndexCurrent,
  readAnchors,
  readDecisionSet,
  readFileFaces,
  readResultFaces,
  type RetrievalScope,
} from '../people-retrieval-rows.js'
import { peoplePolicy } from './policy.js'
import { hasVectorEvidence, isAnchor, representatives } from './representatives.js'
import { isCoreCandidate } from './match-evidence.js'
import { observe } from './sync-observations.js'
import type { Face } from './types.js'

const RESULT_BATCH_SIZE = 64
const MAX_CACHED_OBSERVATIONS = 4096
const MAX_SHARED_OBSERVATIONS = 1024
class EvidenceLimit extends Error {}
const MAX_CONFLICT_ROWS = 96
const MAX_IDENTITIES = 24
const MAX_UNGROUPED_EVIDENCE = 128
const MAX_RECIPROCAL_ENDPOINTS = 6
const evidenceFloor = () => peoplePolicy().review - peoplePolicy().margin

type Context = RetrievalScope & { config: PeopleConfig }
type Retrieval = {
  resultIds: string[]
  vectors: Map<string, number[]>
  candidates: Set<string>
  expanded: Set<string>
  mergePeers: Set<string>
  complete: boolean
  retry: boolean
}
type Canonical = { face: Face; point: Point }
type Dependencies = {
  isIndexCurrent: typeof isIndexCurrent
  readAnchors: typeof readAnchors
  readDecisionSet: typeof readDecisionSet
  readFileFaces: typeof readFileFaces
  readResultFaces: typeof readResultFaces
  loadSources: typeof loadSources
  readIgnoredPointIds: typeof readIgnoredPointIds
}

const dependencies = {
  isIndexCurrent, readAnchors, readDecisionSet, readFileFaces, readResultFaces, loadSources, readIgnoredPointIds,
}

function samePoint(hit: Hit, point: Point) {
  return hit.id === point.id && hit.payload.ownerId === point.payload.ownerId &&
    hit.payload.profileId === point.payload.profileId && hit.payload.resultId === point.payload.resultId &&
    hit.payload.fileId === point.payload.fileId &&
    hit.payload.slot === point.payload.slot && hit.payload.fingerprint === point.payload.fingerprint
}

export function belongsToScope(source: CurrentSource, { userId, space, scopeEpoch }: RetrievalScope) {
  return source.userId === userId && source.profileId === space.profileId && source.task === space.task &&
    source.modelId === space.modelId && source.modelRevision === space.modelRevision &&
    source.scopeEpoch === scopeEpoch && source.indexCollection === space.collection
}

export function canonicalFaces(source: CurrentSource, { scope, rows }: {
  scope: RetrievalScope; rows: ReadonlyMap<string, Face>
}): Canonical[] {
  const entries: Canonical[] = []
  for (const { face, point } of observe(scope.space, source)) {
    const row = rows.get(face.id)
    if (row?.resultId === face.resultId && row.space === scope.space.profileId && row.slot === face.slot && row.fileId === face.fileId) {
      entries.push({ face: row, point })
    }
  }
  return entries
}

type IgnoredValidation = { points: Map<string, Point>; faces: Map<string, Face> }
type Validation = { pointIds?: ReadonlySet<string>; faceIds?: ReadonlySet<string> }

function emptyIgnoredValidation(): IgnoredValidation {
  return { points: new Map(), faces: new Map() }
}

function mergeIgnoredValidation(target: IgnoredValidation, source: IgnoredValidation) {
  for (const [id, point] of source.points) target.points.set(id, point)
  for (const [id, face] of source.faces) target.faces.set(id, face)
}

function hasValidation({ pointIds, faceIds }: Validation) {
  return (pointIds?.size ?? 0) > 0 || (faceIds?.size ?? 0) > 0
}

function cacheCanonicalEntry({ canonical, ignored, entry, validation }: {
  canonical: Map<string, Canonical>; ignored: IgnoredValidation; entry: Canonical; validation: Validation
}) {
  if (entry.face.ignored) {
    if (validation.pointIds?.has(entry.point.id) === true) ignored.points.set(entry.point.id, entry.point)
    if (validation.faceIds?.has(entry.face.id) === true) ignored.faces.set(entry.face.id, entry.face)
    return
  }
  if (!canonical.has(entry.point.id) && canonical.size >= MAX_CACHED_OBSERVATIONS) throw new EvidenceLimit()
  canonical.set(entry.point.id, entry)
}

function cacheCanonicalEntries({ canonical, ignored, entries, validation }: {
  canonical: Map<string, Canonical>; ignored: IgnoredValidation; entries: Canonical[]; validation: Validation
}) {
  for (const entry of entries) cacheCanonicalEntry({ canonical, ignored, entry, validation })
}

function canonicalReader(scope: RetrievalScope, deps: Dependencies) {
  const loaded = new Set<string>()
  const canonical = new Map<string, Canonical>()
  let decisionSet: ReturnType<typeof readDecisionSet> | undefined

  async function loadBatch(resultIds: string[], validation: Validation): Promise<IgnoredValidation> {
    const rows = await deps.readResultFaces(scope, resultIds)
    const byId = new Map(rows.map((face) => [face.id, face]))
    const ignored = emptyIgnoredValidation()
    for (const source of await deps.loadSources(scope.userId, resultIds)) {
      if (!belongsToScope(source, scope) || !resultIds.includes(source.id)) continue
      cacheCanonicalEntries({
        canonical, ignored, entries: canonicalFaces(source, { scope, rows: byId }), validation,
      })
    }
    return ignored
  }

  async function loadBatches(resultIds: string[], validation: Validation) {
    const ignored = emptyIgnoredValidation()
    for (let offset = 0; offset < resultIds.length; offset += RESULT_BATCH_SIZE) {
      const batch = resultIds.slice(offset, offset + RESULT_BATCH_SIZE)
      mergeIgnoredValidation(ignored, await loadBatch(batch, validation))
      for (const id of batch) loaded.add(id)
    }
    return ignored
  }

  return {
    canonical,
    references: () => decisionSet ??= deps.readDecisionSet(scope, {
      identities: MAX_IDENTITIES, observations: MAX_UNGROUPED_EVIDENCE,
    }),
    async load(ids: Iterable<string>, validation: Validation = {}): Promise<IgnoredValidation> {
      const unique = [...new Set(ids)]
      const cached = unique.filter((id) => loaded.has(id))
      const missing = unique.filter((id) => !loaded.has(id))
      const result = await loadBatches(missing, validation)
      if (hasValidation(validation) && cached.length > 0) {
        mergeIgnoredValidation(result, await loadBatches(cached, validation))
      }
      return result
    },
  }
}

type Reader = ReturnType<typeof canonicalReader>
type Expansion = {
  deps: Dependencies
  scope: RetrievalScope
  reader: Reader
  config: PeopleConfig
  origin: Canonical
  excludedPointIds: string[]
}

async function decisionNeighbors(reader: Reader, origin: Canonical) {
  const references = await reader.references()
  if (!references) return { entries: [], complete: false }
  await reader.load(references.map(face => face.resultId))
  const byFace = new Map([...reader.canonical.values()].map(ref => [ref.face.id, ref]))
  const entries = []
  for (const face of references) {
    if (face.ignored || face.id === origin.face.id || !hasVectorEvidence(face)) continue
    const ref = byFace.get(face.id)
    if (!ref) return { entries: [], complete: false }
    const score = cosine(origin.point.vector, ref.point.vector)
    if (score !== null && score >= evidenceFloor()) entries.push({ ...ref, score })
  }
  entries.sort((left, right) => right.score - left.score || left.face.id.localeCompare(right.face.id))
  return { entries, complete: true }
}

function appendNeighbor({ entries, reader, origin, hit, ignoredPoints }: {
  entries: Array<Canonical & { score: number }>
  reader: Reader
  origin: Canonical
  hit: Hit
  ignoredPoints: ReadonlyMap<string, Point>
}) {
  const ref = reader.canonical.get(hit.id)
  if (!ref) {
    const ignored = ignoredPoints.get(hit.id)
    return ignored !== undefined && samePoint(hit, ignored)
  }
  if (!samePoint(hit, ref.point)) return false
  if (!hasVectorEvidence(ref.face)) return true
  const score = cosine(origin.point.vector, ref.point.vector)
  if (score !== null && score >= evidenceFloor() && ref.face.id !== origin.face.id) entries.push({ ...ref, score })
  return true
}

function collectNeighbors({ reader, origin, hits, ignoredPoints, complete }: {
  reader: Reader
  origin: Canonical
  hits: Hit[]
  ignoredPoints: ReadonlyMap<string, Point>
  complete: boolean
}) {
  const entries: Array<Canonical & { score: number }> = []
  for (const hit of hits) complete = appendNeighbor({ entries, reader, origin, hit, ignoredPoints }) && complete
  entries.sort((left, right) => right.score - left.score || left.face.id.localeCompare(right.face.id))
  return { entries, complete }
}

async function neighbors(reader: Reader, { deps, scope, config, origin, excludedPointIds }: {
  deps: Dependencies; scope: RetrievalScope; config: PeopleConfig; origin: Canonical; excludedPointIds: string[]
}) {
  const page = await searchEvidence(config.store, {
    space: scope.space, ownerId: scope.userId, vector: origin.point.vector, floor: evidenceFloor(),
    excludedPointIds,
    readIgnoredPointIds: deps.readIgnoredPointIds,
  })
  if (page.saturated) return await decisionNeighbors(reader, origin)
  const ignored = await reader.load(page.hits.map((hit) => hit.payload.resultId), {
    pointIds: new Set(page.hits.map((hit) => hit.id)),
  })
  // WHY: The endpoint itself must be in the current index, even for an otherwise empty search.
  const complete = page.complete && page.hits.some((hit) => samePoint(hit, origin.point))
  return collectNeighbors({ reader, origin, hits: page.hits, ignoredPoints: ignored.points, complete })
}

function include(result: Retrieval, refs: Iterable<Canonical>) {
  for (const { face, point } of refs) {
    if (!hasVectorEvidence(face)) continue
    result.resultIds.push(face.resultId)
    result.candidates.add(face.id)
    result.vectors.set(face.id, point.vector)
  }
}

function identities(faces: readonly Face[]) {
  return [...new Set(faces.flatMap(({ personId, suggestion, alternative }) =>
    [personId, suggestion, alternative].filter((id): id is string => Boolean(id)),
  ))]
}

async function includeReferences(result: Retrieval, { scope, reader, deps, faces }: {
  scope: RetrievalScope; reader: Reader; deps: Dependencies; faces: Face[]
}) {
  const ids = identities(faces)
  if (ids.length > MAX_IDENTITIES) result.complete = false
  const persons = ids.slice(0, MAX_IDENTITIES)
  const rows = await deps.readAnchors(scope, persons)
  const chosen = persons.flatMap((id) => {
    const { positive, negative } = representatives(rows, id)
    return [...positive, ...negative]
  })
  const provisionalIds = new Set(rows.filter((row) => row.provisional).map((row) => row.id))
  await reader.load(chosen.map((face) => face.resultId))
  const byFace = new Map([...reader.canonical.values()].map((ref) => [ref.face.id, ref]))
  const provisional: Canonical[] = []
  for (const face of chosen) {
    const ref = byFace.get(face.id)
    if (!ref) result.complete = false
    else {
      include(result, [ref])
      if (provisionalIds.has(face.id)) provisional.push(ref)
    }
  }
  return provisional
}

async function includeConflicts(result: Retrieval, { deps, scope, endpoints }: {
  deps: Dependencies; scope: RetrievalScope; endpoints: readonly Face[]
}) {
  const rows = await deps.readFileFaces(scope, {
    fileIds: [...new Set(endpoints.map((face) => face.fileId))], limit: MAX_CONFLICT_ROWS + 1,
  })
  if (rows.length > MAX_CONFLICT_ROWS) result.complete = false
  for (const row of rows.slice(0, MAX_CONFLICT_ROWS)) {
    if (row.ignored) continue
    if (row.space !== scope.space.profileId) result.complete = false
    else result.resultIds.push(row.resultId)
  }
}

type Batch = { scope: RetrievalScope; reader: Reader }

export function createRetriever(deps: Dependencies, batch?: Batch) {
  let ignoredPointIds: { key: string; value: Promise<string[]> } | undefined

  function exclusionsFor(scope: RetrievalScope) {
    const key = JSON.stringify([
      scope.userId, scope.space.profileId, scope.space.collection, scope.scopeEpoch, scope.revision,
    ])
    if (!ignoredPointIds || ignoredPointIds.key !== key) {
      ignoredPointIds = {
        key,
        value: deps.readIgnoredPointIds({ userId: scope.userId, space: scope.space }, MAX_IGNORED_POINT_IDS),
      }
    }
    return ignoredPointIds.value
  }

  function readerFor(scope: RetrievalScope) {
    if (!batch || batch.scope.userId !== scope.userId || batch.scope.space.profileId !== scope.space.profileId ||
      batch.scope.space.collection !== scope.space.collection || batch.scope.scopeEpoch !== scope.scopeEpoch ||
      batch.scope.revision !== scope.revision)
      return canonicalReader(scope, deps)
    if (batch.reader.canonical.size > MAX_SHARED_OBSERVATIONS) batch.reader = canonicalReader(scope, deps)
    return batch.reader
  }

  return async function retrieve(context: Context, target: Face): Promise<Retrieval> {
    const { space, config } = context
    const result: Retrieval = { resultIds: [target.resultId], vectors: new Map(), candidates: new Set(), expanded: new Set(),
      mergePeers: new Set(), complete: false, retry: false }
    if (space.profileId !== target.space || space.task !== 'face.analysis') return { ...result, retry: true }
    const scope: RetrievalScope = context
    const reader = readerFor(scope)
    try {
      const ignored = await reader.load([target.resultId], { faceIds: new Set([target.id]) })
      const origin = [...reader.canonical.values()].find(({ face }) => face.id === target.id)
      if (ignored.faces.has(target.id)) {
        result.complete = true
        result.resultIds = []
      }
      else if (origin && hasVectorEvidence(origin.face)) {
        const excludedPointIds = await exclusionsFor(scope)
        await expand(result, { deps, scope, reader, config, origin, excludedPointIds })
      }
      else result.retry = true
    } catch (error) {
      result.retry = !(error instanceof EvidenceLimit)
      result.complete = false
    }
    result.resultIds = [...new Set(result.resultIds)]
    const included = new Set(result.resultIds)
    for (const { face, point } of reader.canonical.values()) {
      if (included.has(face.resultId) && hasVectorEvidence(face)) result.vectors.set(face.id, point.vector)
    }
    return result
  }
}

function possibleSeed(face: Face) {
  // WHY: The matcher can clear a conflicting automatic incumbent before discovery.
  return face.personId === null || face.confirmed ? face : { ...face, personId: null, core: false }
}

function meetsCreationFloor(origin: Canonical, candidate: Canonical) {
  return (cosine(origin.point.vector, candidate.point.vector) ?? -1) >= peoplePolicy().create
}

async function expand(result: Retrieval, expansion: Expansion) {
  const { deps, scope, reader, origin } = expansion
  include(result, [origin])
  // WHY: Conclusive conflicts are actionable even when the remote index is unavailable.
  result.complete = true
  await includeConflicts(result, { deps, scope, endpoints: [origin.face] })
  await includeReferences(result, { scope, reader, deps, faces: [origin.face] })
  await expandNeighbors(result, expansion)
  if (isAnchor(origin.face)) await expandMergeLinks(result, expansion)
  await reader.load(result.resultIds)
  result.complete &&= await deps.isIndexCurrent(scope)
}

// WHY: A proposal needs competing-identity searches from both albums, not just a bridge in the first search.
async function expandMergeLinks(result: Retrieval, { scope, reader, config, origin, deps, excludedPointIds }: Expansion) {
  const own = origin.face.personId
  if (!result.complete || own === null) return
  const refs = [...reader.canonical.values()].filter(({ face }) => result.candidates.has(face.id) && isAnchor(face))
  const peers = refs.filter(ref => ref.face.personId !== own &&
    (cosine(origin.point.vector, ref.point.vector) ?? -1) >= peoplePolicy().merge)
  const albums = new Set(peers.map(({ face }) => face.personId))
  if (albums.size !== 1 || peers.length < 2) return
  const other = peers.at(0)?.face.personId
  if (other == null) return
  const faces = refs.map(ref => ref.face)
  const left = representatives(faces, own).positive
  const right = representatives(faces, other).positive
  if (left.length < 2 || right.length < 2) return
  const selected = new Set([...left, ...right])
  const endpoints = refs.filter(({ face }) => selected.has(face) && face.id !== origin.face.id)
  const reciprocal = await searchEndpoints(result, { deps, endpoints, reader, scope, config, excludedPointIds })
  if (!reciprocal.complete) return
  await includeReferences(result, { scope, reader, deps, faces: reciprocal.faces })
  result.mergePeers.add(other)
}

async function expandNeighbors(result: Retrieval, { deps, scope, reader, config, origin, excludedPointIds }: Expansion) {
  const first = await neighbors(reader, { deps, scope, config, origin, excludedPointIds })
  const selected = diverseEvidence(first.entries, origin.face)
  result.complete &&= first.complete
  const relevant = [origin.face, ...selected.map(({ face }) => face)]
  include(result, selected)
  const provisional = await includeReferences(result, { scope, reader, deps, faces: relevant })
  const seed = possibleSeed(origin.face)
  const partners = reciprocalEndpoints(selected, seed)
  const closeProvisional = isCoreCandidate(seed) ? provisional.filter((ref) => meetsCreationFloor(origin, ref)) : []
  const planned = [...closeProvisional, ...partners].slice(0, MAX_RECIPROCAL_ENDPOINTS)
  if (!result.complete) return
  const reciprocal = await searchEndpoints(result, { deps, endpoints: planned, reader, scope, config, excludedPointIds })
  result.expanded = new Set(planned.map(({ face }) => face.id))
  result.complete = reciprocal.complete
  if (!reciprocal.complete) return
  relevant.push(...reciprocal.faces)
  await includeConflicts(result, { deps, scope, endpoints: planned.map(({ face }) => face).concat(origin.face) })
  const finalProvisional = await includeReferences(result, { scope, reader, deps, faces: relevant })
  result.complete &&= !isCoreCandidate(seed) || finalProvisional.every(ref =>
    result.expanded.has(ref.face.id) || !meetsCreationFloor(origin, ref))
}

async function searchEndpoints(result: Retrieval, { deps, endpoints, reader, scope, config, excludedPointIds }: {
  deps: Dependencies; endpoints: Canonical[]; reader: Reader; scope: RetrievalScope; config: PeopleConfig; excludedPointIds: string[]
}) {
  const related: Face[] = []
  for (const endpoint of endpoints) {
    const next = await neighbors(reader, { deps, scope, config, origin: endpoint, excludedPointIds })
    const evidence = diverseEvidence(next.entries, endpoint.face)
    include(result, evidence)
    related.push(...evidence.map(({ face }) => face))
    if (!next.complete) return { faces: related, complete: false }
  }
  return { faces: related, complete: true }
}

export function batchRetriever(context: Context) {
  const scope: RetrievalScope = context
  const deps = { ...dependencies, isIndexCurrent: () => current ??= isIndexCurrent(scope) }
  let current: Promise<boolean> | undefined
  const retrieve = createRetriever(deps, { scope, reader: canonicalReader(scope, deps) })
  return (face: Face) => retrieve(context, face)
}
