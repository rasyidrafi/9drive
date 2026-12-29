import { linkageReply, LINKAGE_BYTES, type LinkageRequest } from './people/linkage.js'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dispatch as platformDispatch } from '../workers/dispatch.js'
import { webpSize } from '../renditions/storyboard-webp.js'
import { EDGE, type FaceBox } from './people-crop.js'
import { groupingContract, groupingReply, parseGroupingRequest, sameGroupingScope, type GroupingPairing, type GroupingRequest } from './people-remote-contract.js'
import { getFace } from './people/match-evidence.js'
import { hasVectorEvidence } from './people/representatives.js'
import { matchingVector } from './people/policy.js'
import { getProfile } from './profile-catalog.js'
import type { Book, Face, Person } from './people/types.js'

// DESIGN: Backend side of external People execution; the backend keeps the final merge.

export const PEOPLE_THUMBNAIL_TASK = 'people.thumbnail'
export const PEOPLE_GROUPING_TASK = 'people.grouping'
const THUMBNAIL_FILE = 'thumbnail.webp'
const PROPOSAL_FILE = 'proposal.json'
const THUMBNAIL_PRIORITY = 3
const GROUPING_PRIORITY = 1
const MAX_THUMBNAIL_BYTES = 262_144
const MAX_GROUPING_BYTES = 67_108_864
const MAX_PROPOSAL_BYTES = 4_096

export type Dispatch = typeof platformDispatch
export type DispatchOptions = Parameters<Dispatch>[0]

type ExternalOptions = {
  userId: string
  signal: AbortSignal
  dispatch?: Dispatch
  check?: () => Promise<boolean>
}

type Staged = { root: string; input: string; outputDir: string }

async function stage(name: string, content: string | Uint8Array): Promise<Staged> {
  const root = await mkdtemp(join(tmpdir(), '9drive-people-'))
  const input = join(root, name)
  const outputDir = join(root, 'out')
  try {
    await mkdir(outputDir)
    await writeFile(input, content)
    return { root, input, outputDir }
  } catch (error) {
    await discard({ root, input, outputDir })
    throw error
  }
}

async function discard(staged: Staged): Promise<void> {
  await rm(staged.root, { recursive: true, force: true }).catch(() => undefined)
}

async function readBounded(path: string, maxBytes: number): Promise<Buffer> {
  const info = await lstat(path)
  if (!info.isFile() || info.size <= 0 || info.size > maxBytes) throw new Error('Invalid processing output.')
  return await readFile(path)
}

async function checkExternal({ signal, check }: Pick<ExternalOptions, 'signal' | 'check'>) {
  signal.throwIfAborted()
  if (check && !await check()) throw new Error('People processing is no longer authorized.')
  signal.throwIfAborted()
}

export async function externalThumbnail(
  { userId, preview, box, signal, dispatch, check }: ExternalOptions & { preview: Uint8Array; box: FaceBox },
): Promise<Buffer> {
  const run = dispatch ?? platformDispatch
  await checkExternal({ signal, check })
  const staged = await stage('preview.webp', preview)
  try {
    await run({
      userId,
      task: PEOPLE_THUMBNAIL_TASK,
      signal,
      input: staged.input,
      outputDir: staged.outputDir,
      params: { box },
      priority: THUMBNAIL_PRIORITY,
      check: check ?? (() => Promise.resolve(!signal.aborted)),
    })
    const bytes = await readBounded(join(staged.outputDir, THUMBNAIL_FILE), MAX_THUMBNAIL_BYTES)
    const size = webpSize(bytes)
    if (!size || size.width > EDGE || size.height > EDGE) throw new Error('Invalid People crop.')
    await checkExternal({ signal, check })
    return bytes
  } finally {
    await discard(staged)
  }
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
  return await groupingDispatch({ userId, signal, dispatch, check }, { request, limit: MAX_PROPOSAL_BYTES,
    parse: reply => scopedPairing(reply, request) })
}

export function externalLinkage(options: ExternalOptions, request: LinkageRequest) {
  return groupingDispatch(options, { request, limit: LINKAGE_BYTES, parse: value => {
    const reply = linkageReply.parse(value)
    if (!sameGroupingScope(reply.scope, request.scope)) throw new Error('Stale linkage proposal')
    return reply.joins
  } })
}

async function groupingDispatch<T>({ userId, signal, dispatch, check }: ExternalOptions,
  { request, limit, parse }: { request: GroupingRequest | LinkageRequest; limit: number; parse: (value: unknown) => T }) {
  const run = dispatch ?? platformDispatch
  const content = JSON.stringify(request)
  if (Buffer.byteLength(content) > MAX_GROUPING_BYTES) throw new Error('Grouping evidence exceeds limit.')
  if ('book' in request) parseGroupingRequest(request)
  await checkExternal({ signal, check })
  const staged = await stage('grouping.json', content)
  try {
    try {
      await run({
        userId,
        task: PEOPLE_GROUPING_TASK,
        signal,
        input: staged.input,
        outputDir: staged.outputDir,
        params: {},
        priority: GROUPING_PRIORITY,
        check: check ?? (() => Promise.resolve(!signal.aborted)),
      })
    } catch (cause) {
      throw new GroupingDispatchError(cause)
    }
    try {
      const bytes = await readBounded(join(staged.outputDir, PROPOSAL_FILE), limit)
      await checkExternal({ signal, check })
      return parse(JSON.parse(bytes.toString('utf8')))
    } catch (cause) {
      // WHY: A missing artifact is a worker failure; other filesystem errors are local.
      if (cause instanceof Error && 'code' in cause && cause.code !== 'ENOENT') throw cause
      throw new GroupingDispatchError(cause)
    }
  } finally {
    await discard(staged)
  }
}
