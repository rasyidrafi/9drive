import type { Hit, Point } from '../vector/types.js'
import { searchEvidence } from '../vector-search.js'
import { loadSources, type CurrentSource } from '../vector-source.js'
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
}

const dependencies = { isIndexCurrent, readAnchors, readDecisionSet, readFileFaces, readResultFaces, loadSources }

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

function canonicalReader(scope: RetrievalScope, deps: Dependencies) {
  const loaded = new Set<string>()
  const canonical = new Map<string, Canonical>()
  let decisionSet: ReturnType<typeof readDecisionSet> | undefined

  async function loadBatch(resultIds: string[]) {
    const rows = await deps.readResultFaces(scope, resultIds)
    const byId = new Map(rows.map((face) => [face.id, face]))
    for (const source of await deps.loadSources(scope.userId, resultIds)) {
      if (!belongsToScope(source, scope) || !resultIds.includes(source.id)) continue
      for (const entry of canonicalFaces(source, { scope, rows: byId })) {
        if (canonical.size >= MAX_CACHED_OBSERVATIONS) throw new EvidenceLimit()
        canonical.set(entry.point.id, entry)
      }
    }
  }

  return {
    canonical,
    references: () => decisionSet ??= deps.readDecisionSet(scope, {
      identities: MAX_IDENTITIES, observations: MAX_UNGROUPED_EVIDENCE,
    }),
    async load(ids: Iterable<string>) {
      const missing = [...new Set(ids)].filter((id) => !loaded.has(id))
      for (let offset = 0; offset < missing.length; offset += RESULT_BATCH_SIZE) {
        const batch = missing.slice(offset, offset + RESULT_BATCH_SIZE)
        await loadBatch(batch)
        for (const id of batch) loaded.add(id)
      }
    },
  }
}

type Reader = ReturnType<typeof canonicalReader>
type Expansion = { deps: Dependencies; scope: RetrievalScope; reader: Reader; config: PeopleConfig; origin: Canonical }

async function decisionNeighbors(reader: Reader, origin: Canonical) {
  const references = await reader.references()
  if (!references) return { entries: [], complete: false }
  await reader.load(references.map(face => face.resultId))
  const byFace = new Map([...reader.canonical.values()].map(ref => [ref.face.id, ref]))
  const entries = []
  for (const face of references) {
    if (face.id === origin.face.id || !hasVectorEvidence(face)) continue
    const ref = byFace.get(face.id)
    if (!ref) return { entries: [], complete: false }
    const score = cosine(origin.point.vector, ref.point.vector)
    if (score !== null && score >= evidenceFloor()) entries.push({ ...ref, score })
  }
  entries.sort((left, right) => right.score - left.score || left.face.id.localeCompare(right.face.id))
  return { entries, complete: true }
}

async function neighbors(reader: Reader, { scope, config, origin }: {
  scope: RetrievalScope; config: PeopleConfig; origin: Canonical
}) {
  const page = await searchEvidence(config.store, {
    space: scope.space, ownerId: scope.userId, vector: origin.point.vector, floor: evidenceFloor(),
  })
  if (page.saturated) return await decisionNeighbors(reader, origin)
  await reader.load(page.hits.map((hit) => hit.payload.resultId))
  const entries = []
  // WHY: The endpoint itself must be in the current index, even for an otherwise empty search.
  let complete = page.complete && page.hits.some((hit) => samePoint(hit, origin.point))
  for (const hit of page.hits) {
    const ref = reader.canonical.get(hit.id)
    if (!ref || !samePoint(hit, ref.point)) {
      complete = false
      continue
    }
    if (!hasVectorEvidence(ref.face)) continue
    const score = cosine(origin.point.vector, ref.point.vector)
    if (score !== null && score >= evidenceFloor() && ref.face.id !== origin.face.id) entries.push({ ...ref, score })
  }
  entries.sort((left, right) => right.score - left.score || left.face.id.localeCompare(right.face.id))
  return { entries, complete }
}

function include(result: Retrieval, refs: Iterable<Canonical>) {
  for (const { face, point } of refs) {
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
    if (row.space !== scope.space.profileId) result.complete = false
    else result.resultIds.push(row.resultId)
  }
}

type Batch = { scope: RetrievalScope; reader: Reader }

export function createRetriever(deps: Dependencies, batch?: Batch) {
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
      await reader.load([target.resultId])
      const origin = [...reader.canonical.values()].find(({ face }) => face.id === target.id)
      if (origin && hasVectorEvidence(origin.face)) await expand(result, { deps, scope, reader, config, origin })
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
async function expandMergeLinks(result: Retrieval, { scope, reader, config, origin, deps }: Expansion) {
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
  const reciprocal = await searchEndpoints(result, { endpoints, reader, scope, config })
  if (!reciprocal.complete) return
  await includeReferences(result, { scope, reader, deps, faces: reciprocal.faces })
  result.mergePeers.add(other)
}

async function expandNeighbors(result: Retrieval, { deps, scope, reader, config, origin }: Expansion) {
  const first = await neighbors(reader, { scope, config, origin })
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
  const reciprocal = await searchEndpoints(result, { endpoints: planned, reader, scope, config })
  result.expanded = new Set(planned.map(({ face }) => face.id))
  result.complete = reciprocal.complete
  if (!reciprocal.complete) return
  relevant.push(...reciprocal.faces)
  await includeConflicts(result, { deps, scope, endpoints: planned.map(({ face }) => face).concat(origin.face) })
  const finalProvisional = await includeReferences(result, { scope, reader, deps, faces: relevant })
  result.complete &&= !isCoreCandidate(seed) || finalProvisional.every(ref =>
    result.expanded.has(ref.face.id) || !meetsCreationFloor(origin, ref))
}

async function searchEndpoints(result: Retrieval, { endpoints, reader, scope, config }: {
  endpoints: Canonical[]; reader: Reader; scope: RetrievalScope; config: PeopleConfig
}) {
  const related: Face[] = []
  for (const endpoint of endpoints) {
    const next = await neighbors(reader, { scope, config, origin: endpoint })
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
