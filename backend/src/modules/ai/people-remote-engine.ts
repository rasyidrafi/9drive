import { lstat, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import sharp from 'sharp'
import { MAX_PREVIEW_BYTES } from './input-rendition.js'
import { proposeMerge } from './people/auto-merge.js'
import { cropRect, EDGE, parseBox, type FaceBox } from './people-crop.js'
import type { Book } from './people/types.js'

// DESIGN: Independent external People worker with no database, auth or side effects.

export const PEOPLE_REMOTE_TASKS = ['people.thumbnail', 'people.grouping'] as const
export type PeopleRemoteTask = (typeof PEOPLE_REMOTE_TASKS)[number]

const MAX_INPUT_PIXELS = 40_000_000
const SHARP_TIMEOUT_SECONDS = 5
const WEBP_QUALITY = 75
const PRIVATE_FILE = 0o600
const MAX_GROUPING_BYTES = 67_108_864
export const THUMBNAIL_FILE = 'thumbnail.webp'
export const PROPOSAL_FILE = 'proposal.json'

export type ExecuteOptions = {
  task: string
  input: string
  outputDir: string
  params: Record<string, unknown>
  signal: AbortSignal
}

export type GroupingInput = {
  target: string
  mergePeers?: string[]
  vectors: [string, number[]][]
  complete: boolean
  active: string[]
}

export type GroupingRequest = { book: Book; input: GroupingInput }

export type GroupingPairing = { personId: string; sourceId: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertStaged(value: string, name: string): void {
  if (typeof value !== 'string' || value === '' || value.includes('\0') || !isAbsolute(value)) {
    throw new Error(`Invalid ${name} path.`)
  }
}

async function readStaged(path: string, maxBytes: number): Promise<Buffer> {
  const info = await lstat(path)
  if (!info.isFile() || info.size <= 0 || info.size > maxBytes) throw new Error('Invalid staged input.')
  return await readFile(path)
}

function parseThumbnailParams(params: Record<string, unknown>): FaceBox {
  return parseBox(params['box'] as readonly number[])
}

function parseVectors(value: unknown): [string, number[]][] {
  if (!Array.isArray(value)) return []
  const vectors: [string, number[]][] = []
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2) continue
    const id: unknown = entry[0]
    const vector: unknown = entry[1]
    if (typeof id !== 'string' || !Array.isArray(vector)) continue
    if (!vector.every((component: unknown) => typeof component === 'number' && Number.isFinite(component))) continue
    vectors.push([id, vector as number[]])
  }
  return vectors
}

function parseBook(value: unknown): Book {
  if (!isRecord(value) || !isRecord(value['people']) || !isRecord(value['faces'])) {
    throw new Error('Invalid grouping book.')
  }
  return value as unknown as Book
}

function parseGroupingInput(value: unknown): GroupingInput {
  if (!isRecord(value)) throw new Error('Invalid grouping input.')
  const { target, complete } = value
  if (typeof target !== 'string' || typeof complete !== 'boolean') throw new Error('Invalid grouping input.')
  if (!Array.isArray(value['active'])) throw new Error('Invalid grouping input.')
  const mergePeers = value['mergePeers']
  if (mergePeers !== undefined && !Array.isArray(mergePeers)) throw new Error('Invalid grouping input.')
  return {
    target,
    ...(Array.isArray(mergePeers)
      ? { mergePeers: mergePeers.filter((id): id is string => typeof id === 'string') }
      : {}),
    vectors: parseVectors(value['vectors']),
    complete,
    active: (value['active'] as unknown[]).filter((id): id is string => typeof id === 'string'),
  }
}

function parseGroupingRequest(value: unknown): GroupingRequest {
  if (!isRecord(value)) throw new Error('Invalid grouping request.')
  return { book: parseBook(value['book']), input: parseGroupingInput(value['input']) }
}

async function executeThumbnail(
  { input, outputDir, params, signal }: { input: string; outputDir: string; params: Record<string, unknown>; signal: AbortSignal },
): Promise<Record<string, unknown>> {
  const box = parseThumbnailParams(params)
  const preview = await readStaged(input, MAX_PREVIEW_BYTES)
  signal.throwIfAborted()
  const pipeline = () => sharp(preview, { limitInputPixels: MAX_INPUT_PIXELS, pages: 1 })
  const metadata = await pipeline().metadata()
  if (!metadata.width || !metadata.height) throw new Error('Invalid People preview.')
  // WHY: Sharp strips metadata by default; the worker must preserve that privacy boundary.
  const thumbnail = await pipeline()
    .extract(cropRect(box, { width: metadata.width, height: metadata.height }))
    .resize(EDGE, EDGE, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: WEBP_QUALITY })
    .timeout({ seconds: SHARP_TIMEOUT_SECONDS })
    .toBuffer()
  signal.throwIfAborted()
  await writeFile(join(outputDir, THUMBNAIL_FILE), thumbnail, { mode: PRIVATE_FILE })
  return { file: THUMBNAIL_FILE, bytes: thumbnail.length, width: metadata.width, height: metadata.height }
}

async function executeGrouping(
  { input, outputDir, signal }: { input: string; outputDir: string; signal: AbortSignal },
): Promise<Record<string, unknown>> {
  const request = parseGroupingRequest(JSON.parse((await readStaged(input, MAX_GROUPING_BYTES)).toString('utf8')))
  signal.throwIfAborted()
  const { target, mergePeers, vectors, complete, active } = request.input
  const proposal = proposeMerge(request.book, {
    target,
    ...(mergePeers ? { mergePeers: new Set(mergePeers) } : {}),
    vectors: new Map(vectors),
    complete,
    active: new Set(active),
  })
  // WHY: Names stay in the backend; the worker only returns the album pairing.
  const pairing = proposal ? { personId: proposal.personId, sourceId: proposal.sourceId } : null
  signal.throwIfAborted()
  await writeFile(join(outputDir, PROPOSAL_FILE), JSON.stringify(pairing), { mode: PRIVATE_FILE })
  return { file: PROPOSAL_FILE, pairing }
}

export async function execute(options: ExecuteOptions): Promise<Record<string, unknown>> {
  const { task, input, outputDir, params, signal } = options
  signal.throwIfAborted()
  assertStaged(input, 'input')
  assertStaged(outputDir, 'output')
  if (task === 'people.thumbnail') return await executeThumbnail({ input, outputDir, params, signal })
  if (task === 'people.grouping') return await executeGrouping({ input, outputDir, signal })
  throw new Error('Unsupported People remote task.')
}
