import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dispatch as platformDispatch } from '../workers/dispatch.js'
import { webpSize } from '../renditions/storyboard-webp.js'
import { EDGE, type FaceBox } from './people-crop.js'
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
  const info = await stat(path)
  if (!info.isFile() || info.size <= 0 || info.size > maxBytes) throw new Error('Invalid processing output.')
  return await readFile(path)
}

export async function externalThumbnail(
  { userId, preview, box, signal, dispatch, check }: ExternalOptions & { preview: Uint8Array; box: FaceBox },
): Promise<Buffer> {
  const run = dispatch ?? platformDispatch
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

export type GroupingPairing = { personId: string; sourceId: string }
export type ExternalProposal = { pairing: GroupingPairing | null }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsePairing(value: unknown): GroupingPairing | null {
  if (value === null) return null
  if (!isRecord(value)) throw new Error('Invalid People proposal.')
  const { personId, sourceId } = value
  if (typeof personId !== 'string' || typeof sourceId !== 'string') throw new Error('Invalid People proposal.')
  return { personId, sourceId }
}

export function samePairing(left: GroupingPairing | null, right: GroupingPairing | null): boolean {
  if (left === null || right === null) return left === right
  return left.personId === right.personId && left.sourceId === right.sourceId
}

// WHY: Names, covers and other private profile data never leave the backend.
function projectPerson(person: Person): Person {
  return {
    id: person.id,
    name: null,
    hidden: person.hidden,
    coverId: null,
    ...(person.separated ? { separated: person.separated } : {}),
  }
}

function projectFace(face: Face): Face {
  return {
    id: face.id,
    fileId: face.fileId,
    jobId: face.jobId,
    slot: face.slot,
    space: face.space,
    personId: face.personId,
    confirmed: face.confirmed,
    rejected: face.rejected,
    suggestion: face.suggestion,
    skipped: face.skipped,
    ...(face.core !== undefined ? { core: face.core } : {}),
    ...(face.quality !== undefined ? { quality: face.quality } : {}),
    ...(face.evidenceKey !== undefined ? { evidenceKey: face.evidenceKey } : {}),
    ...(face.frames !== undefined ? { frames: face.frames } : {}),
    ...(face.alternative !== undefined ? { alternative: face.alternative } : {}),
  }
}

// WHY: Preserve co-visibility and negative references, without sending unrelated albums.
function projectBook(book: Book, input: GroupingEvidence): Book {
  const candidates = new Set([input.target])
  for (const face of Object.values(book.faces)) {
    if (face.personId !== null && input.active.has(face.id) && input.vectors.has(face.id)) candidates.add(face.personId)
  }
  const people = Object.entries(book.people).filter(([id]) => candidates.has(id))
  const faces = Object.entries(book.faces).filter(([, face]) =>
    (face.personId !== null && candidates.has(face.personId)) ||
    (input.active.has(face.id) && face.rejected.some(id => candidates.has(id))))
  return {
    people: Object.fromEntries(people.map(([id, person]) => [id, projectPerson(person)])),
    faces: Object.fromEntries(faces.map(([id, face]) => [id, projectFace(face)])),
  }
}

export class GroupingDispatchError extends Error {
  constructor(cause?: unknown) {
    super('People grouping dispatch failed', { cause })
  }
}

export async function externalMergeProposal(
  { userId, book, input, signal, dispatch, check }: ExternalOptions & { book: Book; input: GroupingEvidence },
): Promise<ExternalProposal> {
  const run = dispatch ?? platformDispatch
  // WHY: Only bounded face evidence and vectors leave the backend; originals stay local.
  const projected = projectBook(book, input)
  const included = new Set(Object.keys(projected.faces))
  const content = JSON.stringify({
    book: projected,
    input: {
      target: input.target,
      ...(input.mergePeers ? { mergePeers: [...input.mergePeers] } : {}),
      vectors: [...input.vectors.entries()].filter(([id]) => included.has(id)),
      complete: input.complete,
      active: [...input.active].filter(id => included.has(id)),
    },
  })
  if (Buffer.byteLength(content) > MAX_GROUPING_BYTES) throw new Error('Grouping evidence exceeds limit.')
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
      const bytes = await readBounded(join(staged.outputDir, PROPOSAL_FILE), MAX_PROPOSAL_BYTES)
      return { pairing: parsePairing(JSON.parse(bytes.toString('utf8'))) }
    } catch (cause) {
      // WHY: A missing artifact is a worker failure; other filesystem errors are local.
      if (cause instanceof Error && 'code' in cause && cause.code !== 'ENOENT') throw cause
      throw new GroupingDispatchError(cause)
    }
  } finally {
    await discard(staged)
  }
}
