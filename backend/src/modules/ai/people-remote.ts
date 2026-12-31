import { MAX_GROUPING_BYTES } from '../workers/processing-limits.js'
import { linkageReply, LINKAGE_BYTES, type LinkageRequest } from './people/linkage.js'
import { createHash, randomUUID } from 'node:crypto'
import { dispatch as platformDispatch } from '../workers/dispatch.js'
import { groupingCooldownActive, recordGroupingCapacity, recordGroupingFailure, type GroupingLane } from './people/grouping-cooldown.js'
import { groupingContract, groupingReply, parseGroupingRequest, sameGroupingScope, type GroupingPairing, type GroupingRequest } from './people-remote-contract.js'
import { getFace } from './people/match-evidence.js'
import { hasVectorEvidence } from './people/representatives.js'
import { matchingVector } from './people/policy.js'
import { getProfile } from './profile-catalog.js'
import type { Book, Face, Person } from './people/types.js'

// DESIGN: Backend side of external People execution; the backend keeps the final merge.

export const PEOPLE_THUMBNAIL_TASK = 'people.thumbnail'
export const PEOPLE_GROUPING_TASK = 'people.grouping'
const GROUPING_PRIORITY = 1
const MAX_PROPOSAL_BYTES = 4_096

export type Dispatch = typeof platformDispatch
export type DispatchOptions = Parameters<Dispatch>[0]

type ExternalOptions = {
  userId: string
  signal: AbortSignal
  dispatch?: Dispatch
  check?: () => Promise<boolean>
}

async function checkExternal({ signal, check }: Pick<ExternalOptions, 'signal' | 'check'>) {
  signal.throwIfAborted()
  if (check && !await check()) throw new Error('People processing is no longer authorized.')
  signal.throwIfAborted()
}

export type GroupingEvidence = {
  target: string
  mergePeers?: ReadonlySet<string>
  vectors: ReadonlyMap<string, number[]>
  complete: boolean
  active: ReadonlySet<string>
}

export type { GroupingPairing }
export type ExternalProposal = { pairing: GroupingPairing | null }

export function samePairing(left: GroupingPairing | null, right: GroupingPairing | null): boolean {
  if (left === null || right === null) return left === right
  return left.personId === right.personId && left.sourceId === right.sourceId
}

// WHY: Names, covers and other private profile data never leave the backend.
function projectPerson(person: Person, candidates: ReadonlySet<string>) {
  return {
    id: person.id,
    hidden: person.hidden,
    ...(person.provisional !== undefined ? { provisional: person.provisional } : {}),
    ...(person.separated ? { separated: person.separated.filter(id => candidates.has(id)) } : {}),
  }
}

function projectFace(face: Face, candidates: ReadonlySet<string>) {
  return {
    id: face.id,
    fileId: face.fileId,
    resultId: face.resultId,
    slot: face.slot,
    space: face.space,
    personId: face.personId !== null && candidates.has(face.personId) ? face.personId : null,
    confirmed: face.confirmed,
    rejected: face.rejected.filter(id => candidates.has(id)),
    skipped: face.skipped,
    ...(face.core !== undefined ? { core: face.core } : {}),
    ...(face.quality !== undefined ? { quality: face.quality } : {}),
    ...(face.evidenceKey !== undefined ? { evidenceKey: face.evidenceKey } : {}),
    ...(face.frames !== undefined ? { frames: face.frames } : {}),
  }
}

// WHY: Preserve co-visibility and negative references, without sending unrelated albums.
function projectBook(book: Book, input: GroupingEvidence): GroupingRequest['book'] {
  const candidates = new Set([input.target])
  for (const face of Object.values(book.faces)) {
    if (face.personId !== null && hasVectorEvidence(face) && input.active.has(face.id) && input.vectors.has(face.id)) candidates.add(face.personId)
  }
  const people = Object.entries(book.people).filter(([id]) => candidates.has(id))
  const faces = Object.entries(book.faces).filter(([, face]) =>
    (face.ignored !== true && face.personId !== null && candidates.has(face.personId)) ||
    (hasVectorEvidence(face) && input.active.has(face.id) && face.rejected.some(id => candidates.has(id))))
  return {
    people: Object.fromEntries(people.map(([id, person]) => [id, projectPerson(person, candidates)])),
    faces: Object.fromEntries(faces.map(([id, face]) => [id, projectFace(face, candidates)])),
  }
}

function groupingEvidence(book: Book, input: GroupingEvidence): GroupingRequest {
  const profileId = Object.values(book.faces).at(0)?.space
  const dimension = profileId === undefined ? undefined : getProfile(profileId)?.dimension
  if (profileId === undefined || dimension === undefined || Object.values(book.faces).some(face => face.space !== profileId) ||
    [...input.active].some(id => !getFace(book.faces, id)) ||
    [...input.vectors].some(([id, vector]) => !getFace(book.faces, id) || !matchingVector(vector, dimension))) {
    throw new Error('Invalid scoped People evidence.')
  }
  const projected = projectBook(book, input)
  // WHY: Keep manual members for geometry constraints without presenting them as biometric references.
  const included = new Set(Object.values(book.faces).filter(face => hasVectorEvidence(face) && Object.hasOwn(projected.faces, face.id))
    .map(face => face.id))
  return {
    scope: { ...groupingContract(profileId), snapshot: randomUUID() }, book: projected,
    input: {
      target: input.target,
      ...(input.mergePeers ? { mergePeers: [...input.mergePeers] } : {}),
      vectors: [...input.vectors.entries()].filter(([id]) => included.has(id)),
      complete: input.complete,
      active: [...input.active].filter(id => included.has(id)),
    },
  }
}

