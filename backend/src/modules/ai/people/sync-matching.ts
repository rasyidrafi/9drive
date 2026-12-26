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
  readJobFaces,
  type RetrievalScope,
} from '../people-retrieval-rows.js'
import { POLICY } from './policy.js'
import { isAnchor, representatives } from './representatives.js'
import { isCoreCandidate } from './match-evidence.js'
import { observe } from './sync-observations.js'
import type { Face } from './types.js'

const JOB_BATCH_SIZE = 64
const MAX_CACHED_OBSERVATIONS = 4096
const MAX_SHARED_OBSERVATIONS = 1024
class EvidenceLimit extends Error {}
const MAX_CONFLICT_ROWS = 96
const MAX_IDENTITIES = 24
const MAX_UNGROUPED_EVIDENCE = 128
const MAX_RECIPROCAL_ENDPOINTS = 6
const EVIDENCE_FLOOR = POLICY.review - POLICY.margin

type Context = { userId: string; config: PeopleConfig }
type Retrieval = {
  jobIds: string[]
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
  readJobFaces: typeof readJobFaces
  loadSources: typeof loadSources
}

const dependencies = { isIndexCurrent, readAnchors, readDecisionSet, readFileFaces, readJobFaces, loadSources }

function samePoint(hit: Hit, point: Point) {
  return hit.id === point.id && hit.payload.ownerId === point.payload.ownerId &&
    hit.payload.jobId === point.payload.jobId && hit.payload.fileId === point.payload.fileId &&
    hit.payload.slot === point.payload.slot && hit.payload.fingerprint === point.payload.fingerprint
}

function belongsToScope(source: CurrentSource, { userId, space }: RetrievalScope) {
  return source.userId === userId && source.task === space.task &&
    source.modelId === space.modelId && source.modelRevision === space.modelRevision
}

function canonicalFaces(source: CurrentSource, { scope, rows }: {
  scope: RetrievalScope; rows: ReadonlyMap<string, Face>
}): Canonical[] {
  const entries: Canonical[] = []
  for (const { face, point } of observe(scope.space, source)) {
    const row = rows.get(face.id)
    if (row?.jobId === face.jobId && row.slot === face.slot && row.fileId === face.fileId) {
      entries.push({ face: row, point })
    }
  }
  return entries
}

function canonicalReader(scope: RetrievalScope, deps: Dependencies) {
  const jobs = new Set<string>()
  const canonical = new Map<string, Canonical>()
  let decisionSet: ReturnType<typeof readDecisionSet> | undefined

  async function loadBatch(jobIds: string[]) {
    const rows = await deps.readJobFaces(scope, jobIds)
    const byId = new Map(rows.map((face) => [face.id, face]))
    for (const source of await deps.loadSources(scope.userId, jobIds)) {
      if (!belongsToScope(source, scope) || !jobIds.includes(source.id)) continue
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
      const missing = [...new Set(ids)].filter((id) => !jobs.has(id))
      for (let offset = 0; offset < missing.length; offset += JOB_BATCH_SIZE) {
        const batch = missing.slice(offset, offset + JOB_BATCH_SIZE)
        await loadBatch(batch)
        for (const id of batch) jobs.add(id)
      }
    },
  }
}

type Reader = ReturnType<typeof canonicalReader>
type Expansion = { deps: Dependencies; scope: RetrievalScope; reader: Reader; config: PeopleConfig; origin: Canonical }

async function decisionNeighbors(reader: Reader, origin: Canonical) {
  const references = await reader.references()
  if (!references) return { entries: [], complete: false }
  await reader.load(references.map(face => face.jobId))
  const byFace = new Map([...reader.canonical.values()].map(ref => [ref.face.id, ref]))
  const entries = []
  for (const face of references) {
    if (face.id === origin.face.id) continue
    const ref = byFace.get(face.id)
    if (!ref) return { entries: [], complete: false }
    const score = cosine(origin.point.vector, ref.point.vector)
    if (score !== null && score >= EVIDENCE_FLOOR) entries.push({ ...ref, score })
  }
  entries.sort((left, right) => right.score - left.score || left.face.id.localeCompare(right.face.id))
  return { entries, complete: true }
}