function scopedPairing(reply: unknown, request: GroupingRequest): ExternalProposal {
  const parsed = groupingReply.safeParse(reply)
  if (!parsed.success || !sameGroupingScope(parsed.data.scope, request.scope)) throw new Error('Invalid People proposal.')
  const { pairing } = parsed.data
  if (pairing !== null && !isRequestedPairing(pairing, request)) throw new Error('Invalid People proposal pairing.')
  return { pairing }
}

function isRequestedPairing({ personId, sourceId }: GroupingPairing, { input, book }: GroupingRequest) {
  const { target, mergePeers, complete } = input
  if (!complete || !(personId < sourceId) || (personId !== target && sourceId !== target)) return false
  const peer = personId === target ? sourceId : personId
  return Object.hasOwn(book.people, peer) && (mergePeers === undefined || mergePeers.includes(peer))
}

export class GroupingDispatchError extends Error {
  constructor(cause?: unknown) {
    super('People grouping dispatch failed', { cause })
  }
}

export async function externalMergeProposal(
  { userId, book, input, signal, dispatch, check }: ExternalOptions & { book: Book; input: GroupingEvidence },
): Promise<ExternalProposal> {
  const request = groupingEvidence(book, input)
  return await groupingDispatch({ userId, signal, dispatch, check }, { lane: 'proposal', request, limit: MAX_PROPOSAL_BYTES,
    parse: reply => scopedPairing(reply, request) })
}

export function externalLinkage(options: ExternalOptions, request: LinkageRequest) {
  return groupingDispatch(options, { lane: 'linkage', request, limit: LINKAGE_BYTES, parse: value => {
    const reply = linkageReply.parse(value)
    if (!sameGroupingScope(reply.scope, request.scope)) throw new Error('Stale linkage proposal')
    return reply.joins
  } })
}

function groupingEvidenceDigest(content: string, snapshot: string) {
  return createHash('sha256').update(content.replace(`"snapshot":"${snapshot}"`, '"snapshot":""')).digest('hex')
}

function hasName(value: unknown, name: string) {
  return typeof value === 'object' && value !== null && 'name' in value && value.name === name
}

function groupingUnavailable(cause: unknown, signal: AbortSignal) {
  return (signal.aborted && hasName(signal.reason, 'TimeoutError')) || hasName(cause, 'TimeoutError') ||
    (cause instanceof Error && cause.message === 'Processing attempts exhausted')
}

async function prepareGroupingEvidence({ userId, signal, check }: ExternalOptions,
  { request, lane }: { request: GroupingRequest | LinkageRequest; lane: GroupingLane }) {
  const content = JSON.stringify(request)
  if (Buffer.byteLength(content) > MAX_GROUPING_BYTES) throw new Error('Grouping evidence exceeds limit.')
  if ('book' in request) parseGroupingRequest(request)
  await checkExternal({ signal, check })
  const evidence = groupingEvidenceDigest(content, request.scope.snapshot)
  if (groupingCooldownActive({ userId, lane, evidence })) {
    throw new GroupingDispatchError(new Error('People grouping temporarily unavailable'))
  }
  return evidence
}

async function groupingDispatch<T>({ userId, signal, dispatch, check }: ExternalOptions,
  { lane, request, limit, parse }: { lane: GroupingLane; request: GroupingRequest | LinkageRequest; limit: number; parse: (value: unknown) => T }) {
  const run = dispatch ?? platformDispatch
  const evidence = await prepareGroupingEvidence({ userId, signal, check }, { request, lane })
  let reply: Record<string, unknown>
  try {
    reply = await run({
      userId,
      task: PEOPLE_GROUPING_TASK,
      signal,
      params: { request },
      priority: GROUPING_PRIORITY,
      check: check ?? (() => Promise.resolve(!signal.aborted)),
      onState: state => {
        if (state.claimed) recordGroupingCapacity({ userId, lane })
      },
    })
  } catch (cause) {
    if (groupingUnavailable(cause, signal)) recordGroupingFailure({ userId, lane, evidence })
    throw new GroupingDispatchError(cause)
  }
  recordGroupingCapacity({ userId, lane })
  try {
    const bytes = Buffer.byteLength(JSON.stringify(reply))
    if (bytes <= 0 || bytes > limit) throw new Error('Invalid processing output.')
    await checkExternal({ signal, check })
    return parse(reply)
  } catch (cause) {
    throw new GroupingDispatchError(cause)
  }
}