async function neighbors(reader: Reader, { scope, config, origin }: {
  scope: RetrievalScope; config: PeopleConfig; origin: Canonical
}) {
  const page = await searchEvidence(config.store, {
    space: scope.space, ownerId: scope.userId, vector: origin.point.vector, floor: EVIDENCE_FLOOR,
  })
  if (page.saturated) return await decisionNeighbors(reader, origin)
  await reader.load(page.hits.map((hit) => hit.payload.jobId))
  const entries = []
  // WHY: The endpoint itself must be in the current index, even for an otherwise empty search.
  let complete = page.complete && page.hits.some((hit) => samePoint(hit, origin.point))
  for (const hit of page.hits) {
    const ref = reader.canonical.get(hit.id)
    if (!ref || !samePoint(hit, ref.point)) {
      complete = false
      continue
    }
    const score = cosine(origin.point.vector, ref.point.vector)
    if (score !== null && score >= EVIDENCE_FLOOR && ref.face.id !== origin.face.id) entries.push({ ...ref, score })
  }
  entries.sort((left, right) => right.score - left.score || left.face.id.localeCompare(right.face.id))
  return { entries, complete }
}

function include(result: Retrieval, refs: Iterable<Canonical>) {
  for (const { face, point } of refs) {
    result.jobIds.push(face.jobId)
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
  await reader.load(chosen.map((face) => face.jobId))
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
  for (const row of rows.slice(0, MAX_CONFLICT_ROWS)) result.jobIds.push(row.jobId)
}

type Batch = { scope: RetrievalScope; reader: Reader }

export function createRetriever(deps: Dependencies, batch?: Batch) {
  function readerFor(scope: RetrievalScope) {
    if (!batch || batch.scope.userId !== scope.userId || batch.scope.space.collection !== scope.space.collection)
      return canonicalReader(scope, deps)
    if (batch.reader.canonical.size > MAX_SHARED_OBSERVATIONS) batch.reader = canonicalReader(scope, deps)
    return batch.reader
  }

  return async function retrieve({ userId, config }: Context, target: Face): Promise<Retrieval> {
    const result: Retrieval = { jobIds: [target.jobId], vectors: new Map(), candidates: new Set(), expanded: new Set(),
      mergePeers: new Set(), complete: false, retry: false }
    const space = config.spaces.find((entry) => entry.collection === target.space && entry.task === 'face.analysis')
    if (!space) return result
    const scope = { userId, space }
    const reader = readerFor(scope)
    try {
      await reader.load([target.jobId])
      const origin = [...reader.canonical.values()].find(({ face }) => face.id === target.id)
      if (origin) await expand(result, { deps, scope, reader, config, origin })
      else result.retry = true
    } catch (error) {
      result.retry = !(error instanceof EvidenceLimit)
      result.complete = false
    }
    result.jobIds = [...new Set(result.jobIds)]
    const included = new Set(result.jobIds)
    for (const { face, point } of reader.canonical.values()) {
      if (included.has(face.jobId)) result.vectors.set(face.id, point.vector)
    }
    return result
  }
}

function possibleSeed(face: Face) {
  // WHY: The matcher can clear a conflicting automatic incumbent before discovery.
  return face.personId === null || face.confirmed ? face : { ...face, personId: null, core: false }
}

function meetsCreationFloor(origin: Canonical, candidate: Canonical) {
  return (cosine(origin.point.vector, candidate.point.vector) ?? -1) >= POLICY.create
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
  await reader.load(result.jobIds)
  result.complete &&= await deps.isIndexCurrent(scope)
}

// WHY: A proposal needs competing-identity searches from both albums, not just a bridge in the first search.
async function expandMergeLinks(result: Retrieval, { scope, reader, config, origin, deps }: Expansion) {
  const own = origin.face.personId
  if (!result.complete || own === null) return
  const refs = [...reader.canonical.values()].filter(({ face }) => result.candidates.has(face.id) && isAnchor(face))
  const peers = refs.filter(ref => ref.face.personId !== own &&
    (cosine(origin.point.vector, ref.point.vector) ?? -1) >= POLICY.merge)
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
  const scope = { userId: context.userId, space: context.config.spaces[0] }
  const deps = { ...dependencies, isIndexCurrent: () => current ??= isIndexCurrent(scope) }
  let current: Promise<boolean> | undefined
  const retrieve = createRetriever(deps, { scope, reader: canonicalReader(scope, deps) })
  return (face: Face) => retrieve(context, face)
}
